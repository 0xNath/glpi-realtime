import { jitter } from "./backoff.ts";
import { h, icon } from "./dom.ts";
import { own, register } from "./i18n.ts";
import { composingLabel, labels, look, others } from "./presence.ts";
import type { PresenceUser, ServerMsg, ServerMsgOf } from "./protocol.ts";
import { itemtypeOf } from "./room.ts";
import { SEL } from "./glpi.ts";

/**
 * Who is on each ticket, change or problem of a GLPI list (search results): small avatars
 * next to the title of the rows people are on. GLPI grants each row (READ checked, as
 * when an item is displayed) and the client follows their presence without being in it.
 */

/** Rows a list page may follow at most (server: limits.max_watched_rooms). */
export const MAX_ROWS = 200;
export const MAX_AVATARS = 3;
/** Upper bound (ms) of the random spread before re-granting list rows on reconnect/resync. */
export const LIST_REGRANT_JITTER_MS = 3_000;
/** Session storage key and max age for preserving scroll position across a banner refresh. */
export const SCROLL_STORAGE_KEY = "glpi-rt-list-scroll";
export const SCROLL_MAX_AGE_MS = 30_000;

const FORM_TYPES: Record<string, string> = { ticket: "Ticket", change: "Change", problem: "Problem" };

/**
 * "Ticket:42", "Computer:7"... for a search result row, from its massive action box (any
 * item type: GLPI says which are enabled) or, for tickets, changes and problems, its link.
 */
export function rowKey(row: Element): string | null {
  const box = row.querySelector<HTMLInputElement>(SEL.rowCheckbox);
  const m = box?.name.match(/^item\[([A-Za-z_][A-Za-z0-9_\\]*)\]\[([1-9][0-9]*)\]$/);
  if (m) return `${m[1]}:${m[2]}`;
  for (const a of Array.from(row.querySelectorAll<HTMLAnchorElement>(SEL.formLink))) {
    const [, form, id] = (a.getAttribute("href") ?? "").match(/\/front\/(ticket|change|problem)\.form\.php\?(?:.*&)?id=([1-9][0-9]*)/) ?? [];
    const itemtype = form && own(FORM_TYPES, form);
    if (itemtype && id) return `${itemtype}:${id}`;
  }
  return null;
}

/** Where the avatars go: the title column, else the cell holding the item's link. */
function cellOf(row: Element): Element | null {
  return (
    row.querySelector(SEL.titleCell) ??
    row.querySelector(SEL.formLink)?.closest("td") ??
    row.querySelector(SEL.firstColumn)
  );
}

const TEXT = register("list", {
  fr: {
    // No plural form: translations get one template ("{0}").
    changed: (n: number) => `Éléments modifiés dans cette liste : ${n}`,
    refresh: "Actualiser",
    row: "Modifié depuis l'affichage de la liste",
    stale: "Le temps réel a été interrompu : cette liste a peut-être changé.",
  },
  en: {
    changed: (n: number) => `Items changed in this list: ${n}`,
    refresh: "Refresh",
    row: "Changed since the list was displayed",
    stale: "Live updates were interrupted: this list may have changed.",
  },
});

export interface ListClient {
  user: { id: number } | null;
  state?: string;
  watch(rooms: string[]): void;
  on<K extends ServerMsg["t"]>(type: K, h: (msg: ServerMsgOf<K>) => void): () => void;
}

export class ListPresence {
  private readonly doc: Document;
  private readonly client: ListClient;
  private readonly grant: (items: string[]) => Promise<string[] | null>;
  private readonly lang: string;
  private keys = "";
  private hasScanned = false;
  private sawHello = false;
  private keySet = new Set<string>();
  private lastGranted: string[] = [];
  private watchingRegrantKeys = "";
  private rowIndex = new Map<string, Element[]>();
  private followSeq = 0;
  private readonly users = new Map<string, PresenceUser[]>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private regrantTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly regrantJitterMs: number;
  /** Followed rows that changed since the list was displayed. */
  private readonly changed = new Set<string>();
  /** Changes may have been missed since the list was displayed (`resync`). */
  private stale = false;
  private scrollRestored = false;
  private readonly reload: () => void;

