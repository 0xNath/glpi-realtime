import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ACTIVE_ROOM_KEY,
  ACTIVE_ROOM_TTL_MS,
  activeForegroundRooms,
  desktopText,
  filterAlertable,
  notifyDesktop,
  trackActiveRoom,
} from "../src/desktop.ts";
import { type InboxList, LABELS } from "../src/inbox.ts";
import { page } from "./dom.ts";

const list = {
  enabled: true,
  items: [],
  objects: { "Ticket:4": { type: "Ticket", id: 4, title: "Imprimante en panne", url: "/front/ticket.form.php?id=4", status: 2 } },
  users: {},
  counts: {},
  preferences: { update_message_style: "priority", resolved_closed_style: "separate" },
  can_see_others: false,
} as unknown as InboxList;
const item = { id: 1, key: "Ticket:4", event: "assigned", channel: "direct", detail: null, is_read: false, actor: 0, date: "", ts: 0, queue: "mine" } as const;

test("text of a desktop notification", () => {
  assert.deepEqual(desktopText(list, { ...item }, LABELS.fr), {
    title: "#4 Imprimante en panne",
    body: "Vous avez été attribué",
    url: "/front/ticket.form.php?id=4",
  });
  assert.equal(desktopText(list, { ...item, key: "Ticket:9" }, LABELS.fr), null, "unknown (unreadable) item: nothing");
});

test("only in the background, only when enabled", () => {
  const shown: string[] = [];
  class N {
    static permission = "granted";
    onclick: (() => void) | null = null;
    constructor(title: string) {
      shown.push(title);
    }
    close() {}
  }
  const store = new Map([["glpi-rt-desktop", "1"]]);
  const win = { Notification: N, localStorage: { getItem: (k: string) => store.get(k) ?? null }, focus() {}, location: {} };
  const doc = (visibilityState: string) => ({ visibilityState, defaultView: win }) as unknown as Document;
  notifyDesktop(doc("visible"), list, [{ ...item }], LABELS.en);
  assert.deepEqual(shown, [], "visible tab: the bell is enough");
  notifyDesktop(doc("hidden"), list, [{ ...item }], LABELS.en);
  assert.deepEqual(shown, ["#4 Imprimante en panne"]);
  store.set("glpi-rt-desktop", "0");
  notifyDesktop(doc("hidden"), list, [{ ...item }], LABELS.en);
  assert.equal(shown.length, 1, "turned off");
});

test("turning them on asks the browser once; off, refused, unsupported or blocked: off", async () => {
  const { setDesktop, desktopEnabled } = await import("../src/desktop.ts");
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  let asked = 0;
  let answer = "granted";
  const N = { permission: "default", requestPermission: async () => (asked++, answer) };
  const win = { Notification: N, localStorage: storage } as unknown as Window;
  assert.equal(await setDesktop(true, win), true);
  assert.equal(asked, 1);
  N.permission = "granted";
  assert.equal(desktopEnabled(win), true);
  assert.equal(await setDesktop(true, win), true);
  assert.equal(asked, 1, "already granted: not asked again");
  assert.equal(await setDesktop(false, win), false);
  assert.equal(desktopEnabled(win), false, "turned off here, whatever the browser allows");
  N.permission = "default";
  answer = "denied";
  assert.equal(await setDesktop(true, win), false, "refused by the user");
  assert.equal(store.get("glpi-rt-desktop"), "0");
  assert.equal(await setDesktop(true, { localStorage: storage } as unknown as Window), false, "no Notification API");
  const blocked = { Notification: N, get localStorage(): Storage { throw new Error("blocked"); } } as unknown as Window;
  assert.equal(await setDesktop(true, blocked), false, "storage blocked (private mode)");
  N.permission = "granted"; // so that the storage is read, and throws
  assert.equal(desktopEnabled(blocked), false);
});

