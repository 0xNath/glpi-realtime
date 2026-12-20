import { ActivityTracker } from "./activity.ts";
import { glpiHeaders } from "./http.ts";
import { RealtimeClient } from "./client.ts";
import { trackActiveRoom } from "./desktop.ts";
import { type DiagnosticsHandle, DiagnosticsTracker } from "./diagnostics.ts";
import { Bell, InboxController } from "./bell.ts";
import { InboxApi, type InboxList, labelsFor } from "./inbox.ts";
import { FieldsEditor, targetFor } from "./editor.ts";
import { applyCatalog, needsCatalog } from "./i18n.ts";
import { ListPresence, rowKey } from "./list.ts";
import { AnchorReporter, bellProblems, checkPage, isModalContext, listProblems, MARK, SEL, timelineProblems, userIdFromScope, userScope } from "./glpi.ts";
import { LiveTimeline, TIMELINE_EVENTS } from "./timeline.ts";
import { Toasts } from "./notifications.ts";
import { InboxPage } from "./page.ts";
import { Chime, type SoundKind } from "./sound.ts";
import { TabCoordinator } from "./tabs.ts";
import { createWebSocketFactory } from "./transport.ts";
import { liveStatus, render, setStatus } from "./presence.ts";
import { markRows, markTimeline } from "./unread.ts";
import { UpdatesBanner } from "./updates.ts";
import { roomParts } from "./room.ts";
import { installEasterEgg } from "./easteregg.ts";

declare global {
  interface Window {
    glpiRealtime?: RealtimeClient;
    __glpiRealtimeDiagnostics?: DiagnosticsHandle;
  }
}

const ROOM_ATTR = MARK.room;

/** What GLPI's pages lack (see glpi.ts), told to the plugin's checks. */
let anchors: AnchorReporter | null = null;

/** Rooms are announced by the plugin in the item forms (`post_item_form` hook). */
function roomsIn(root: ParentNode): string[] {
  const out: string[] = [];
  root.querySelectorAll?.(`[${ROOM_ATTR}]`).forEach((el) => {
    const room = el.getAttribute(ROOM_ATTR);
    if (room) out.push(room);
  });
  return out;
}

/**
 * Technicians get the bell (and the full page); the self-service interface, which GLPI
 * answers with `enabled: false`, gets toasts. The bell refreshes when the server pushes,
 * and polls every minute only while the WebSocket is down.
 */
/** The bell's latest list: list rows are marked from it whenever they appear (GLPI draws
 * search results after the page) or it changes. */
let inbox: InboxList | null = null;

/** Captured when the bundle executes so we can locate sibling `realtime-worker.js` with GLPI's exact URL & cache-bust query. */
const BUNDLE_SRC = typeof document !== "undefined" ? (document.currentScript as HTMLScriptElement | null)?.src ?? "" : "";