  constructor(
    doc: Document,
    client: ListClient,
    grant: (items: string[]) => Promise<string[] | null>,
    lang: string,
    reload?: () => void,
    regrantJitterMs = LIST_REGRANT_JITTER_MS,
  ) {
    this.doc = doc;
    this.client = client;
    this.grant = grant;
    this.lang = lang;
    this.reload = reload ?? (() => doc.defaultView?.location.reload());
    this.regrantJitterMs = regrantJitterMs;
    this.sawHello = client.state === "open";
    client.on("presence", (m) => {
      if (this.hasScanned && !this.keySet.has(m.room)) return;
      this.users.set(m.room, m.users);
      this.paint(m.room);
    });
    // Someone changed a row: marked, and a banner offers to refresh the list (GLPI draws
    // it; reloading in place would lose the reader's scroll and selection).
    client.on("changed", (m) => {
      if (!this.keySet.has(m.room)) return;
      this.changed.add(m.room);
      this.paint(m.room);
      this.banner();
    });
    // Reconnected after a drop or Valkey restart: re-grant watched rows (grants may have been evicted).
    client.on("hello", () => {
      if (!this.sawHello) {
        this.sawHello = true;
        return;
      }
      if (this.keySet.size > 0) {
        this.watchingRegrantKeys = "";
        this.regrantSoon();
      }
    });
    // Changes may have been missed (the server's link to GLPI's messages was cut): the
    // banner says the list may be out of date, until it is displayed again.
    client.on("resync", () => {
      if (this.keys) {
        this.stale = true;
        this.banner();
      }
      if (this.keySet.size > 0) {
        this.watchingRegrantKeys = "";
        this.regrantSoon();
      }
    });
    // Server dropped watched rooms (e.g. grants expired or evicted after Valkey restart): re-grant once.
    client.on("watching", (m) => {
      if (this.lastGranted.length > 0 && m.rooms.length < this.lastGranted.length && this.watchingRegrantKeys !== this.keys) {
        this.watchingRegrantKeys = this.keys;
        this.regrantSoon();
      }
    });
  }

  private text() {
    return TEXT[this.lang.slice(0, 2).toLowerCase() === "fr" ? "fr" : "en"];
  }

  /** Above the list: how many rows changed, and a button to refresh it. */
  private banner(): void {
    const table = this.doc.querySelector(SEL.results);
    if (!table) return;
    let el = this.doc.querySelector<HTMLElement>(".glpi-rt-list-changed");
    if (!this.changed.size && !this.stale) return el?.remove();
    const t = this.text();
    if (!el) {
      el = h(
        "div",
        { class: "glpi-rt-list-changed alert alert-info", role: "status" },
        h("span", { class: "glpi-rt-list-changed-text" }),
        h("button", {
          type: "button",
          class: "btn btn-sm btn-primary",
          text: t.refresh,
          onclick: () => {
            this.saveScroll();
            this.reload();
          },
        }),
      );
      (table.closest(SEL.resultsWrapper) ?? table).before(el);
    }
    el.querySelector(".glpi-rt-list-changed-text")!.textContent = this.changed.size ? t.changed(this.changed.size) : t.stale;
  }

