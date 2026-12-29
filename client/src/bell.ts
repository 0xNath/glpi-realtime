import { jitter } from "./backoff.ts";
import { desktopEnabled, desktopSupported, filterAlertable, notifyDesktop, setDesktop } from "./desktop.ts";
import { h, icon, safeHref } from "./dom.ts";
import { SEL } from "./glpi.ts";
import {
  authors,
  arrivals,
  filterByAlertLevel,
  type Group,
  groups,
  groupText,
  type InboxApi,
  type InboxItem,
  type InboxList,
  type Labels,
  matchesQuery,
  type Preferences,
  shouldRing,
  soundKind,
  type Tab,
  tabs,
  timeAgo,
} from "./inbox.ts";
import { setSoundDistinct, setSoundVolume, soundDistinct, type SoundKind, soundVolume } from "./sound.ts";
import type { TabCoordinator } from "./tabs.ts";

/** Debounce for live notification pushes (ms). */
export const INBOX_DEBOUNCE_MS = 250;
/** Extra random spread (ms) for recovery refreshes (`resync`, reconnection `hello`). */
export const INBOX_RESYNC_JITTER_MS = 5_000;
/** Safety delay (ms) before a follower tab refetches on its own if no leader broadcast arrives. */
export const INBOX_FOLLOWER_FALLBACK_MS = 1_500;

export interface InboxControllerOptions {
  /** Upper bound (ms) of the random spread added when `refresh(..., true)` is called. */
  resyncJitterMs?: number;
  /** Safety fallback delay (ms) for follower tabs awaiting a leader broadcast. */
  followerFallbackMs?: number;
  /** Cross-tab coordinator: deduplicates inbox fetches across tabs of the same browser. */
  tabs?: TabCoordinator;
  /** Called whenever a sibling tab's broadcast updated this controller without HTTP. */
  onBroadcastReceived?: () => void;
  /** Injected in tests. */
  random?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (h: unknown) => void;
}

/**
 * Keeps one inbox list fresh: refreshed when the server pushes a notification (no
 * polling while the WebSocket is up), every minute otherwise.
 */
export class InboxController {
  list: InboxList | null = null;
  withRead = false;
  private readonly api: InboxApi;
  private readonly full: boolean;
  private readonly listeners = new Set<(l: InboxList, ring: boolean, fresh: InboxItem[]) => void>();
  private timer: unknown = null;
  private pendingRing = false;
  private inflight: Promise<void> | null = null;
  /** Monotonic state generation; incremented on every apply() so stale in-flight load() calls are discarded. */
  private gen = 0;
  private readonly resyncJitterMs: number;
  private readonly followerFallbackMs: number;
  private readonly tabs: TabCoordinator | null;
  private readonly random: () => number;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (h: unknown) => void;

  constructor(api: InboxApi, full = false, opts: InboxControllerOptions = {}) {
    this.api = api;
    this.full = full;
    this.resyncJitterMs = opts.resyncJitterMs ?? INBOX_RESYNC_JITTER_MS;
    this.followerFallbackMs = opts.followerFallbackMs ?? INBOX_FOLLOWER_FALLBACK_MS;
    this.tabs = opts.tabs ?? null;
    this.random = opts.random ?? Math.random;
    this.setTimeoutFn = opts.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.clearTimeoutFn = opts.clearTimeout ?? ((h) => globalThis.clearTimeout(h as number));
    this.tabs?.onInbox((msg) => {
      if (msg.withRead !== this.withRead || msg.full !== this.full) return;
      if (this.list !== null && msg.list.interface !== this.list.interface) return;
      this.receive(msg.list);
      opts.onBroadcastReceived?.();
    });
  }

  onChange(cb: (l: InboxList, ring: boolean, fresh: InboxItem[]) => void): void {
    this.listeners.add(cb);
  }

  /** Seeds the controller with an already-fetched initial list (avoids a duplicate load). */
  seed(initial: InboxList): void {
    this.apply(initial, false);
  }

  /** Applies a list broadcast by a sibling tab and cancels any pending follower fallback fetch. */
  receive(next: InboxList): void {
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    this.pendingRing = false;
    this.apply(next, false);
  }

  /**
   * Debounced: a burst of pushes makes one request. When `spread` is true (recovery after
   * `resync` or reconnection), adds bounded random jitter so thousands of tabs do not hit
   * `ajax/inbox.php` at once; a live notification (`spread = false`) overrides a pending
   * spread timer, while a spread request never delays an already-scheduled refresh.
   * Follower tabs wait for the leader's broadcast and only fall back to HTTP if none arrives.
   */
  refresh(ring = false, spread = false): void {
    this.pendingRing ||= ring;
    if (spread && this.timer !== null) return;
    if (this.timer !== null) this.clearTimeoutFn(this.timer);
    const follower = this.tabs !== null && !this.tabs.isLeader() && !this.full && !this.withRead;
    const base = follower ? this.followerFallbackMs : INBOX_DEBOUNCE_MS;
    const delay = base + (spread ? jitter(this.resyncJitterMs, this.random) : 0);
    this.timer = this.setTimeoutFn(() => {
      this.timer = null;
      void this.load();
    }, delay);
  }

  /** Runs a serialized batch mutation under `inflight` so it cannot interleave with `act()` or `load()`. */
  async batch(fn: () => Promise<{ list: InboxList | null; withRead?: boolean; full?: boolean; reload?: boolean }>): Promise<void> {
    while (this.inflight) await this.inflight.catch(() => {});
    let shouldReload = false;
    const p = (async () => {
      const res = await fn();
      if (res.list) {
        const withRead = res.withRead ?? this.withRead;
        const full = res.full ?? this.full;
        if (this.timer !== null) {
          this.clearTimeoutFn(this.timer);
          this.timer = null;
        }
        this.pendingRing = false;
        this.apply(res.list, false);
        this.tabs?.broadcastInbox(res.list, { withRead, full });
      } else if (res.reload) {
        shouldReload = true;
      }
    })();
    this.inflight = p;
    try {
      await p;
    } finally {
      if (this.inflight === p) this.inflight = null;
    }
    if (shouldReload) await this.load();
  }