export function workerUrlFor(doc: Document, rootDoc: string): string {
  const src = BUNDLE_SRC || doc.querySelector<HTMLScriptElement>('script[src*="realtime.js"]')?.src || "";
  if (src) {
    const replaced = src.replace(/realtime\.js(?=[?#]|$)/, "realtime-worker.js");
    if (replaced !== src) return replaced;
  }
  return `${rootDoc}/plugins/realtime/realtime-worker.js`;
}

function startInbox(
  client: RealtimeClient,
  rootDoc: string,
  tabs: TabCoordinator,
  diagnostics: DiagnosticsTracker,
  onInterface?: (iface: "helpdesk" | "central") => void,
): void {
  const report = anchors;
  const api = new InboxApi(rootDoc, undefined, (outcome) => diagnostics.recordInboxCache(outcome));
  const t = labelsFor(document.documentElement.lang || navigator.language || "en");
  const pageRoot = document.getElementById("glpi-rt-inbox-page");
  void api.list(pageRoot ? { read: true, full: true } : {}).then((first) => {
    if (!first) {
      // The bell could not load (plugin tables not created yet?): toasts at least.
      const toasts = new Toasts(document, rootDoc);
      client.on("notification", (msg) => {
        if (msg.t === "notification" && msg.alert && msg.kind !== "inbox") toasts.show(msg, client.user?.id);
      });
      return;
    }
    onInterface?.(first.interface === "helpdesk" ? "helpdesk" : "central");
    const ctl = new InboxController(api, !!pageRoot, {
      tabs,
      onBroadcastReceived: () => diagnostics.recordInboxBroadcast(),
    });
    const chime = new Chime(window);
    const playChime = (kind?: SoundKind, opts?: { force?: boolean; volume?: number }) => {
      if (opts?.force) {
        chime.play(kind, opts);
        return;
      }
      if (chime.canPlay()) {
        if (tabs.claimChime()) chime.play(kind, opts);
      } else {
        tabs.requestRing(kind ?? "default");
      }
    };
    tabs.onRingRequest((kind) => {
      if (chime.canPlay() && tabs.claimChime()) chime.play(kind);
    });
    if (pageRoot) {
      ctl.withRead = true;
      new InboxPage(pageRoot, ctl, api, t, playChime);
    } else {
      const bell = new Bell({ doc: document, ctl, api, t, rootDoc, tabs, ring: playChime });
      report?.report(bellProblems(document, bell.docked));
      // Lists: the rows of items with unread notifications, kept in step with the bell.
      ctl.onChange((l) => {
        inbox = l;
        markRows(document, l);
      });
    }
    client.on("notification", (msg) => {
      if (msg.t === "notification") ctl.refresh(msg.alert);
    });
    // Skip redundant refresh on the initial startup `hello` right after seeding `first`;
    // refresh with jitter on subsequent reconnections and `resync`.
    let sawInitialHello = client.state === "open";
    client.on("hello", () => {
      if (!sawInitialHello) {
        sawInitialHello = true;
        return;
      }
      ctl.refresh(false, true);
    });
    client.on("resync", () => ctl.refresh(false, true));
    setInterval(() => {
      if (client.state !== "open" && client.state !== "revoked" && client.state !== "stopped") ctl.refresh();
    }, 60_000);
    ctl.seed(first);
  });
}

/**
 * The web server's location to the server: the plugin setting `ws_path`, which the plugin
 * writes in every page's head (and as the session cookie's Path). "/ws" without it.
 */
export function wsPath(doc: Document): string {
  const path = doc.querySelector<HTMLMetaElement>('meta[name="glpi-realtime-ws-path"]')?.content ?? "";
  return /^\/(?!\/)[A-Za-z0-9_/.-]*$/.test(path) ? path : "/ws";
}

export type Module = "presence" | "locks" | "timeline" | "drafts" | "bell";

const ALL_MODULES: readonly Module[] = ["presence", "locks", "timeline", "drafts", "bell"];

/**
 * Enabled modules, from the plugin's `glpi-realtime-features` meta tag.
 * When the tag is absent (older plugin or tests without it), every module is enabled.
 */
export function enabledFeatures(doc: Document): Set<Module> {
  const meta = doc.querySelector<HTMLMetaElement>('meta[name="glpi-realtime-features"]');
  if (!meta) return new Set(ALL_MODULES);
  const raw = meta.content.trim();
  if (!raw) return new Set();
  const known = new Set<string>(ALL_MODULES);
  const out = new Set<Module>();
  for (const part of raw.split(",")) {
    const name = part.trim();
    if (known.has(name)) out.add(name as Module);
  }
  return out;
}

/** Synchronous user/interface/profile scope from GLPI's `<meta name="glpi-realtime-user">` tag. */
export { userScope };

function boot(): void {
  if (window.glpiRealtime || !("WebSocket" in window)) return;
  const features = enabledFeatures(document);
  const diagnostics = new DiagnosticsTracker();
  diagnostics.setFeatures(features);
  const initialScope = userScope(document);
  const canLead = !document.getElementById("glpi-rt-inbox-page");
  const tabs = new TabCoordinator({ win: window, doc: document, scope: initialScope, requireScope: true, canLead });
  diagnostics.setTabRole(tabs.hasChannel() ? (tabs.isLeader() ? "leader" : "follower") : "single");
  tabs.onLeaderChange((leader) => diagnostics.setTabRole(leader ? "leader" : "follower"));
  let scopeUid: number | null = null;
  let scopeIface: "helpdesk" | "central" | null = null;
  const updateTabScope = () => {
    if (initialScope !== null || scopeUid === null) return;
    if (features.has("bell") && scopeIface === null) return;
    tabs.setScope(scopeIface ? `u${scopeUid}:${scopeIface}` : `u${scopeUid}`);
  };
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  let debugFlag = false;
  try {
    debugFlag = window.localStorage?.getItem?.("glpi-realtime-debug") === "1";
  } catch {
    debugFlag = false;
  }
  const debug = debugFlag ? console.debug.bind(console) : undefined;
  const rootDoc: string = window.CFG_GLPI?.root_doc ?? "";
  const client = new RealtimeClient({
    url: `${scheme}//${location.host}${wsPath(document)}`,
    WebSocket: createWebSocketFactory({
      workerUrl: workerUrlFor(document, rootDoc),
      win: window,
      scope: initialScope,
      onTransport: (kind) => diagnostics.setTransport(kind),
    }),
    diagnostics,
    heartbeat: true,
    expectedUserId: userIdFromScope(initialScope),
    ...(debug ? { debug } : {}),
    // Rights on the item may have changed: GLPI recomputes our grant (or removes it).
    regrant: async (room) => {
      const q = new URLSearchParams(roomParts(room));
      const resp = await fetch(`${rootDoc}/plugins/realtime/ajax/grant.php?${q}`, {
        credentials: "same-origin",
        headers: { "X-Requested-With": "XMLHttpRequest" },
        redirect: "manual",
      });
      if (resp.status >= 500) return false;
      return resp.ok || resp.status === 401 || resp.status === 403 || resp.type === "opaqueredirect";
    },
    // Our token is unknown (Valkey lost it): this GLPI request issues a new one.
    refreshSession: async (startedAt) => {
      // Only reuse a cross-tab refresh lease when this page has an explicit user/profile scope
      // AND another same-scope tab completed `ajax/session.php` AFTER this tab disconnected
      // (so a pre-disconnect lease can never mask a profile switch or logout).
      const leaseKey = initialScope !== null ? `glpi-rt-session-refreshed:${initialScope}` : null;
      if (leaseKey !== null && typeof startedAt === "number") {
        try {
          const last = Number(window.localStorage?.getItem?.(leaseKey) ?? "0");
          const age = Date.now() - last;
          if (Number.isFinite(last) && last >= startedAt && Number.isFinite(age) && age >= 0 && age < 5_000) {
            return true;
          }
        } catch {
          /* storage unavailable */
        }
      }
      const resp = await fetch(`${rootDoc}/plugins/realtime/ajax/session.php`, {
        credentials: "same-origin",
        headers: { "X-Requested-With": "XMLHttpRequest" },
        redirect: "manual", // logged out: GLPI redirects to its login page
      });
      if (resp.status >= 500 || resp.status === 429) return "retry";
      if (!resp.ok) return false;
      const data = (await resp.json().catch(() => null)) as { ok?: unknown; scope?: unknown } | null;
      if (data?.ok !== true) return false;
      // If another tab switched accounts or GLPI profiles, permanently revoke this stale tab
      // (even on 2x 401 refresh) instead of reconnecting under a different identity/profile.
      if (initialScope !== null && typeof data.scope === "string" && data.scope !== initialScope) {
        return "revoked";
      }
      if (leaseKey !== null) {
        try {
          window.localStorage?.setItem?.(leaseKey, String(Date.now()));
        } catch {
          /* ignore */
        }
      }
      return true;
    },
  });
  window.glpiRealtime = client;
  window.__glpiRealtimeDiagnostics = diagnostics.handle();
  anchors = new AnchorReporter(
    (m) =>
      fetch(`${rootDoc}/plugins/realtime/ajax/anchors.php`, {
        method: "POST",
        credentials: "same-origin",
        headers: glpiHeaders(document, true),
        body: JSON.stringify(m),
      }),
    location.pathname,
  );

  const activity = new ActivityTracker({ doc: document, win: window, onChange: (a) => client.setActive(a) });
  client.setActive(activity.reported);
  trackActiveRoom(document);
  for (const room of roomsIn(document)) client.subscribe(room);

  // The link's status in each item's presence bar, even when nobody else is there.
  const forbidden = new Set<string>();
  const showStatus = () => {
    if (!features.has("presence")) return;
    for (const room of client.followed()) {
      setStatus(document, room, liveStatus(client.state, client.retrying, client.isJoined(room), forbidden.has(room)), client.user?.id);
    }
  };
  if (features.has("presence")) {
    client.onState(showStatus);
    client.on("subscribed", (msg) => {
      if (msg.t === "subscribed") forbidden.delete(msg.room);
      showStatus();
    });
    showStatus();

    client.on("presence", (msg) => {
      // Rows of a list are drawn by ListPresence; the bar is for the item being displayed.
      if (msg.t === "presence" && (client.isJoined(msg.room) || !client.isWatched(msg.room))) {
        render(document, msg.room, msg.users, client.user?.id);
      }
    });
  }

  // Lists of tickets, changes and problems: who is on each row.
  let list: ListPresence | null = null;
  const followList = () => {
    if (!features.has("presence")) return;
    if (!document.querySelector(SEL.results)) return;
    const rows = Array.from(document.querySelectorAll(SEL.resultRows));
    anchors?.report(listProblems(rows, rows.filter((r) => rowKey(r)).length));
    list ??= new ListPresence(
      document,
      client,
      async (items) => {
        try {
          const resp = await fetch(`${rootDoc}/plugins/realtime/ajax/grants.php`, {
            method: "POST",
            credentials: "same-origin",
            headers: glpiHeaders(document, true),
            body: JSON.stringify({ items }),
          });
          if (!resp.ok) return null;
          const data: unknown = await resp.json();
          const rooms = data && typeof data === "object" && "rooms" in data ? data.rooms : null;
          return Array.isArray(rooms) ? rooms.filter((r): r is string => typeof r === "string") : null;
        } catch {
          return null;
        }
      },
      document.documentElement.lang || navigator.language || "en",
    );
    list.scan();
  };
  followList();
  let timeline: LiveTimeline | null = null;
  const banner = new UpdatesBanner(document);
  client.on("event", (msg) => {
    if (msg.t !== "event") return;
    // Our own change made from this very tab: the page already shows it.
    if (msg.by.id === client.user?.id && document.hasFocus()) return;
    // Followups, tasks, solutions... are added to the timeline live: no "refresh" banner.
    if (timeline && TIMELINE_EVENTS.test(msg.kind)) return;
    banner.add(msg.room, msg, client.user?.id);
  });
  // The server may have missed changes (its link to Valkey was cut): the items shown may
  // be out of date, timeline included. Presence, locks and drafts are sent again.
  client.on("resync", () => {
    for (const room of client.followed()) {
      if (client.isJoined(room)) banner.stale(room);
    }
  });
  client.on("unsubscribed", (msg) => {
    if (msg.t !== "unsubscribed" || msg.reason !== "forbidden") return;
    forbidden.add(msg.room);
    // The client no longer follows the room (showStatus would not see it): said here.
    if (features.has("presence")) {
      setStatus(document, msg.room, "unavailable", client.user?.id);
      render(document, msg.room, [], client.user?.id);
    }
    banner.lost(msg.room);
  });
  client.on("hello", (msg) => {
    if (msg.t !== "hello") return;
    scopeUid = msg.user.id;
    updateTabScope();
  });
  if (features.has("bell")) {
    startInbox(client, rootDoc, tabs, diagnostics, (iface) => {
      scopeIface = iface;
      updateTabScope();
    });
  }

  // Single editor of the item's fields. The form arrives with its tab, after the page (and
  // again when the tab reloads): created when it appears, then follows it. GLPI's own lock,
  // when enabled, removes the Save button: nothing to coordinate then.
  let editor: FieldsEditor | null = null;
  const followForm = () => {
    anchors?.report(checkPage(document).filter((p) => features.has(p.feature as Module)));
    // The timeline of the same tab: placeholders of who is writing, items added live. If
    // GLPI's markup is not what it follows, it stays off: the "refresh" banner instead.
    if (features.has("timeline")) {
      if (timeline) {
        timeline.attach();
      } else {
        const tl = document.querySelector(SEL.timeline);
        if (tl && timelineProblems(document, tl).length === 0) {
          const room = roomsIn(document)[0];
          if (room) {
            timeline = new LiveTimeline(document, client, room, document.documentElement.lang || navigator.language || "en", {
              drafts: features.has("drafts"),
              locks: features.has("locks"),
              tabs,
              onSharedTimeline: () => diagnostics.recordTimelineBroadcast(),
            });
          }
        }
      }
    }
    if (!features.has("locks")) return;
    if (editor) return editor.attach();
    const room = roomsIn(document)[0];
    if (!room) return;
    // Tickets, changes, problems: the fields panel; other items: their main form.
    const target = targetFor(document, room);
    const form = target.form();
    const save = form && (form.querySelector(SEL.saveButton) ?? target.outside().find((b) => b.matches("[name='update']")));
    if (!save) return;
    editor = new FieldsEditor(document, client, room, document.documentElement.lang || navigator.language || "en", target);
  };
  followForm();
  if (features.has("timeline")) markTimeline(document);

  // Connection lost: the bars say so (the state changes) and show nobody until the server
  // sends the lists again.

  // GLPI loads tabs and forms dynamically: follow the DOM, ignoring our own .glpi-rt-* widgets
  // and coalescing bursts via microtask so rendering presence/bell/drafts never causes DOM thrashing.
  // Modifier classes applied onto GLPI-owned elements (body, search rows, timeline items) must not
  // classify those GLPI containers as plugin widgets.
  const GLPI_MODIFIER_CLASSES = new Set([
    "glpi-rt-fields-locked",
    "glpi-rt-row-changed",
    "glpi-rt-row-unread",
    "glpi-rt-new",
    "glpi-rt-unread",
  ]);
  const isPluginEl = (el: Element | null): boolean => {
    for (let cur: Element | null = el; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
      // Use getAttribute("id") rather than cur.id: GLPI's <form> elements hold <input name="id">,
      // which shadows HTMLFormElement.id with an HTMLInputElement in real browsers.
      if (cur.getAttribute("id")?.startsWith("glpi-rt-")) return true;
      for (const c of cur.classList) {
        if (c.startsWith("glpi-rt-") && !GLPI_MODIFIER_CLASSES.has(c)) return true;
      }
    }
    return false;
  };
  const touchesList = (el: Element): boolean =>
    el.matches?.(SEL.results) ||
    el.matches?.(SEL.resultRows) ||
    !!el.closest?.(SEL.results) ||
    !!el.querySelector?.(SEL.results);

  let domQueued = false;
  let domListDirty = false;
  const flushDom = () => {
    domQueued = false;
    const listChanged = domListDirty;
    domListDirty = false;
    followForm();
    if (listChanged) {
      followList();
      if (inbox) markRows(document, inbox); // search results drawn after the bell loaded
    }
    if (features.has("timeline")) markTimeline(document); // a form loaded after the page (GLPI's tabs)
    showStatus(); // the title bar may have just appeared
  };

  new MutationObserver((mutations) => {
    let external = false;
    for (const m of mutations) {
      if (m.target instanceof Element && isPluginEl(m.target)) continue;
      let recordExternal = false;
      for (const n of m.addedNodes) {
        if (!(n instanceof Element) || isPluginEl(n)) continue;
        recordExternal = true;
        const own = n.getAttribute(ROOM_ATTR);
        if (own) client.subscribe(own);
        for (const room of roomsIn(n)) client.subscribe(room);
        if (!domListDirty && touchesList(n)) domListDirty = true;
      }
      if (!recordExternal || !domListDirty) {
        for (const n of m.removedNodes) {
          if (n instanceof Element && !isPluginEl(n)) {
            recordExternal = true;
            if (!domListDirty && touchesList(n)) domListDirty = true;
            if (recordExternal && domListDirty) break;
          }
        }
      }
      if (recordExternal) {
        external = true;
        if (!domListDirty && m.target instanceof Element && touchesList(m.target)) domListDirty = true;
      }
    }
    if (external && !domQueued) {
      domQueued = true;
      queueMicrotask(flushDom);
    }
  }).observe(document.body, { childList: true, subtree: true });

  client.start();

  if (!document.getElementById("glpi-rt-world-root")) {
    installEasterEgg({
      doc: document,
      win: window,
      rootDoc,
      isCentral: () => (initialScope !== null ? initialScope.includes(":central:") : scopeIface === "central"),
    });
  }
}

/**
 * Other languages than French and English: their texts, before anything is drawn. Run once
 * per page when the bundle loads (below); exported for the tests, which load several pages.
 */
export async function start(): Promise<void> {
  if (isModalContext(window, document)) return;
  const lang = document.documentElement.lang || navigator.language || "en";
  if (needsCatalog(lang)) {
    const root: string = window.CFG_GLPI?.root_doc ?? "";
    try {
      const resp = await fetch(`${root}/plugins/realtime/ajax/i18n.php`, { credentials: "same-origin" });
      if (resp.ok) applyCatalog(await resp.json());
    } catch {
      /* English then */
    }
  }
  boot();
}

/** Starts once GLPI's page is loaded: at once if it already is. */
export function autostart(): void {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => void start(), { once: true });
  } else {
    void start();
  }
}

autostart();
