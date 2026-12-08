import { safeHref } from "./dom.ts";
import { MARK, userScope } from "./glpi.ts";
import { eventText, filterByAlertLevel, type InboxItem, type InboxList, type Labels } from "./inbox.ts";

/**
 * Desktop notifications (the browser's Notification API) for new bell items while the GLPI
 * tab is in the background. Opt-in per browser (it asks for permission); the text comes
 * from the bell's list, which GLPI built after checking READ on each item.
 */

const KEY = "glpi-rt-desktop";
export const ACTIVE_ROOM_KEY = "glpi-rt-active-room";
/** How long another tab's foreground room claim stays valid without a heartbeat (ms). */
export const ACTIVE_ROOM_TTL_MS = 90_000;
const ACTIVE_ROOM_HEARTBEAT_MS = 30_000;

/** User/profile-scoped localStorage key for cross-tab foreground room tracking. */
export function activeRoomKey(doc: Document): string {
  const scope = userScope(doc);
  return scope ? `${ACTIVE_ROOM_KEY}:${scope}` : ACTIVE_ROOM_KEY;
}

/** Rooms currently rendered in `doc` (via GLPI's `data-glpi-realtime-room` markers). */
export function openRooms(doc: Document): Set<string> {
  const out = new Set<string>();
  doc.querySelectorAll?.(`[${MARK.room}]`).forEach((el) => {
    const room = el.getAttribute(MARK.room);
    if (room) out.add(room);
  });
  return out;
}

/**
 * Rooms the user is actively looking at right now — either in this visible tab or in
 * another focused GLPI tab of the same origin (shared via `localStorage`).
 */
export function activeForegroundRooms(doc: Document, now = Date.now()): Set<string> {
  const out = new Set<string>();
  if (doc.visibilityState === "visible") {
    for (const r of openRooms(doc)) out.add(r);
  }
  const storageKey = activeRoomKey(doc);
  try {
    const raw = doc.defaultView?.localStorage?.getItem(storageKey);
    if (raw) {
      const parsed = JSON.parse(raw) as { rooms?: unknown; ts?: unknown };
      if (Array.isArray(parsed.rooms) && typeof parsed.ts === "number" && now - parsed.ts < ACTIVE_ROOM_TTL_MS) {
        for (const r of parsed.rooms) {
          if (typeof r === "string" && r) out.add(r);
        }
      }
    }
  } catch {
    /* storage unavailable or malformed */
  }
  return out;
}

/** Filters out fresh items whose ticket/object is already open in the active foreground tab. */
export function filterAlertable(doc: Document, fresh: InboxItem[], now = Date.now()): InboxItem[] {
  const active = activeForegroundRooms(doc, now);
  if (active.size === 0) return fresh;
  return fresh.filter((it) => !active.has(it.key));
}

/**
 * Publishes this tab's open room(s) to `localStorage` while the tab is visible and focused,
 * so background tabs (e.g. a ticket list) suppress redundant sound/desktop notifications
 * for the ticket the user is already viewing in the foreground.
 */
export function trackActiveRoom(doc: Document): () => void {
  const win = doc.defaultView;
  if (!win) return () => {};
  const tab = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const storageKey = activeRoomKey(doc);
  let blurTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelBlur = () => {
    if (blurTimer !== null) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
  };

  const clear = () => {
    cancelBlur();
    try {
      const raw = win.localStorage?.getItem(storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { tab?: unknown };
      if (parsed.tab === tab) win.localStorage.removeItem(storageKey);
    } catch {
      /* storage unavailable */
    }
  };

  const publish = () => {
    cancelBlur();
    const focused = typeof doc.hasFocus === "function" ? doc.hasFocus() : true;
    const rooms = doc.visibilityState === "visible" && focused ? Array.from(openRooms(doc)) : [];
    if (rooms.length === 0) {
      clear();
      return;
    }
    try {
      win.localStorage?.setItem(storageKey, JSON.stringify({ tab, rooms, ts: Date.now() }));
    } catch {
      /* storage unavailable */
    }
  };

  // On blur, focus may have moved into an embedded iframe (e.g. TinyMCE): re-check on the next tick.
  const onBlur = () => {
    cancelBlur();
    blurTimer = setTimeout(() => {
      blurTimer = null;
      publish();
    }, 0);
    (blurTimer as { unref?: () => void }).unref?.();
  };

  publish();
  win.addEventListener("focus", publish);
  win.addEventListener("blur", onBlur);
  win.addEventListener("pagehide", clear);
  doc.addEventListener("visibilitychange", publish);
  const timer = setInterval(publish, ACTIVE_ROOM_HEARTBEAT_MS);
  (timer as { unref?: () => void }).unref?.();

  return () => {
    clearInterval(timer);
    cancelBlur();
    win.removeEventListener("focus", publish);
    win.removeEventListener("blur", onBlur);
    win.removeEventListener("pagehide", clear);
    doc.removeEventListener("visibilitychange", publish);
    clear();
  };
}

export function desktopSupported(win: Window = window): boolean {
  return "Notification" in win;
}

export function desktopEnabled(win: Window = window): boolean {
  try {
    return desktopSupported(win) && win.Notification?.permission === "granted" && win.localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

/** Turns them on (asking the browser) or off. Resolves to the resulting state. */
export async function setDesktop(on: boolean, win: Window = window): Promise<boolean> {
  try {
    if (!on || !desktopSupported(win)) {
      win.localStorage.setItem(KEY, "0");
      return false;
    }
    const N = win.Notification;
    if (!N) return false;
    const perm = N.permission === "granted" ? "granted" : await N.requestPermission();
    win.localStorage.setItem(KEY, perm === "granted" ? "1" : "0");
    return perm === "granted";
  } catch {
    return false;
  }
}

/** What a desktop notification says for one bell item. */
export function desktopText(list: InboxList, it: InboxItem, t: Labels): { title: string; body: string; url: string } | null {
  const o = list.objects[it.key];
  if (!o) return null;
  return {
    title: `#${o.id} ${o.title}`.slice(0, 120),
    body: eventText(it, list.preferences.update_message_style, t),
    url: o.url,
  };
}

/** Shows up to three notifications for new items, when the tab is not visible and the item is not open in another focused tab. */
export function notifyDesktop(doc: Document, list: InboxList, fresh: InboxItem[], t: Labels): void {
  const win = doc.defaultView;
  if (!win || doc.visibilityState === "visible" || !desktopEnabled(win)) return;
  const N = win.Notification;
  if (!N) return;
  const alertable = filterByAlertLevel(filterAlertable(doc, fresh), list.objects, list.preferences);
  for (const it of alertable.slice(0, 3)) {
    const n = desktopText(list, it, t);
    if (!n) continue;
    // One per item: a newer event on the same ticket replaces the previous notification.
    const note = new N(n.title, { body: n.body, tag: `glpi-rt-${it.key}` });
    note.onclick = () => {
      win.focus();
      const href = safeHref(n.url);
      if (href) win.location.href = href;
      note.close();
    };
  }
}