  /** The list changed (first display, page, sort, filter): follow its rows. */
  scan(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.follow(), 300);
  }

  private regrantSoon(): void {
    if (this.regrantTimer !== null) return;
    const delay = this.regrantJitterMs > 0 ? jitter(this.regrantJitterMs) : 0;
    this.regrantTimer = setTimeout(() => {
      this.regrantTimer = null;
      void this.follow(true);
    }, delay);
    (this.regrantTimer as { unref?: () => void }).unref?.();
  }

  private rows(): Map<string, Element[]> {
    const out = new Map<string, Element[]>();
    for (const row of Array.from(this.doc.querySelectorAll(SEL.resultRows))) {
      const k = rowKey(row);
      if (!k) continue;
      let list = out.get(k);
      if (!list) {
        if (out.size >= MAX_ROWS) continue;
        list = [];
        out.set(k, list);
      }
      list.push(row);
    }
    return out;
  }

  private saveScroll(): void {
    const win = this.doc.defaultView;
    if (!win) return;
    try {
      const storage = win.sessionStorage;
      if (!storage) return;
      const path = (win.location?.pathname ?? "") + (win.location?.search ?? "");
      const y = typeof win.scrollY === "number" && Number.isFinite(win.scrollY) && win.scrollY >= 0 ? win.scrollY : 0;
      storage.setItem(SCROLL_STORAGE_KEY, JSON.stringify({ path, y, at: Date.now() }));
    } catch {
      /* ignore unavailable storage */
    }
  }

  private restoreScroll(): void {
    const win = this.doc.defaultView;
    if (!win) return;
    try {
      const storage = win.sessionStorage;
      if (!storage) return;
      const raw = storage.getItem(SCROLL_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { path?: unknown; y?: unknown; at?: unknown } | null;
      const path = (win.location?.pathname ?? "") + (win.location?.search ?? "");
      const age = typeof parsed?.at === "number" && Number.isFinite(parsed.at) ? Date.now() - parsed.at : Infinity;
      if (
        parsed &&
        typeof parsed === "object" &&
        parsed.path === path &&
        age >= -5_000 &&
        age <= SCROLL_MAX_AGE_MS &&
        typeof parsed.y === "number" &&
        Number.isFinite(parsed.y) &&
        parsed.y >= 0
      ) {
        storage.removeItem(SCROLL_STORAGE_KEY);
        if (typeof win.scrollTo === "function") win.scrollTo(0, parsed.y);
      } else if (age > SCROLL_MAX_AGE_MS) {
        storage.removeItem(SCROLL_STORAGE_KEY);
      }
    } catch {
      /* ignore malformed or unavailable storage */
    }
  }

  private async follow(force = false): Promise<void> {
    if (!this.scrollRestored) {
      this.scrollRestored = true;
      this.restoreScroll();
    }
    this.hasScanned = true;
    const rows = this.rows();
    this.rowIndex = rows;
    const keys = [...rows.keys()].sort().join(",");
    const changedRows = keys !== this.keys;
    if (!force && !changedRows) {
      for (const [k, els] of rows) {
        for (const row of els) this.paintRow(k, row);
      }
      return;
    }
    if (this.regrantTimer !== null) {
      clearTimeout(this.regrantTimer);
      this.regrantTimer = null;
    }
    const seq = ++this.followSeq;
    const nextKeySet = new Set(rows.keys());
    this.keySet = nextKeySet;
    if (changedRows) {
      this.watchingRegrantKeys = "";
      // Another page, sort or filter: what changed concerned the rows that were shown.
      this.changed.clear();
      this.stale = false;
      this.banner();
    }
    for (const k of Array.from(this.users.keys())) {
      if (!nextKeySet.has(k)) this.users.delete(k);
    }
    const granted = rows.size ? await this.grant([...rows.keys()]).catch(() => null) : [];
    // Another scan started while grant() was in flight (including A -> B -> A): drop the stale response.
    if (this.followSeq !== seq) return;
    if (granted === null) return;
    this.keys = keys;
    this.lastGranted = granted;
    this.client.watch(granted);
    for (const [k, els] of this.rowIndex) {
      for (const row of els) this.paintRow(k, row);
    }
  }

  private paint(room: string): void {
    if (this.hasScanned && !this.keySet.has(room)) return;
    let els = this.rowIndex.get(room);
    if (!els || els.some((r) => !r.isConnected)) {
      this.rowIndex = this.rows();
      els = this.rowIndex.get(room);
    }
    if (!els) return;
    for (const row of els) this.paintRow(room, row);
  }

  private paintRow(room: string, row: Element): void {
    const changed = this.changed.has(room);
    if (row.classList.contains("glpi-rt-row-changed") !== changed) {
      row.classList.toggle("glpi-rt-row-changed", changed);
      if (changed) row.setAttribute("title", this.text().row);
      else row.removeAttribute("title");
    }
    const cell = cellOf(row);
    if (!cell) return;
    const list = others(this.users.get(room) ?? [], this.client.user?.id);
    // Unchanged: leave the DOM alone (a change would wake the page's observer again).
    const sig = list.map((u) => `${u.id}:${u.active ? 1 : 0}:${u.avatar?.picture ?? ""}:${u.composing ?? ""}`).join(",");
    const old = cell.querySelector<HTMLElement>(".glpi-rt-row-presence");
    if ((old?.dataset.sig ?? "") === sig) return;
    old?.remove();
    if (!list.length) return;
    const t = labels(this.lang, itemtypeOf(room));
    const box = h("span", { class: "glpi-rt-row-presence", role: "img", "data-sig": sig, "aria-label": `${t.also} ${list.map((u) => u.name).join(", ")}` });
    for (const u of list.slice(0, MAX_AVATARS)) {
      const l = look(u);
      const comp = composingLabel(t, u.composing);
      const cls = `glpi-rt-mini ${u.active ? "is-active" : "is-inactive"}${comp ? " is-composing" : ""}`;
      const title = comp ? `${u.name} — ${comp}` : `${u.name} — ${u.active ? t.active : t.inactive}`;
      const el = h("span", { class: cls, title, text: l.text });
      el.style.backgroundImage = l.picture ? `url("${l.picture}")` : "";
      el.style.backgroundColor = l.picture ? "transparent" : l.bg;
      el.style.color = l.fg;
      if (comp) {
        el.appendChild(h("span", { class: "glpi-rt-avatar-badge", "aria-hidden": "true" }, icon("pencil")));
      }
      box.append(el);
    }
    if (list.length > MAX_AVATARS) {
      const rest = list.slice(MAX_AVATARS);
      box.append(h("span", { class: "glpi-rt-mini is-more", title: rest.map((u) => u.name).join(", "), text: `+${rest.length}` }));
    }
    cell.append(box);
  }
}