test("a click on the notification focuses GLPI and opens the item, GLPI's own paths only", () => {
  const notes: any[] = [];
  class N {
    static permission = "granted";
    onclick: (() => void) | null = null;
    closed = false;
    constructor() {
      notes.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  let focused = 0;
  const win = { Notification: N, localStorage: { getItem: () => "1" }, focus: () => focused++, location: { href: "" } };
  const doc = { visibilityState: "hidden", defaultView: win } as unknown as Document;
  const foreign = { ...list, objects: { ...list.objects, "Ticket:5": { ...list.objects["Ticket:4"], id: 5, url: "//evil.example/x" } } } as InboxList;
  notifyDesktop(doc, foreign, [{ ...item }, { ...item, key: "Ticket:5" }], LABELS.en);
  notes[0].onclick();
  assert.equal(win.location.href, "/front/ticket.form.php?id=4");
  assert.equal(notes[0].closed, true);
  win.location.href = "";
  notes[1].onclick();
  assert.equal(win.location.href, "", "a protocol-relative URL is not followed");
  assert.equal(focused, 2);
});

test("foreground room suppression: visible tab and cross-tab localStorage claim", async () => {
  const { document, window: win } = page(
    `<!doctype html><html><body><div data-glpi-realtime-room="Ticket:4"></div></body></html>`,
  );
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  Object.defineProperty(win, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  document.hasFocus = () => true;

  // Same visible tab: Ticket:4 is suppressed, Ticket:5 stays alertable.
  const fresh = [
    { ...item, id: 1, key: "Ticket:4" },
    { ...item, id: 2, key: "Ticket:5" },
  ];
  assert.deepEqual(filterAlertable(document, fresh).map((i) => i.key), ["Ticket:5"]);

  // trackActiveRoom publishes Ticket:4 while focused and visible.
  const stop = trackActiveRoom(document);
  assert.ok(store.has(ACTIVE_ROOM_KEY), "active room published to localStorage");

  // A hidden background tab (e.g. ticket list) reads the same localStorage and suppresses Ticket:4.
  const shown: string[] = [];
  class N {
    static permission = "granted";
    onclick: (() => void) | null = null;
    constructor(title: string) {
      shown.push(title);
    }
    close() {}
  }
  store.set("glpi-rt-desktop", "1");
  const bgWin = { Notification: N, localStorage: storage, focus() {}, location: {} };
  const bgDoc = { visibilityState: "hidden", defaultView: bgWin } as unknown as Document;
  const bothList = {
    ...list,
    objects: {
      ...list.objects,
      "Ticket:5": { type: "Ticket", id: 5, title: "VPN down", url: "/front/ticket.form.php?id=5", status: 2 },
    },
  } as InboxList;
  notifyDesktop(bgDoc, bothList, fresh, LABELS.en);
  assert.deepEqual(shown, ["#5 VPN down"], "Ticket:4 suppressed because another tab is viewing it");

  // Expired TTL no longer suppresses.
  assert.equal(activeForegroundRooms(bgDoc, Date.now() + ACTIVE_ROOM_TTL_MS + 1).has("Ticket:4"), false);

  // Blur clears this tab's claim once focus actually leaves the document (switching apps).
  document.hasFocus = () => false;
  win.dispatchEvent(new win.Event("blur"));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.has(ACTIVE_ROOM_KEY), false, "blur clears active room claim");
  notifyDesktop(bgDoc, bothList, [{ ...item, id: 3, key: "Ticket:4" }], LABELS.en);
  assert.deepEqual(shown, ["#5 VPN down", "#4 Imprimante en panne"]);

  stop();
});

test("notifyDesktop respects alert_level preference", () => {
  const shown: string[] = [];
  class N {
    static permission = "granted";
    onclick: (() => void) | null = null;
    constructor(title: string) {
      shown.push(title);
    }
    close() {}
  }
  const win = { Notification: N, localStorage: { getItem: (k: string) => (k === "glpi-rt-desktop" ? "1" : null) }, focus() {}, location: {} };
  const doc = { visibilityState: "hidden", defaultView: win } as unknown as Document;
  const urgentList = {
    ...list,
    preferences: { ...list.preferences, alert_level: "urgent" },
  } as unknown as InboxList;

  notifyDesktop(doc, urgentList, [{ ...item, queue: "team", event: "commented" }], LABELS.en);
  assert.deepEqual(shown, [], "normal team followup suppressed when alert_level=urgent");
  notifyDesktop(doc, urgentList, [{ ...item, queue: "team", event: "mentioned" }], LABELS.en);
  assert.deepEqual(shown, ["#4 Imprimante en panne"], "mention still alerts under alert_level=urgent");
});

test("desktop: active room storage is user-scoped, backslash URLs blocked, and TinyMCE iframe blur preserves active room", async () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };

  // User A has Ticket:4 open; User B must NOT read User A's active-room claim.
  const tabA = page(`<!doctype html><html><head><meta name="glpi-realtime-user" content="u2:central:p4"></head><body><div data-glpi-realtime-room="Ticket:4"></div></body></html>`);
  Object.defineProperty(tabA.window, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(tabA.document, "visibilityState", { configurable: true, value: "visible" });
  tabA.document.hasFocus = () => true;
  const stopA = trackActiveRoom(tabA.document);

  const tabB = page(`<!doctype html><html><head><meta name="glpi-realtime-user" content="u9:central:p4"></head><body></body></html>`);
  Object.defineProperty(tabB.window, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(tabB.document, "visibilityState", { configurable: true, value: "hidden" });
  assert.equal(activeForegroundRooms(tabB.document).has("Ticket:4"), false, "User B must not see User A's active room");

  // TinyMCE iframe blur: window blurs while document.hasFocus() remains true -> localStorage claim stays set.
  assert.equal(store.has("glpi-rt-active-room:u2:central:p4"), true, "scoped key written for User A");
  tabA.window.dispatchEvent(new tabA.window.Event("blur"));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(store.has("glpi-rt-active-room:u2:central:p4"), true, "TinyMCE iframe blur keeps localStorage active room when doc.hasFocus() is true");
  stopA();

  // Backslash URL `/\evil.example` must be blocked in notifyDesktop.
  const notes: { onclick: () => void }[] = [];
  class N {
    static permission = "granted";
    onclick: () => void = () => {};
    constructor() {
      notes.push(this);
    }
    close() {}
  }
  const win = { Notification: N, localStorage: { getItem: (k: string) => (k === "glpi-rt-desktop" ? "1" : null) }, focus() {}, location: { href: "" } };
  const doc = { visibilityState: "hidden", defaultView: win } as unknown as Document;
  const badUrlList = {
    ...list,
    objects: { "Ticket:4": { ...list.objects["Ticket:4"], url: "/\\evil.example/x" } },
  } as InboxList;
  notifyDesktop(doc, badUrlList, [{ ...item }], LABELS.en);
  notes[0]!.onclick();
  assert.equal(win.location.href, "", "backslash open-redirect URL must be blocked");
});