  async load(): Promise<void> {
    while (this.inflight) await this.inflight.catch(() => {});
    const p = (async () => {
      const ring = this.pendingRing;
      this.pendingRing = false;
      const withRead = this.withRead;
      const full = this.full;
      const startGen = this.gen;
      const next = await this.api.list({ read: withRead, full }).catch(() => null);
      if (next && this.gen === startGen) {
        this.apply(next, ring);
        this.tabs?.broadcastInbox(next, { withRead, full });
      }
    })();
    this.inflight = p;
    try {
      await p;
    } finally {
      if (this.inflight === p) this.inflight = null;
    }
  }

  async act(body: Record<string, unknown>): Promise<void> {
    while (this.inflight) await this.inflight.catch(() => {});
    const p = (async () => {
      const withRead = this.withRead;
      const full = this.full;
      const next = await this.api.act(body, { read: withRead, full }).catch(() => null);
      if (next) {
        this.apply(next, false);
        this.tabs?.broadcastInbox(next, { withRead, full });
      }
    })();
    this.inflight = p;
    try {
      await p;
    } finally {
      if (this.inflight === p) this.inflight = null;
    }
  }

  private apply(next: InboxList, ring: boolean): void {
    this.gen++;
    const fresh = arrivals(this.list, next);
    this.list = next;
    const rings = ring && fresh.length > 0 && shouldRing(fresh, next.preferences);
    for (const cb of this.listeners) cb(next, rings, ring ? fresh : []);
  }
}

const EVENT_ICONS: Record<string, string> = {
  created: "bell",
  assigned: "user-check",
  commented: "message",
  task_added: "checkbox",
  solution: "circle-check",
  solution_refused: "alert-triangle",
  status_changed: "refresh",
  updated: "pencil",
  validation_asked: "clipboard-check",
  validation_done: "clipboard-check",
  transferred: "arrows-exchange",
  mentioned: "at",
  ttr_soon: "clock",
  ttr_late: "alarm",
  actor_added: "user-plus",
  document_added: "paperclip",
  pending_added: "player-pause",
  pending_removed: "player-play",
  followup_updated: "message",
  followup_deleted: "message-off",
  task_updated: "checkbox",
  task_deleted: "trash",
  planning_recall: "calendar-event",
  validation_reminder: "clipboard-check",
};

export function eventIcon(event: string): HTMLElement {
  return icon(Object.prototype.hasOwnProperty.call(EVENT_ICONS, event) ? EVENT_ICONS[event]! : "bell");
}

/** True when the user asked the browser to open a link in a new tab/window. */
export function isModifiedClick(e: Event): boolean {
  const m = e as Partial<MouseEvent>;
  return Boolean(m.ctrlKey || m.metaKey || m.shiftKey || m.altKey || (typeof m.button === "number" && m.button !== 0));
}

/** True on middle mouse button click (`auxclick` with `button === 1`). */
export function isMiddleClick(e: Event): boolean {
  return (e as Partial<MouseEvent>).button === 1;
}

/** Expandable detail list and pill toggle when a group folds several events. */
export function subEvents(
  list: InboxList,
  g: Group,
  style: Preferences["update_message_style"],
  t: Labels,
): { toggle: HTMLElement; list: HTMLElement } | null {
  if (g.events.length <= 1) return null;
  const count = g.events.length;
  const ul = h(
    "ul",
    { class: "glpi-rt-n-sub", hidden: true },
    ...g.events.map((e) =>
      h("li", {
        title: e.date,
        text: `${groupText({ ...g, events: [e] }, style, t)} · ${authors(list, e, t)} · ${timeAgo(e.ts, new Date(), t)}`,
      }),
    ),
  );
  const toggle = h(
    "button",
    {
      type: "button",
      class: "glpi-rt-sub-toggle",
      "aria-expanded": "false",
      title: t.showEvents(count),
      "aria-label": t.showEvents(count),
      onclick: () => {
        const expanded = ul.hidden;
        ul.hidden = !expanded;
        toggle.setAttribute("aria-expanded", String(expanded));
        const label = expanded ? t.hideEvents(count) : t.showEvents(count);
        toggle.setAttribute("title", label);
        toggle.setAttribute("aria-label", label);
      },
    },
    String(count),
    icon("chevron-down"),
  );
  return { toggle, list: ul };
}

const NOTICE_DISMISS_MS = 4_000;
const TAB_BADGE_KEY = "glpi-rt-tab-badge";
const TITLE_BADGE_RE = /^\(\d+\+?\)\s*/;

/** Whether the unread counter in the browser tab title and favicon is enabled (default true). */
export function tabBadgeEnabled(win: Window = window): boolean {
  try {
    return win.localStorage?.getItem(TAB_BADGE_KEY) !== "0";
  } catch {
    return true;
  }
}

/** Enables or disables the browser tab title badge and favicon unread dot in this browser. */
export function setTabBadge(on: boolean, win: Window = window): void {
  try {
    win.localStorage?.setItem(TAB_BADGE_KEY, on ? "1" : "0");
  } catch {
    /* storage unavailable */
  }
}

export type RingFn = (kind?: SoundKind, opts?: { force?: boolean; volume?: number }) => void;

function priorityTier(priority?: number): "high" | "very-high" | "major" | null {
  if (typeof priority !== "number" || priority < 4) return null;
  if (priority >= 6) return "major";
  if (priority === 5) return "very-high";
  return "high";
}

function isEditable(target: EventTarget | null): boolean {
  let el = target as HTMLElement | null;
  while (el && typeof el.tagName === "string") {
    const tag = el.tagName.toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    const ce = el.getAttribute?.("contenteditable");
    if (el.isContentEditable || ce === "" || ce === "true") return true;
    el = el.parentElement;
  }
  return false;
}

function storage(key: string, value?: string): string | null {
  try {
    if (value !== undefined) localStorage.setItem(key, value);
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export interface BellOptions {
  doc: Document;
  ctl: InboxController;
  api: InboxApi;
  t: Labels;
  rootDoc: string;
  ring: RingFn;
  /** Cross-tab coordinator: only the leader tab rings, shows desktop alerts, and sets tab badge/title. */
  tabs?: TabCoordinator;
  /** Navigation (tests). */
  go?: (url: string) => void;
}

/** The bell of the technician interface: left of the global search, else bottom right. */
export class Bell {
  readonly root: HTMLElement;
  /** In GLPI's header (false: floating, bottom right). */
  readonly docked: boolean;
  private readonly o: Required<Omit<BellOptions, "tabs">> & { tabs?: TabCoordinator };
  private tab: Tab;
  private query = "";
  private readonly badge: HTMLElement;
  private readonly panel: HTMLElement;
  private readonly muteBtn: HTMLButtonElement;
  private readonly searchToggleBtn: HTMLButtonElement;
  private readonly searchBar: HTMLElement;
  private readonly searchInput: HTMLInputElement;
  private readonly searchClearBtn: HTMLButtonElement;
  private readonly noticeEl: HTMLElement;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly tabsEl: HTMLElement;
  private readonly listEl: HTMLElement;
  private readonly markAllBtn: HTMLButtonElement;
  private faviconOrig: string | null = null;
  private faviconApplied = false;
  private wantFaviconDot = false;
  private lastTotal = 0;
  private restoreFocusIdx: number | null = null;

  constructor(opts: BellOptions) {
    this.o = { go: (url) => (opts.doc.defaultView!.location.href = url), ...opts };
    const { doc, t } = this.o;
    this.tab = (storage("glpi-rt-bell-tab") as Tab | null) ?? "all";
    this.badge = h("span", { class: "glpi-rt-bell-badge", hidden: true });
    const button = h(
      "button",
      // Named by its content ("Notifications 3"): screen readers say what is shown, the
      // badge included (WCAG 2.5.3, label in name).
      { type: "button", class: "glpi-rt-bell-button", title: `${t.title} (Alt+N)`, "aria-keyshortcuts": "Alt+N", "aria-haspopup": "dialog", onclick: () => this.toggle() },
      icon("bell"),
      h("span", { class: "glpi-rt-sr", text: t.title }),
      this.badge,
    );
    this.tabsEl = h("div", { class: "glpi-rt-tabs", role: "tablist" });
    this.listEl = h("ul", { class: "glpi-rt-list" });
    this.searchToggleBtn = h(
      "button",
      {
        type: "button",
        class: "glpi-rt-icon-btn glpi-rt-search-toggle",
        "aria-expanded": "false",
        title: t.searchToggle,
        "aria-label": t.searchToggle,
        onclick: () => this.toggleSearch(),
      },
      icon("search"),
    ) as HTMLButtonElement;
    this.muteBtn = h(
      "button",
      {
        type: "button",
        class: "glpi-rt-icon-btn glpi-rt-mute",
        "aria-pressed": "false",
        title: t.muteSound,
        "aria-label": t.muteSound,
        hidden: true,
        onclick: () => void this.toggleMute(),
      },
      icon("volume"),
    ) as HTMLButtonElement;
    this.searchInput = h("input", {
      type: "search",
      class: "form-control form-control-sm",
      placeholder: t.searchPlaceholder,
      "aria-label": t.searchPlaceholder,
      oninput: () => this.setQuery(this.searchInput.value),
      onkeydown: (e) => {
        if ((e as KeyboardEvent).key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        if (this.query) {
          this.setQuery("");
        } else {
          this.toggleSearch(false);
          this.searchToggleBtn.focus();
        }
      },
    }) as HTMLInputElement;
    this.searchClearBtn = h(
      "button",
      {
        type: "button",
        class: "glpi-rt-icon-btn glpi-rt-search-clear",
        title: t.clearSearch,
        "aria-label": t.clearSearch,
        hidden: true,
        onclick: () => {
          this.setQuery("");
          this.searchInput.focus();
        },
      },
      icon("x"),
    ) as HTMLButtonElement;
    this.searchBar = h("div", { class: "glpi-rt-bell-search", hidden: true }, this.searchInput, this.searchClearBtn);
    this.noticeEl = h("div", { class: "glpi-rt-bell-notice", role: "status", "aria-live": "polite", hidden: true });
    const showRead = h("input", { type: "checkbox", class: "form-check-input m-0", onchange: (e) => {
      this.o.ctl.withRead = (e.target as HTMLInputElement).checked;
      void this.o.ctl.load();
    } }) as HTMLInputElement;
    this.markAllBtn = h(
      "button",
      {
        type: "button",
        class: "btn btn-sm btn-outline-secondary",
        title: this.markAllTitle(),
        onclick: () => {
          if (this.markAllBtn.disabled) return;
          this.markAllBtn.disabled = true;
          void this.o.ctl.act({ action: "read_tab", tab: this.tab }).finally(() => {
            this.markAllBtn.disabled = false;
          });
        },
      },
      icon("checks"),
      " ",
      t.markAll,
    ) as HTMLButtonElement;
    const viewAll = h("a", {
      class: "btn btn-sm btn-outline-secondary glpi-rt-view-all",
      href: `${this.o.rootDoc}/plugins/realtime/front/notifications.php`,
      title: t.viewAllHint,
      text: t.viewAll,
    });
    this.panel = h(
      "div",
      { class: "glpi-rt-bell-panel", role: "dialog", "aria-label": t.title, hidden: true },
      h(
        "div",
        { class: "glpi-rt-bell-head" },
        h("h2", { text: t.title }),
        this.searchToggleBtn,
        this.muteBtn,
        h("button", { type: "button", class: "glpi-rt-icon-btn", title: t.prefs, "aria-label": t.prefs, onclick: () => void this.preferences() }, icon("settings")),
        h("button", { type: "button", class: "glpi-rt-icon-btn glpi-rt-minimize", title: t.minimize, "aria-label": t.minimize, onclick: () => this.minimize() }, icon("minus")),
        h("button", { type: "button", class: "glpi-rt-icon-btn", title: t.close, "aria-label": t.close, onclick: () => this.toggle(false) }, icon("x")),
      ),
      this.tabsEl,
      this.searchBar,
      this.noticeEl,
      this.listEl,
      h(
        "div",
        { class: "glpi-rt-bell-foot" },
        h("label", { class: "d-flex align-items-center gap-1 small" }, showRead, t.showRead),
        this.markAllBtn,
        viewAll,
      ),
    );
    this.root = h("div", { class: "glpi-rt-bell" }, button, this.panel);
    this.docked = dock(doc, this.root);
    if (!this.docked) {
      // No matching GLPI header (e.g. custom layout or changed header markup): floating, bottom right.
      this.root.replaceChildren(this.panel, button);
      if (storage("glpi-rt-bell-min") === "1") this.root.classList.add("is-minimized");
      doc.body.appendChild(this.root);
    }
    doc.addEventListener("keydown", (e) => {
      if (e.defaultPrevented) return;
      // Global shortcut: Alt+N toggles the bell panel (skipped while typing or inside a modal).
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === "n") {
        if (isEditable(e.target) || doc.querySelector(".glpi-rt-overlay")) return;
        e.preventDefault();
        const closing = !this.panel.hidden;
        this.toggle();
        if (closing) button.focus();
        return;
      }
      if (this.panel.hidden) return;
      if (doc.querySelector(".glpi-rt-overlay")) return;
      if (e.key === "Escape") {
        this.toggle(false);
        button.focus();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const rows = Array.from(this.listEl.querySelectorAll<HTMLElement>(".glpi-rt-n"));
      if (e.target === this.searchInput) {
        if (e.key === "ArrowDown" && rows.length > 0) {
          e.preventDefault();
          this.focusRow(rows[0]);
        }
        return;
      }
      if (isEditable(e.target)) return;
      const activeEl = doc.activeElement as HTMLElement | null;
      const curRow = activeEl?.closest?.<HTMLElement>(".glpi-rt-n") ?? null;
      const curIdx = curRow ? rows.indexOf(curRow) : -1;
      if (e.key === "ArrowDown" || e.key === "j") {
        if (rows.length === 0) return;
        e.preventDefault();
        this.focusRow(rows[curIdx < 0 ? 0 : Math.min(rows.length - 1, curIdx + 1)]);
      } else if (e.key === "ArrowUp" || e.key === "k") {
        if (rows.length === 0) return;
        e.preventDefault();
        this.focusRow(rows[curIdx <= 0 ? 0 : curIdx - 1]);
      } else if (e.key === "Enter" && curRow && activeEl === curRow) {
        e.preventDefault();
        curRow.querySelector<HTMLElement>(".glpi-rt-n-title")?.click();
      } else if (e.key.toLowerCase() === "m" && curRow) {
        e.preventDefault();
        const readBtn = curRow.querySelector<HTMLButtonElement>(".glpi-rt-n-actions button[data-action='toggle-read']");
        if (readBtn) {
          this.restoreFocusIdx = curIdx;
          readBtn.click();
        }
      }
    });
    // Tabs: arrows move between them (WAI-ARIA tabs pattern).
    this.tabsEl.addEventListener("keydown", (e) => {
      const tabsEls = Array.from(this.tabsEl.querySelectorAll<HTMLElement>("[role=tab]"));
      const i = tabsEls.indexOf(e.target as HTMLElement);
      if (i < 0) return;
      const next = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabsEls.length - 1 : null;
      if (next === null) return;
      e.preventDefault();
      const target = tabsEls[(next + tabsEls.length) % tabsEls.length];
      if (!target) return;
      target.click();
      this.tabsEl.querySelector<HTMLElement>(`[data-tab="${target.dataset.tab}"]`)?.focus();
    });
    // Docked next to the search, the panel behaves like GLPI's dropdowns: a click elsewhere closes it.
    doc.addEventListener("click", (e) => {
      const target = e.target as Node | null;
      if (this.root.classList.contains("is-docked") && !this.panel.hidden && target?.isConnected && !this.root.contains(target)) {
        this.toggle(false);
      }
    });
    this.o.ctl.onChange((list, ring, fresh) => {
      this.render(list);
      const isLeader = !this.o.tabs || this.o.tabs.isLeader();
      if (!isLeader) return;
      const alertable = filterByAlertLevel(filterAlertable(this.o.doc, fresh), list.objects, list.preferences);
      if (ring && alertable.length > 0 && shouldRing(alertable, list.preferences)) {
        this.ringing(soundKind(alertable, list.objects));
      }
      if (alertable.length) notifyDesktop(this.o.doc, list, alertable, this.o.t);
    });
    // Keep document.title clean while the tab is visible (so copying the URL from the
    // address bar never includes "(N) ") and transfer the badge on leader handoff.
    doc.addEventListener("visibilitychange", () => this.syncTabBadge(this.lastTotal));
    this.o.tabs?.onLeaderChange(() => this.syncTabBadge(this.lastTotal));
  }

  toggle(open = this.panel.hidden): void {
    this.panel.hidden = !open;
    // Keyboard users land in the panel (the active tab), unless focus already moved inside it.
    if (open) {
      setTimeout(() => {
        if (!this.panel.hidden && !this.panel.contains(this.o.doc.activeElement)) {
          this.tabsEl.querySelector<HTMLElement>("[aria-selected=true]")?.focus();
        }
      }, 0);
    }
    this.root.querySelector(".glpi-rt-bell-button")?.setAttribute("aria-expanded", String(open));
    if (open && !this.root.classList.contains("is-docked")) {
      this.root.classList.remove("is-minimized");
      storage("glpi-rt-bell-min", "0");
    }
  }

  private minimize(): void {
    this.toggle(false);
    this.root.classList.add("is-minimized");
    storage("glpi-rt-bell-min", "1");
  }

  private ringing(kind: SoundKind = "default"): void {
    this.root.classList.remove("is-ringing");
    this.root.getBoundingClientRect(); // force reflow to restart the animation
    this.root.classList.add("is-ringing");
    this.o.ring(kind);
  }

  private markAllTitle(): string {
    const { t } = this.o;
    return this.tab === "all" || !t.tabs[this.tab] ? t.markAllHint : t.markTabHint(t.tabs[this.tab]);
  }

  private syncTabBadge(total: number): void {
    this.lastTotal = total;
    const { doc } = this.o;
    const win = doc.defaultView ?? window;
    const on = tabBadgeEnabled(win);
    const isLeader = !this.o.tabs || this.o.tabs.isLeader();
    const baseTitle = (doc.title ?? "").replace(TITLE_BADGE_RE, "");
    // Only prefix document.title when this is the leader tab AND it is in the background:
    // keeping the active visible tab's title clean ensures copying the URL from the address
    // bar (or bookmarking) never copies the "(N) " notification counter.
    const showTitleCount = isLeader && on && total > 0 && doc.visibilityState !== "visible";
    const nextTitle = showTitleCount ? `(${total > 99 ? "99+" : total}) ${baseTitle}` : baseTitle;
    if (doc.title !== nextTitle) doc.title = nextTitle;

    const link = doc.querySelector<HTMLLinkElement>('link[rel="icon"], link[rel="shortcut icon"]');
    this.wantFaviconDot = isLeader && on && total > 0;
    if (!this.wantFaviconDot) {
      if (this.faviconApplied && link && this.faviconOrig !== null) {
        link.setAttribute("href", this.faviconOrig);
        this.faviconApplied = false;
      }
      return;
    }
    if (!link) return;
    if (this.faviconOrig === null) {
      const href = link.getAttribute("href") ?? link.href ?? "";
      if (!href) return;
      this.faviconOrig = href;
    }
    if (this.faviconApplied) return;
    try {
      const canvas = doc.createElement("canvas") as HTMLCanvasElement;
      canvas.width = 32;
      canvas.height = 32;
      const ctx = canvas.getContext?.("2d");
      if (!ctx) return;
      const img = doc.createElement("img");
      img.crossOrigin = "anonymous";
      img.onload = () => {
        if (!this.wantFaviconDot) return;
        try {
          ctx.clearRect(0, 0, 32, 32);
          ctx.drawImage(img, 0, 0, 32, 32);
          ctx.beginPath();
          ctx.arc(24, 8, 7, 0, Math.PI * 2);
          ctx.fillStyle = "#d63939";
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = "#ffffff";
          ctx.stroke();
          const dataUrl = canvas.toDataURL("image/png");
          if (dataUrl && dataUrl.startsWith("data:")) {
            link.setAttribute("href", dataUrl);
            this.faviconApplied = true;
          }
        } catch {
          /* cross-origin tainted or canvas unavailable */
        }
      };
      img.onerror = () => {};
      img.src = this.faviconOrig;
    } catch {
      /* canvas/Image unavailable */
    }
  }

  render(list: InboxList): void {
    const { t } = this.o;
    const shown = tabs(list.preferences, list.can_see_others, list.interface);
    if (!shown.includes(this.tab)) this.tab = "all";
    this.markAllBtn.setAttribute("title", this.markAllTitle());
    if (!this.muteBtn.disabled) this.syncMute(!!list.preferences.sound_enabled);
    const total = list.counts.all ?? 0;
    this.badge.hidden = total === 0;
    this.badge.textContent = total > 99 ? "99+" : String(total);
    this.syncTabBadge(total);

    this.tabsEl.replaceChildren(
      ...shown.map((tab) => {
        const n = list.counts[tab] ?? 0;
        return h(
          "button",
          {
            type: "button",
            role: "tab",
            "data-tab": tab,
            title: t.tabHints[tab],
            tabindex: tab === this.tab ? "0" : "-1",
            class: `glpi-rt-tab${tab === this.tab ? " is-active" : ""}`,
            "aria-selected": String(tab === this.tab),
            onclick: () => {
              this.tab = tab;
              storage("glpi-rt-bell-tab", tab);
              this.render(list);
            },
          },
          t.tabs[tab],
          n > 0 ? h("span", { class: "glpi-rt-count", text: String(n) }) : null,
        );
      }),
    );

    const allGs = groups(list, this.tab, this.o.ctl.withRead);
    const hasQuery = this.query.trim().length > 0;
    const gs = hasQuery ? allGs.filter((g) => matchesQuery(list, g, this.query, t)) : allGs;
    this.listEl.replaceChildren(
      ...(gs.length ? gs.slice(0, 50).map((g) => this.row(list, g)) : [h("li", { class: "glpi-rt-empty", text: hasQuery ? t.noMatches : t.empty })]),
    );
    if (this.restoreFocusIdx !== null && !this.panel.hidden) {
      const idx = this.restoreFocusIdx;
      this.restoreFocusIdx = null;
      const rows = Array.from(this.listEl.querySelectorAll<HTMLElement>(".glpi-rt-n"));
      if (rows.length > 0) this.focusRow(rows[Math.min(idx, rows.length - 1)]);
    }
  }

  private focusRow(row: HTMLElement | undefined): void {
    if (!row) return;
    row.focus();
    row.scrollIntoView?.({ block: "nearest" });
  }

  private toggleSearch(open = Boolean(this.searchBar.hidden)): void {
    this.searchBar.hidden = !open;
    this.searchToggleBtn.setAttribute("aria-expanded", String(open));
    this.searchToggleBtn.classList.toggle("is-active", open);
    if (open) {
      this.searchInput.focus();
    } else if (this.query) {
      this.setQuery("");
    }
  }

  private setQuery(value: string): void {
    this.query = value;
    if (this.searchInput.value !== value) this.searchInput.value = value;
    this.searchClearBtn.hidden = value.length === 0;
    if (this.o.ctl.list) this.render(this.o.ctl.list);
  }

  private syncMute(soundEnabled: boolean): void {
    const { t } = this.o;
    const muted = !soundEnabled;
    this.muteBtn.hidden = false;
    this.muteBtn.setAttribute("aria-pressed", String(muted));
    this.muteBtn.classList.toggle("is-muted", muted);
    const label = muted ? t.unmuteSound : t.muteSound;
    this.muteBtn.setAttribute("title", label);
    this.muteBtn.setAttribute("aria-label", label);
    this.muteBtn.replaceChildren(icon(muted ? "volume-off" : "volume"));
  }

  private async toggleMute(): Promise<void> {
    const list = this.o.ctl.list;
    if (!list || this.muteBtn.disabled) return;
    const next = !list.preferences.sound_enabled;
    this.muteBtn.disabled = true;
    this.syncMute(next);
    try {
      await this.o.api.savePreferences({ sound_enabled: next });
      await this.o.ctl.load();
    } finally {
      this.muteBtn.disabled = false;
      if (this.o.ctl.list) this.syncMute(!!this.o.ctl.list.preferences.sound_enabled);
    }
  }

  private showNotice(text: string, isError: boolean): void {
    if (this.noticeTimer !== null) clearTimeout(this.noticeTimer);
    this.noticeEl.textContent = text;
    this.noticeEl.classList.toggle("is-error", isError);
    this.noticeEl.hidden = false;
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      this.noticeEl.hidden = true;
      this.noticeEl.textContent = "";
    }, NOTICE_DISMISS_MS);
    (this.noticeTimer as { unref?: () => void }).unref?.();
  }

  private row(list: InboxList, g: Group): HTMLElement {
    const { t } = this.o;
    const style = list.preferences.update_message_style;
    const latest = g.events[0];
    const href = safeHref(g.object.url);
    const open = (e: Event) => {
      if (href && isModifiedClick(e)) {
        void this.o.ctl.act({ action: "read_item", item: g.key });
        return;
      }
      e.preventDefault();
      void this.o.ctl.act({ action: "read_item", item: g.key }).finally(() => href && this.o.go(href));
    };
    const onAuxClick = (e: Event) => {
      if (href && isMiddleClick(e)) {
        void this.o.ctl.act({ action: "read_item", item: g.key });
      }
    };
    const details = subEvents(list, g, style, t);
    const text = h("div", { class: "glpi-rt-n-text" }, groupText(g, style, t), details ? " " : null, details?.toggle ?? null);
    const actions = h("div", { class: "glpi-rt-n-actions" });
    if (g.unread) {
      actions.append(h("button", { type: "button", class: "glpi-rt-icon-btn", "data-action": "toggle-read", title: t.read, "aria-label": t.read, onclick: () => void this.o.ctl.act({ action: "read_item", item: g.key }) }, icon("eye")));
    } else if (latest.id > 0) {
      actions.append(h("button", { type: "button", class: "glpi-rt-icon-btn", "data-action": "toggle-read", title: t.unread, "aria-label": t.unread, onclick: () => void this.o.ctl.act({ action: "unread", id: latest.id }) }, icon("eye-off")));
    }
    if (g.queue === "new" && g.object.can_assign) {
      const assumeBtn = h(
        "button",
        {
          type: "button",
          class: "glpi-rt-icon-btn",
          title: t.assumeHint,
          "aria-label": t.assume,
          onclick: () => void this.assume(g.key, assumeBtn),
        },
        icon("user-plus"),
      ) as HTMLButtonElement;
      actions.append(assumeBtn);
    }
    const tier = priorityTier(g.object.priority);
    return h(
      "li",
      {
        class: `glpi-rt-n${g.unread ? " is-unread" : ""}`,
        tabindex: "-1",
        "data-key": g.key,
        "data-queue": g.queue,
        ...(tier ? { "data-priority": tier } : {}),
      },
      eventIcon(latest.event),
      h(
        "div",
        { class: "glpi-rt-n-body" },
        h("a", { class: "glpi-rt-n-title", href: href ?? "#", onclick: open, onauxclick: onAuxClick, text: `#${g.object.id} ${g.object.title}` }),
        text,
        h(
          "div",
          { class: "glpi-rt-n-meta" },
          tier && g.object.priority_label ? h("span", { class: "badge glpi-rt-priority", "data-priority": tier, text: g.object.priority_label }) : null,
          g.object.status_label ? h("span", { class: "badge glpi-rt-status", text: g.object.status_label }) : null,
          h("span", { text: authors(list, latest, t) }),
          h("span", { text: timeAgo(g.ts, new Date(), t), title: g.date }),
        ),
        details?.list ?? null,
      ),
      actions,
    );
  }

  private async assume(item: string, btn: HTMLButtonElement): Promise<void> {
    btn.disabled = true;
    try {
      const res = await this.o.api.assign(item).catch(() => null);
      if (res?.ok === true) {
        this.showNotice(this.o.t.assumed, false);
      } else {
        this.showNotice(res?.message || this.o.t.assumeFailed, true);
      }
      await this.o.ctl.load();
    } finally {
      btn.disabled = false;
    }
  }

  /** Opens the preferences; right after the page loaded, once the list (they are in it) arrived. */
  async preferences(): Promise<void> {
    if (!this.o.ctl.list) await this.o.ctl.load();
    const list = this.o.ctl.list;
    if (!list) return;
    openPreferences(
      this.o.doc,
      list,
      this.o.t,
      async (prefs) => {
        await this.o.api.savePreferences(prefs);
        await this.o.ctl.load();
      },
      this.o.ring,
    );
  }
}

/**
 * Puts the bell just left of GLPI's global search bar: in the header with the vertical menu
 * (`body > div.page > header > div`), in the bar under it with the horizontal menu
 * (`body > div.page > div.secondary-bar > div`). The search block carries the `ms-*-auto`
 * that pushes it right: the bell takes it over so that both stay together on the right.
 * Without the search (global search off, simplified interface): left of the user menu, in
 * the header. Returns false when no matching GLPI header is present.
 */
export function dock(doc: Document, bell: HTMLElement): boolean {
  for (const selector of [SEL.headerBar, SEL.secondaryBar]) {
    const bar = doc.querySelector(selector);
    const form = bar?.querySelector(SEL.search);
    if (!bar || !form) continue;
    let search: Element = form;
    while (search.parentElement && search.parentElement !== bar) search = search.parentElement;
    if (search.parentElement !== bar) continue;
    bell.classList.add("is-docked");
    const push = Array.from(search.classList).find((c) => /^ms-(sm|md|lg|xl|xxl)-auto$/.test(c));
    if (push) {
      search.classList.replace(push, push.replace(/auto$/, "0"));
      bell.classList.add(push);
    }
    bar.insertBefore(bell, search);
    return true;
  }
  // No search form (global search off, the simplified interface): left of the user menu,
  // in the header with either layout. GLPI keeps the search's empty wrapper; its push to
  // the right goes to the bell, or the space would be split between the two. The
  // horizontal layout has two user menus, for small screens (before the menu) and large
  // ones (at the end): the one shown when the page loads.
  const bar = doc.querySelector(SEL.headerBar);
  const users = bar ? Array.from(bar.children).filter((c) => c.querySelector(SEL.userMenu)) : [];
  const style = doc.defaultView?.getComputedStyle?.bind(doc.defaultView);
  const user = users.filter((c) => !style || style(c).display !== "none").pop() ?? users.pop();
  if (!bar || !user) return false;
  bell.classList.add("is-docked", "ms-auto");
  for (const c of Array.from(bar.children)) {
    const push = Array.from(c.classList).find((k) => /^ms-(sm|md|lg|xl|xxl)-auto$/.test(k));
    if (push && c.children.length === 0) c.classList.replace(push, push.replace(/auto$/, "0"));
  }
  bar.insertBefore(bell, user);
  return true;
}

/** Preferences dialog (Notifier+'s set). */
export function openPreferences(
  doc: Document,
  list: InboxList,
  t: Labels,
  save: (p: Partial<Preferences>) => Promise<void>,
  onTestSound?: RingFn,
): void {
  const win = doc.defaultView ?? window;
  const p = list.preferences;
  const helpdesk = list.interface === "helpdesk";
  const box = (key: string, label: string) =>
    h("label", {}, h("input", { type: "checkbox", class: "form-check-input m-0", name: key, checked: !!p[key] }), label);
  // Named after the heading above it (screen readers announce the list's purpose).
  const select = (key: string, options: Record<string, string>, label: string) =>
    h("select", { class: "form-select form-select-sm", name: key, "aria-label": label }, ...Object.entries(options).map(([v, l]) => h("option", { value: v, selected: p[key] === v, text: l }))) as HTMLSelectElement;
  const types = Object.entries(t.p.types).map(([slug, label]) =>
    h(
      "tr",
      {},
      h("td", { text: label }),
      h("td", {}, h("input", { type: "checkbox", class: "form-check-input", name: `notify_${slug}_direct`, checked: !!p[`notify_${slug}_direct`], "aria-label": `${label} — ${t.p.direct}` })),
      h("td", {}, h("input", { type: "checkbox", class: "form-check-input", name: `notify_${slug}_group`, checked: !!p[`notify_${slug}_group`], "aria-label": `${label} — ${t.p.group}` })),
    ),
  );

  // Sound: volume, distinct tones and queue checkboxes sit in an indented group and follow the master switch.
  const soundEnabledInput = h("input", { type: "checkbox", class: "form-check-input m-0", name: "sound_enabled", checked: !!p.sound_enabled }) as HTMLInputElement;
  const initVol = soundVolume(win);
  const soundVolumeVal = h("span", { class: "glpi-rt-sound-volume-value", text: `${initVol}%` });
  const soundVolumeInput = h("input", {
    type: "range",
    class: "form-range glpi-rt-sound-volume",
    min: "10",
    max: "100",
    step: "10",
    value: String(initVol),
    "data-sound-volume": "1",
    "aria-label": t.p.soundVolume,
    oninput: () => {
      soundVolumeVal.textContent = `${soundVolumeInput.value}%`;
    },
  }) as HTMLInputElement;
  const soundDistinctInput = h("input", {
    type: "checkbox",
    class: "form-check-input m-0",
    "data-sound-distinct": "1",
    checked: soundDistinct(win),
  }) as HTMLInputElement;
  const soundRow = h(
    "div",
    { class: "glpi-rt-prefs-row" },
    h("label", {}, soundEnabledInput, t.p.sound),
    onTestSound
      ? h(
          "button",
          {
            type: "button",
            class: "btn btn-sm btn-outline-secondary glpi-rt-sound-test",
            title: t.p.soundTestHint,
            onclick: () => onTestSound("default", { force: true, volume: Number(soundVolumeInput.value) }),
          },
          icon("volume"),
          " ",
          t.p.soundTest,
        )
      : null,
  );
  const soundVolumeRow = h(
    "div",
    { class: "glpi-rt-prefs-volume" },
    h("span", { class: "small", text: t.p.soundVolume }),
    soundVolumeInput,
    soundVolumeVal,
  );
  const soundSub = h(
    "div",
    { class: "glpi-rt-prefs-sub" },
    soundVolumeRow,
    h("label", {}, soundDistinctInput, t.p.soundDistinct),
    helpdesk ? null : h("div", { class: "glpi-rt-prefs-queues" }, ...Object.entries(t.p.soundQueues).map(([k, l]) => box(k, l))),
  );
  const syncSound = () => {
    const off = !soundEnabledInput.checked;
    soundSub.classList.toggle("is-disabled", off);
    soundSub.querySelectorAll<HTMLInputElement>("input").forEach((el) => (el.disabled = off));
  };
  syncSound();
  soundEnabledInput.addEventListener("change", syncSound);

  // Grouping style: live example formatted with the real groupText() logic.
  const styleSelect = select("update_message_style", t.p.styles, t.p.style);
  const previewSample: Group = {
    key: "Ticket:1248",
    object: { type: "Ticket", id: 1248, title: t.p.stylePreviewTitle, url: "", status: 2 },
    events: [
      { id: 1, key: "Ticket:1248", event: "commented", channel: "direct", detail: null, is_read: false, actor: 0, date: "", ts: 3, queue: "mine" },
      { id: 2, key: "Ticket:1248", event: "commented", channel: "direct", detail: null, is_read: false, actor: 0, date: "", ts: 2, queue: "mine" },
      { id: 3, key: "Ticket:1248", event: "updated", channel: "direct", detail: { fields: ["priority"] }, is_read: false, actor: 0, date: "", ts: 1, queue: "mine" },
    ],
    unread: true,
    queue: "mine",
    date: "",
    ts: 3,
  };
  const previewText = h("div", { class: "glpi-rt-prefs-preview-text" });
  const syncStylePreview = () => {
    const v = styleSelect.value;
    const mode: Preferences["update_message_style"] = v === "combined" || v === "multiple" ? v : "priority";
    previewText.textContent = groupText(previewSample, mode, t);
  };
  syncStylePreview();
  styleSelect.addEventListener("change", syncStylePreview);
  const stylePreview = h(
    "div",
    { class: "glpi-rt-prefs-preview", "aria-live": "polite" },
    h("span", { class: "glpi-rt-prefs-preview-label", text: t.p.stylePreview }),
    h("div", { class: "glpi-rt-prefs-preview-title", text: `#1248 ${t.p.stylePreviewTitle}` }),
    previewText,
  );

  // Resolved & closed: tab-style dropdown is disabled when neither is shown.
  const showResolvedInput = h("input", { type: "checkbox", class: "form-check-input m-0", name: "show_resolved", checked: !!p.show_resolved }) as HTMLInputElement;
  const showClosedInput = h("input", { type: "checkbox", class: "form-check-input m-0", name: "show_closed", checked: !!p.show_closed }) as HTMLInputElement;
  const endedStyleSelect = select("resolved_closed_style", t.p.endedStyles, t.p.ended);
  const syncEnded = () => {
    endedStyleSelect.disabled = !showResolvedInput.checked && !showClosedInput.checked;
  };
  syncEnded();
  showResolvedInput.addEventListener("change", syncEnded);
  showClosedInput.addEventListener("change", syncEnded);

  const receiveCol = h(
    "div",
    { class: "glpi-rt-prefs-col" },
    ...(helpdesk ? [] : [
      h("h3", { text: t.p.receive }),
      h("table", {}, h("thead", {}, h("tr", {}, h("th"), h("th", { text: t.p.direct }), h("th", { text: t.p.group }))), h("tbody", {}, ...types)),
      h("p", { class: "glpi-rt-help", text: t.p.receiveHelp }),
      box("notify_group_assigned", t.p.groupAssigned),
      h("p", { class: "glpi-rt-help glpi-rt-help-indent", text: t.p.groupAssignedHelp }),
    ]),
    box("notify_mentions", t.p.mentions),
    box("notify_edits", t.p.edits),
    ...(helpdesk ? [] : [
      box("shared_read", t.p.shared),
      h("p", { class: "glpi-rt-help glpi-rt-help-indent", text: t.p.sharedHelp }),
    ]),
    list.can_see_others ? box("notify_others", t.p.others) : null,
    h("h3", { text: t.p.style }),
    h("p", { class: "glpi-rt-help", text: t.p.styleHelp }),
    styleSelect,
    stylePreview,
  );

  const alertsCol = h(
    "div",
    { class: "glpi-rt-prefs-col" },
    h("h3", { text: t.p.sound }),
    h("p", { class: "glpi-rt-help", text: t.p.alertLevelHelp }),
    select("alert_level", t.p.alertLevels, t.p.alertLevel),
    soundRow,
    soundSub,
    desktopSupported(win)
      ? h("label", {}, h("input", { type: "checkbox", class: "form-check-input m-0", "data-desktop": "1", checked: desktopEnabled(win) }), t.p.desktop)
      : null,
    h("label", {}, h("input", { type: "checkbox", class: "form-check-input m-0", "data-tab-badge": "1", checked: tabBadgeEnabled(win) }), t.p.tabBadge),
    ...(helpdesk ? [] : [
      h("h3", { text: t.p.sla }),
      select("sla_alert", t.p.slaChoices, t.p.sla),
      h("h3", { text: t.p.ended }),
      h("div", { class: "glpi-rt-prefs-inline" }, h("label", {}, showResolvedInput, t.p.showResolved), h("label", {}, showClosedInput, t.p.showClosed)),
      h("p", { class: "glpi-rt-help", text: t.p.endedHelp }),
      endedStyleSelect,
    ]),
  );

  const form = h(
    "form",
    { class: `glpi-rt-prefs${helpdesk ? " is-compact" : ""}`, role: "dialog", "aria-label": t.prefs },
    h(
      "div",
      { class: "glpi-rt-prefs-head" },
      h("h2", { class: "h3 mb-0", text: t.prefs }),
      h("button", { type: "button", class: "glpi-rt-icon-btn", title: t.close, "aria-label": t.close, onclick: () => close() }, icon("x")),
    ),
    h(
      "div",
      { class: "glpi-rt-prefs-body" },
      helpdesk ? h("div", { class: "glpi-rt-prefs-stack" }, receiveCol, alertsCol) : h("div", { class: "glpi-rt-prefs-grid" }, receiveCol, alertsCol),
    ),
    h(
      "div",
      { class: "glpi-rt-buttons" },
      h("button", { type: "button", class: "btn btn-outline-secondary", onclick: () => close(), text: t.p.cancel }),
      h("button", { type: "submit", class: "btn btn-primary", text: t.p.save }),
    ),
  ) as HTMLFormElement;
  const overlay = h("div", { class: "glpi-rt-overlay", onclick: (e) => e.target === overlay && close() }, form);
  const onKeyDown = (e: KeyboardEvent) => {
    if (!overlay.isConnected) {
      doc.removeEventListener("keydown", onKeyDown);
      return;
    }
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  const close = () => {
    doc.removeEventListener("keydown", onKeyDown);
    overlay.remove();
  };
  doc.addEventListener("keydown", onKeyDown);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const out: Record<string, boolean | string> = {};
    form.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input[name], select[name]").forEach((el) => {
      out[el.name] = el instanceof HTMLInputElement ? el.checked : el.value;
    });
    // Per-browser settings (not stored in GLPI preferences).
    const desk = form.querySelector<HTMLInputElement>("input[data-desktop]");
    if (desk && desk.checked !== desktopEnabled(win)) void setDesktop(desk.checked, win);
    const tabBadge = form.querySelector<HTMLInputElement>("input[data-tab-badge]");
    if (tabBadge) setTabBadge(tabBadge.checked, win);
    const vol = form.querySelector<HTMLInputElement>("input[data-sound-volume]");
    if (vol) setSoundVolume(Number(vol.value), win);
    const distinct = form.querySelector<HTMLInputElement>("input[data-sound-distinct]");
    if (distinct) setSoundDistinct(distinct.checked, win);
    void save(out as Partial<Preferences>).finally(close);
  });
  doc.body.appendChild(overlay);
  form.querySelector<HTMLElement>("input, select")?.focus();
}
