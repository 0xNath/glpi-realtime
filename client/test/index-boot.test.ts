import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import { page } from "./dom.ts";

// The entry point (index.ts) wires everything when the bundle loads in a GLPI page: the
// client, the presence bars, the bell or the toasts, the lists, the fields editor, the
// timeline. Each test loads it into its own page (a fresh module instance), with doubles of
// the WebSocket and of GLPI's endpoints. Timers are mocked: the keepalives re-arm forever.

class FakeWs {
  static all: FakeWs[] = [];
  sent: any[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeWs.all.push(this);
  }
  send(s: string) {
    this.sent.push(JSON.parse(s));
  }
  close() {}
  says(m: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ v: 1, ...m }) });
  }
}

const THROW = Symbol("throw");
const hello = { t: "hello", conn: "c1", user: { id: 1, name: "Me" }, ping_interval: 30 };
const inboxList = { enabled: true, items: [], objects: {}, users: {}, counts: { all: 0 }, preferences: { update_message_style: "priority", resolved_closed_style: "separate", show_resolved: true, show_closed: true }, can_see_others: false };

let entry: { start: () => Promise<void>; autostart: () => void } | null = null;
/** Loads index.ts into `html`, GLPI's endpoints answering with `endpoints` (path → body). */
async function boot(
  t: TestContext,
  html: string,
  endpoints: Record<string, unknown> = {},
  lang = "en",
  opts: { search?: string; frameElement?: Element | null; parent?: unknown } = {},
) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { window, document } = page(html.replace("<html>", `<html lang="${lang}">`));
  // linkedom's windows share Node's global object: the previous page's client (or mock
  // frameElement/parent) would look like this one's (index.ts starts once per page).
  delete (window as any).glpiRealtime;
  delete (window as any).frameElement;
  delete (globalThis as any).frameElement;
  delete (window as any).parent;
  delete (globalThis as any).parent;
  if (opts.frameElement !== undefined) {
    Object.defineProperty(window, "frameElement", { value: opts.frameElement, configurable: true });
  }
  if (opts.parent !== undefined) {
    Object.defineProperty(window, "parent", { value: opts.parent, configurable: true });
  }
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  FakeWs.all = [];
  const fetched: { url: string; method: string; body: string | undefined }[] = [];
  const store = new Map<string, string>();
  Object.assign(window, { WebSocket: FakeWs, CFG_GLPI: { root_doc: "/glpi" } });
  Object.assign(globalThis, {
    location: { protocol: "https:", host: "glpi.test", href: "", pathname: "/glpi/front/ticket.form.php", search: opts.search ?? "" },
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
    MutationObserver: window.MutationObserver,
    fetch: async (url: string, init: RequestInit = {}) => {
      fetched.push({ url, method: String(init.method ?? "GET"), body: init.body as string | undefined });
      const path = Object.keys(endpoints).find((p) => url.includes(p));
      const raw = path ? endpoints[path] : {};
      const body = typeof raw === "function" ? (raw as (u: string) => unknown)(url) : raw;
      if (body === THROW) throw new Error("network");
      if (body && typeof body === "object" && "__status" in body) {
        const s = (body as { __status: number; body?: unknown }).__status;
        return { ok: s >= 200 && s < 300, status: s, json: async () => (body as { body?: unknown }).body ?? {} };
      }
      return { ok: path !== undefined, status: path ? 200 : 404, json: async () => body };
    },
  });
  t.after(() => {
    for (const k of ["location", "localStorage", "MutationObserver", "fetch", "frameElement", "parent"]) {
      delete (window as any)[k];
      delete (globalThis as any)[k];
    }
  });
  if (!entry) {
    // The first page loads the bundle while GLPI's page is still loading: it starts on
    // DOMContentLoaded.
    Object.defineProperty(document, "readyState", { value: "loading", configurable: true });
    entry = await import("../src/index.ts");
    assert.equal(FakeWs.all.length, 0, "not before the page is loaded");
    document.dispatchEvent(new (window as any).Event("DOMContentLoaded"));
  } else {
    await entry.start();
  }
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  await flush();
  return { window, document, fetched, ws: () => FakeWs.all[FakeWs.all.length - 1], flush, store };
}

const TICKET = `<!doctype html><html><head></head><body>
  <div class="page"><header><div><div class="ms-lg-auto"><form role="search"></form></div></div></header></div>
  <div id="navigationheader"></div>
  <div id="itil-object-container" data-glpi-realtime-room="Ticket:5">
    <form id="itil-form"><input name="name" value="Printer"><button name="update" type="submit">Save</button></form>
    <a data-bs-target="#tab-main" data-glpi-ajax-content="/glpi/ajax/common.tabs.php?id=5">Ticket</a>
    <div class="tab-pane" id="tab-main"><div class="itil-timeline"><div class="timeline-item ITILContent" data-itemtype="Ticket" data-items-id="5"></div></div></div>
  </div></body></html>`;

test("a technician's ticket: connects, subscribes, shows the status, the bell, the editor; follows the DOM", async (t) => {
  const { window, document, ws, flush, fetched } = await boot(t, TICKET, { "inbox.php": inboxList, "grant.php": {}, "session.php": { ok: true } });
  const client = (window as any).glpiRealtime;
  assert.equal(ws().url, "wss://glpi.test/ws");
  assert.equal(document.querySelector("style"), null, "no inline style injected (strict CSP)");
  assert.equal(document.querySelector(".glpi-rt-bell") !== null, true, "the bell, for a technician");
  assert.equal(fetched.some((f) => f.url === "/glpi/plugins/realtime/ajax/inbox.php?read=0&full=0"), true);

  ws().says(hello);
  assert.deepEqual(ws().sent.map((m) => [m.t, m.room]), [["sub", "Ticket:5"]]);
  ws().says({ t: "subscribed", room: "Ticket:5" });
  assert.equal(document.querySelector(".glpi-rt-presence .glpi-rt-status")?.className, "glpi-rt-status is-live");
  ws().says({ t: "presence", room: "Ticket:5", users: [{ id: 1, name: "Me", since: 0, active: true }, { id: 2, name: "Bob", since: 1, active: true }] });
  assert.equal(document.querySelectorAll(".glpi-rt-presence .glpi-rt-avatar[data-uid]").length, 1);

  // The fields editor: an edit asks for the lock (before anyone changed the item).
  ws().sent.length = 0;
  document.querySelector("#itil-form input")!.dispatchEvent(new (window as any).Event("focusin", { bubbles: true }));
  assert.deepEqual(ws().sent.map((m) => m.t), ["lock"]);

  // Someone else changed the fields: the banner (timeline events are shown live instead).
  ws().says({ t: "event", room: "Ticket:5", kind: "followup.add", by: { id: 2, name: "Bob" } });
  assert.equal(document.querySelector(".glpi-rt-updates") === null || (document.querySelector(".glpi-rt-updates") as HTMLElement).hidden, true);
  ws().says({ t: "event", room: "Ticket:5", kind: "item.update", fields: ["status"], by: { id: 2, name: "Bob" } });
  assert.match(document.querySelector(".glpi-rt-updates")?.textContent ?? "", /Bob changed the status/);

  // GLPI loads another item's form later: followed too.
  const more = document.createElement("div");
  more.setAttribute("data-glpi-realtime-room", "Ticket:6");
  document.body.append(more);
  await new Promise((r) => setImmediate(r));
  await flush();
  assert.equal(ws().sent.some((m) => m.t === "sub" && m.room === "Ticket:6"), true);

  // Rights changed: GLPI recomputes the grant (after jitter). A notification: the bell reloads.
  ws().says({ t: "regrant", room: "Ticket:5" });
  t.mock.timers.tick(3_000);
  await flush();
  assert.equal(fetched.some((f) => f.url === "/glpi/plugins/realtime/ajax/grant.php?itemtype=Ticket&id=5"), true);
  const before = fetched.length;
  ws().says({ t: "notification", nid: "n1", kind: "commented", room: "Ticket:5", by: { id: 2, name: "Bob" }, alert: true });
  t.mock.timers.tick(300);
  await flush();
  assert.equal(fetched.length > before, true, "the bell reloaded");

  // Access lost: said, and the status says not live.
  ws().says({ t: "unsubscribed", room: "Ticket:5", reason: "forbidden" });
  assert.equal(document.querySelector(".glpi-rt-updates")?.classList.contains("is-lost"), true);
  assert.equal(document.querySelector("#glpi-rt-presence-Ticket-5 .glpi-rt-status")?.className, "glpi-rt-status is-unavailable");

  // Valkey lost the session (4001): GLPI is asked for a new one (after jitter).
  ws().onclose?.({ code: 4001 });
  t.mock.timers.tick(3_000);
  await flush();
  assert.equal(fetched.some((f) => f.url === "/glpi/plugins/realtime/ajax/session.php"), true);
  assert.equal(client.state === "waiting" || client.state === "connecting", true);

  // Our own change from this tab (focused): no banner.
  ws().says(hello);
  const updates = document.querySelectorAll(".glpi-rt-updates").length;
  ws().says({ t: "event", room: "Ticket:6", kind: "item.update", by: { id: 1, name: "Me" } });
  assert.equal(document.querySelectorAll(".glpi-rt-updates").length, updates);
});

test("GLPI's markup changed: the live timeline stays off (the banner instead), the plugin is told once", async (t) => {
  // A timeline GLPI no longer puts in a tab the client can reload (a future GLPI).
  const html = TICKET.replace(/<a data-bs-target[^>]*>Ticket<\/a>/, "");
  const { document, ws, flush, fetched } = await boot(t, html, { "inbox.php": inboxList, "anchors.php": {} });
  ws().says(hello);
  ws().says({ t: "subscribed", room: "Ticket:5" });
  ws().says({ t: "event", room: "Ticket:5", kind: "followup.add", by: { id: 2, name: "Bob" } });
  assert.match(document.querySelector(".glpi-rt-updates")?.textContent ?? "", /Bob/, "the refresh banner tells about the followup");
  await flush();
  const reports = fetched.filter((f) => f.url === "/glpi/plugins/realtime/ajax/anchors.php");
  assert.equal(reports.length, 1, "told once, whatever the DOM does next");
  assert.deepEqual(JSON.parse(reports[0]!.body!), { feature: "timeline", missing: [".tab-pane + a[data-glpi-ajax-content]"], page: "/glpi/front/ticket.form.php" });
  // GLPI keeps changing the page: no other report for the same feature.
  document.body.append(document.createElement("div"));
  await new Promise((r) => setImmediate(r));
  await flush();
  assert.equal(fetched.filter((f) => f.url === "/glpi/plugins/realtime/ajax/anchors.php").length, 1);
});

test("resync: the items shown may be out of date, the bell reloads", async (t) => {
  const { document, ws, flush, fetched } = await boot(t, TICKET, { "inbox.php": inboxList });
  ws().says(hello);
  ws().says({ t: "subscribed", room: "Ticket:5" });
  await flush();
  const before = fetched.filter((f) => f.url.includes("inbox.php")).length;
  ws().says({ t: "resync" });
  t.mock.timers.tick(5_500);
  await flush();
  const bar = document.querySelector<HTMLElement>(".glpi-rt-updates");
  assert.equal(bar?.hidden, false);
  assert.equal(bar?.querySelector(".glpi-rt-updates-text")?.textContent, "Live updates were interrupted: this ticket may have changed.");
  assert.equal(fetched.filter((f) => f.url.includes("inbox.php")).length > before, true, "the bell reloaded");
});

test("the tab's own connection dropped: after reconnection, the item may be out of date, the bell reloads", async (t) => {
  const { window, document, ws, flush, fetched } = await boot(t, TICKET, { "inbox.php": inboxList });
  ws().says(hello);
  ws().says({ t: "subscribed", room: "Ticket:5", id: 1 });
  await flush();
  const bar = () => document.querySelector<HTMLElement>(".glpi-rt-updates");
  assert.equal(bar() === null || bar()!.hidden, true, "nothing on the first connection");

  // A network blip: another user changes the ticket while this tab is disconnected.
  const before = fetched.filter((f) => f.url.includes("inbox.php")).length;
  ws().onclose?.({ code: 1006 });
  t.mock.timers.tick(1000);
  await flush();
  assert.equal((window as any).glpiRealtime.state, "connecting");
  ws().says(hello);
  const sub = ws().sent.find((m) => m.t === "sub");
  ws().says({ t: "subscribed", room: "Ticket:5", id: sub.id });
  t.mock.timers.tick(5_500);
  await flush();
  assert.equal(bar()?.hidden, false);
  assert.equal(bar()?.querySelector(".glpi-rt-updates-text")?.textContent, "Live updates were interrupted: this ticket may have changed.");
  assert.equal(fetched.filter((f) => f.url.includes("inbox.php")).length > before, true, "the bell reloaded");
});

test("self-service (the bell not offered): a toast per alert, none for syncs", async (t) => {
  const { document, ws } = await boot(t, TICKET, { "inbox.php": { enabled: false } });
  assert.equal(document.querySelector(".glpi-rt-bell") === null, true);
  ws().says(hello);
  ws().says({ t: "notification", nid: "a", kind: "commented", room: "Ticket:5", by: { id: 2, name: "Bob" }, alert: true });
  ws().says({ t: "notification", nid: "b", kind: "inbox", room: "", by: { id: 1, name: "Me" }, alert: true });
  ws().says({ t: "notification", nid: "c", kind: "commented", room: "Ticket:5", by: { id: 2, name: "Bob" }, alert: false });
  assert.equal(document.querySelectorAll(".glpi-rt-toast").length, 1);
});

test("a list page: its rows' grants asked from GLPI, then followed", async (t) => {
  const LIST = `<!doctype html><html><head></head><body><table class="search-results"><tbody>
    <tr><td><input type="checkbox" class="massive_action_checkbox" name="item[Ticket][3]"></td><td data-searchopt-content-id="1">T3</td></tr>
  </tbody></table></body></html>`;
  const { ws, fetched, flush } = await boot(t, LIST, { "inbox.php": inboxList, "grants.php": { rooms: ["Ticket:3"] } });
  ws().says(hello);
  t.mock.timers.tick(300);
  await flush();
  const asked = fetched.find((f) => f.url.endsWith("/grants.php"));
  assert.deepEqual(JSON.parse(asked!.body!), { items: ["Ticket:3"] });
  assert.equal(ws().sent.some((m) => m.t === "watch" && m.rooms.includes("Ticket:3")), true);
});

test("the notifications page: the full table, not the bell", async (t) => {
  const PAGE = `<!doctype html><html><head></head><body><div id="glpi-rt-inbox-page"></div></body></html>`;
  const { document, flush } = await boot(t, PAGE, { "inbox.php": inboxList });
  await flush();
  assert.equal(document.querySelector(".glpi-rt-page") !== null, true);
  assert.equal(document.querySelector(".glpi-rt-bell") === null, true);
});

test("another language: its catalog asked first; none, or broken: English", async (t) => {
  const { fetched } = await boot(t, `<!doctype html><html><head></head><body></body></html>`, { "i18n.php": { list: { refresh: "Aktualisieren" } }, "inbox.php": inboxList }, "de");
  assert.equal(fetched[0].url, "/glpi/plugins/realtime/ajax/i18n.php", "before anything is drawn");
});

test("the catalog cannot be had: English, and the rest starts", async (t) => {
  const { window } = await boot(t, `<!doctype html><html><head></head><body></body></html>`, { "i18n.php": THROW, "inbox.php": inboxList }, "it");
  assert.equal((window as any).glpiRealtime !== undefined, true);
});

test("while the WebSocket is down, the bell is reloaded every minute", async (t) => {
  const { fetched, flush } = await boot(t, TICKET, { "inbox.php": inboxList });
  const before = fetched.filter((f) => f.url.includes("inbox.php")).length;
  t.mock.timers.tick(60_000);
  t.mock.timers.tick(300);
  await flush();
  assert.equal(fetched.filter((f) => f.url.includes("inbox.php")).length > before, true);
});

test("already started, or no WebSocket in this browser: nothing", async (t) => {
  const { window } = await boot(t, `<!doctype html><html><head></head><body></body></html>`, { "inbox.php": inboxList });
  const first = (window as any).glpiRealtime;
  assert.equal(first !== undefined, true);
  const count = FakeWs.all.length;
  await entry!.start();
  assert.equal(FakeWs.all.length, count, "a second copy of the bundle does not start another client");
  delete (window as any).glpiRealtime;
  delete (window as any).WebSocket;
  await entry!.start();
  assert.equal(FakeWs.all.length, count, "no WebSocket in this browser: nothing");
});

test("the bundle loaded after the page: it starts at once", async (t) => {
  const { window } = await boot(t, `<!doctype html><html><head></head><body></body></html>`, { "inbox.php": inboxList });
  delete (window as any).glpiRealtime;
  const count = FakeWs.all.length;
  Object.defineProperty(document, "readyState", { value: "complete", configurable: true });
  entry!.autostart();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(FakeWs.all.length, count + 1);
});

test("the WebSocket path is the plugin setting ws_path, from the page's meta tag", async (t) => {
  const head = (meta: string) => `<!doctype html><html><head>${meta}</head><body></body></html>`;
  const { ws } = await boot(t, head(`<meta name="glpi-realtime-ws-path" content="/realtime/socket">`), { "inbox.php": inboxList });
  assert.equal(ws().url, "wss://glpi.test/realtime/socket", "the setting, as the session cookie's Path");
  // Anything that is not a path keeps the default (the setting's own check refuses it).
  const { wsPath } = entry as unknown as { wsPath: (d: Document) => string };
  assert.equal(wsPath(page(head("")).document), "/ws", "no meta tag (an older plugin): the default");
  for (const bad of ["", "ws", "/ws?x=1", "/w s", "https://elsewhere/ws", "//evil.test/ws"]) {
    assert.equal(wsPath(page(head(`<meta name="glpi-realtime-ws-path" content="${bad}">`)).document), "/ws", `"${bad}": the default`);
  }
});

test("enabledFeatures(): missing meta tag defaults to all enabled; empty disables all; unknown names ignored", async (t) => {
  const head = (meta: string) => `<!doctype html><html><head>${meta}</head><body></body></html>`;
  await boot(t, head(""), { "inbox.php": inboxList });
  const { enabledFeatures } = entry as unknown as { enabledFeatures: (d: Document) => Set<string> };
  assert.deepEqual([...enabledFeatures(page(head("")).document)], ["presence", "locks", "timeline", "drafts", "bell"], "absent meta tag: all enabled");
  assert.deepEqual([...enabledFeatures(page(head(`<meta name="glpi-realtime-features" content="">`)).document)], [], "empty content: all disabled");
  assert.deepEqual(
    [...enabledFeatures(page(head(`<meta name="glpi-realtime-features" content=" presence , bell , unknown ">`)).document)],
    ["presence", "bell"],
    "only valid enabled modules kept",
  );
});

test("feature toggles: disabled modules do not boot or attach", async (t) => {
  const withFeatures = (html: string, content: string) =>
    html.replace("<head></head>", `<head><meta name="glpi-realtime-features" content="${content}"></head>`);

  await t.test("bell disabled: no bell rendered, no inbox.php fetch", async (st) => {
    const { document, fetched } = await boot(st, withFeatures(TICKET, "presence,locks,timeline,drafts"), { "inbox.php": inboxList });
    assert.equal(document.querySelector(".glpi-rt-bell"), null, "bell not docked when disabled");
    assert.equal(fetched.some((f) => f.url.includes("inbox.php")), false, "inbox.php not fetched when bell disabled");
  });

  await t.test("presence disabled: no presence bar on item", async (st) => {
    const { document, ws } = await boot(st, withFeatures(TICKET, "locks,timeline,drafts,bell"), { "inbox.php": inboxList });
    ws().says(hello);
    ws().says({ t: "subscribed", room: "Ticket:5" });
    ws().says({ t: "presence", room: "Ticket:5", users: [{ id: 1, name: "Me", since: 0, active: true }, { id: 2, name: "Bob", since: 1, active: true }] });
    assert.equal(document.querySelector(".glpi-rt-presence"), null, "presence bar not rendered when disabled");
  });

  await t.test("presence disabled: no list presence grants or watch on list page", async (st) => {
    const LIST = `<!doctype html><html><head></head><body><table class="search-results"><tbody>
      <tr><td><input type="checkbox" class="massive_action_checkbox" name="item[Ticket][3]"></td><td data-searchopt-content-id="1">T3</td></tr>
    </tbody></table></body></html>`;
    const { ws, fetched, flush } = await boot(st, withFeatures(LIST, "locks,timeline,drafts,bell"), { "inbox.php": inboxList, "grants.php": { rooms: ["Ticket:3"] } });
    ws().says(hello);
    st.mock.timers.tick(300);
    await flush();
    assert.equal(fetched.some((f) => f.url.includes("grants.php")), false, "grants.php not called when presence disabled");
    assert.equal(ws().sent.some((m) => m.t === "watch"), false, "no watch sent when presence disabled");
  });

  await t.test("locks disabled: focusing a form field does not request a lock", async (st) => {
    const { window, document, ws } = await boot(st, withFeatures(TICKET, "presence,timeline,drafts,bell"), { "inbox.php": inboxList });
    ws().says(hello);
    ws().says({ t: "subscribed", room: "Ticket:5" });
    ws().sent.length = 0;
    document.querySelector("#itil-form input")!.dispatchEvent(new (window as any).Event("focusin", { bubbles: true }));
    assert.equal(ws().sent.some((m) => m.t === "lock"), false, "no field lock requested when locks disabled");
  });

  await t.test("timeline disabled: followup.add falls back to updates banner", async (st) => {
    const { document, ws } = await boot(st, withFeatures(TICKET, "presence,locks,bell"), { "inbox.php": inboxList });
    ws().says(hello);
    ws().says({ t: "subscribed", room: "Ticket:5" });
    ws().says({ t: "event", room: "Ticket:5", kind: "followup.add", by: { id: 2, name: "Bob" } });
    assert.match(document.querySelector(".glpi-rt-updates")?.textContent ?? "", /Bob/, "updates banner shown when live timeline disabled");
  });

  await t.test("drafts disabled (with timeline enabled): composing placeholder renders without Join button", async (st) => {
    const { document, ws } = await boot(st, withFeatures(TICKET, "presence,locks,timeline,bell"), { "inbox.php": inboxList });
    ws().says(hello);
    ws().says({ t: "subscribed", room: "Ticket:5" });
    ws().says({
      t: "presence",
      room: "Ticket:5",
      users: [
        { id: 1, name: "Me", since: 0, active: true },
        { id: 2, name: "Bob", since: 1, active: true, composing: "followup" },
      ],
    });
    ws().says({ t: "draft", room: "Ticket:5", kind: "followup", writer: { id: 2, name: "Bob", conn: "c2" }, private: false, away: false });
    assert.equal(document.querySelector(".glpi-rt-composing") !== null, true, "timeline composing placeholder still renders");
    assert.equal(document.querySelector(".glpi-rt-draft-btn"), null, "no shared draft Join button when drafts disabled");
  });
});

test("diagnostics: window.__glpiRealtimeDiagnostics exposes frozen, zero-secret snapshot with features and live RTT", async (t) => {
  const html = TICKET.replace("<head></head>", `<head><meta name="glpi-realtime-features" content="presence,bell"></head>`);
  const { window, ws } = await boot(t, html, { "inbox.php": inboxList });
  const diag = window.__glpiRealtimeDiagnostics;
  assert.equal(diag !== undefined, true, "diagnostics handle exposed on window");
  assert.equal(Object.isFrozen(diag), true);

  const before = diag!.snapshot();
  assert.equal(Object.isFrozen(before), true);
  assert.equal(before.state, "connecting");
  assert.equal(before.connectAttempts, 1);
  assert.deepEqual(before.features, ["bell", "presence"]);

  ws().says(hello);
  ws().says({ t: "subscribed", room: "Ticket:5" });
  const after = diag!.snapshot();
  assert.equal(after.state, "open");
  assert.deepEqual(after.activeRooms, ["Ticket:5"]);
  assert.equal(after.messagesIn, 2);
  assert.equal(after.messagesOut >= 1, true);
});

test("notifications page fetches inbox.php once on boot, initial hello skips redundant fetch, and own .glpi-rt-* mutations skip MutationObserver", async (t) => {
  await t.test("notifications page fetches once and initial hello skips redundant fetch", async (st) => {
    const PAGE = `<!doctype html><html><head></head><body><div id="glpi-rt-inbox-page"></div></body></html>`;
    const { ws, fetched, flush } = await boot(st, PAGE, { "inbox.php": inboxList });
    await flush();
    const initialFetches = fetched.filter((f) => f.url.includes("inbox.php"));
    assert.equal(initialFetches.length, 1, "notifications page fetches inbox.php once with read=1&full=1");
    assert.equal(initialFetches[0]!.url, "/glpi/plugins/realtime/ajax/inbox.php?read=1&full=1");

    // Initial hello right after boot must NOT fire a duplicate inbox.php fetch.
    ws().says(hello);
    st.mock.timers.tick(6_000);
    await flush();
    assert.equal(
      fetched.filter((f) => f.url.includes("inbox.php")).length,
      1,
      "initial hello does not trigger duplicate inbox.php fetch",
    );
  });

  await t.test("own .glpi-rt-* mutations do not trigger MutationObserver rescans", async (st) => {
    const { document, flush } = await boot(st, TICKET, { "inbox.php": inboxList });
    // Drain any linkedom MutationObserver callbacks queued during initial boot().
    await new Promise((r) => setImmediate(r));
    await flush();
    let qsaCalls = 0;
    const origQsa = document.querySelectorAll.bind(document);
    document.querySelectorAll = ((sel: string) => {
      qsaCalls++;
      return origQsa(sel);
    }) as typeof document.querySelectorAll;
    const ownWidget = document.createElement("div");
    ownWidget.className = "glpi-rt-toast";
    document.body.append(ownWidget);
    ownWidget.append(document.createElement("span"));
    await new Promise((r) => setImmediate(r));
    await flush();
    assert.equal(qsaCalls, 0, "mutations solely inside/of .glpi-rt-* elements trigger zero rescans");
  });

  await t.test("pre-disconnect refreshSession lease never masks a profile-switch CLOSE_REVOKED", async (st) => {
    const SCOPED = TICKET.replace(
      "<head></head>",
      `<head><meta name="glpi-realtime-user" content="u1:central:p4"></head>`,
    );
    const { window, ws, fetched, flush, store } = await boot(st, SCOPED, {
      "inbox.php": inboxList,
      "session.php": { ok: true, uid: 1, scope: "u1:helpdesk:p1" },
    });
    // Simulate another tab having refreshed 1 s BEFORE this tab was revoked by a profile switch.
    store.set("glpi-rt-session-refreshed:u1:central:p4", String(Date.now() - 1_000));
    ws().says(hello);
    ws().onclose?.({ code: 4001 });
    st.mock.timers.tick(3_000);
    await flush();
    assert.equal(
      fetched.some((f) => f.url.includes("session.php")),
      true,
      "pre-disconnect lease ignored; session.php is queried",
    );
    assert.equal((window as any).glpiRealtime.state, "revoked", "switched profile revokes stale tab");
  });

  await t.test("MutationObserver handles GLPI <form> whose .id is shadowed by <input name='id'>", async (st) => {
    const ASSET = `<!doctype html><html><head></head><body>
      <div id="navigationheader"></div>
      <div id="tab-pane"></div>
    </body></html>`;
    const { window, document, ws, flush } = await boot(st, ASSET, { "inbox.php": inboxList });
    ws().says(hello);
    // Simulate GLPI loading an asset/project form via AJAX tab: <form id="main-form"> with
    // <input name="id" value="2">, which in real browsers shadows `form.id` with the input element.
    const pane = document.getElementById("tab-pane")!;
    const form = document.createElement("form");
    form.setAttribute("id", "main-form");
    const idInput = document.createElement("input");
    idInput.setAttribute("name", "id");
    idInput.setAttribute("value", "2");
    const dateMod = document.createElement("input");
    dateMod.setAttribute("name", "_glpi_rt_date_mod");
    dateMod.setAttribute("value", "2026-01-01 00:00:00");
    const nameInput = document.createElement("input");
    nameInput.setAttribute("name", "name");
    const save = document.createElement("button");
    save.setAttribute("name", "update");
    const marker = document.createElement("span");
    marker.setAttribute("data-glpi-realtime-room", "Computer:2");
    form.append(idInput, dateMod, nameInput, save, marker);
    Object.defineProperty(form, "id", { value: idInput, configurable: true });
    pane.append(form);
    // Mimic Select2/widget initialization mutating inside <form> in the same batch.
    form.append(document.createElement("span"));

    await new Promise((r) => setImmediate(r));
    await flush();

    assert.notEqual(document.querySelector(".glpi-rt-editor"), null, "FieldsEditor bar attached before asset form");
    assert.equal(ws().sent.some((m) => m.t === "sub" && m.room === "Computer:2"), true, "subscribed to Computer:2");
    ws().says({ t: "subscribed", room: "Computer:2" });
    ws().sent.length = 0;
    nameInput.dispatchEvent(new (window as any).Event("focusin", { bubbles: true }));
    assert.deepEqual(ws().sent.map((m) => m.t), ["lock"], "focusing asset form requests fields lock");
  });

  await t.test("index refreshSession retries on transient HTTP 503/429 after CLOSE_REVOKED and reconnects", async (st) => {
    let sessionCalls = 0;
    const { window, ws, flush } = await boot(st, TICKET, {
      "inbox.php": inboxList,
      "session.php": () => {
        sessionCalls++;
        if (sessionCalls === 1) return { __status: 503 };
        if (sessionCalls === 2) return { __status: 429 };
        return { ok: true, uid: 1, scope: "u1:central:p4" };
      },
    });
    ws().says(hello);
    ws().onclose?.({ code: 4001 });
    // Advance past initial refresh jitter: first call hits 503 (transient).
    st.mock.timers.tick(3_500);
    await flush();
    assert.equal(sessionCalls, 1, "first session.php attempt made");
    assert.equal((window as any).glpiRealtime.state, "waiting", "HTTP 503 keeps client retrying rather than revoking");
    // Advance past retry backoff: second call hits 429 (still transient).
    st.mock.timers.tick(3_000);
    await flush();
    assert.equal(sessionCalls, 2, "session.php retried after 503");
    assert.equal((window as any).glpiRealtime.state, "waiting", "HTTP 429 keeps client retrying rather than revoking");
    // Advance past second retry backoff: third call returns 200 ok:true and opens a new WebSocket.
    st.mock.timers.tick(5_000);
    await flush();
    assert.equal(sessionCalls, 3, "session.php retried after 429");
    st.mock.timers.tick(2_000);
    await flush();
    assert.equal(FakeWs.all.length, 2, "WebSocket reconnected after transient 503/429 recovery");
  });

  await t.test("index refreshSession revokes on opaqueredirect (status 0) after CLOSE_REVOKED", async (st) => {
    const loggedOut = await boot(st, TICKET, {
      "inbox.php": inboxList,
      "session.php": () => ({ __status: 0 }),
    });
    loggedOut.ws().says(hello);
    loggedOut.ws().onclose?.({ code: 4001 });
    st.mock.timers.tick(3_500);
    await loggedOut.flush();
    assert.equal((loggedOut.window as any).glpiRealtime.state, "revoked", "opaqueredirect status 0 definitively revokes");
  });
});

test("GLPI modals and embedded frames do not boot the client or render a floating bell", async (t) => {
  await t.test("body.in_modal (e.g. category add-on-the-fly or display preferences modal): no bell, no client", async (st) => {
    const MODAL = `<!doctype html><html><head></head><body class="in_modal"><div id="page"><form><input name="name"></form></div></body></html>`;
    const { window, document, fetched } = await boot(st, MODAL, { "inbox.php": inboxList });
    assert.equal(document.querySelector(".glpi-rt-bell") === null, true, "no floating bell inside modal");
    assert.equal((window as any).glpiRealtime === undefined, true, "realtime client does not boot inside modal");
    assert.equal(FakeWs.all.length, 0, "no WebSocket opened inside modal");
    assert.equal(fetched.some((f) => f.url.includes("inbox.php")), false, "no inbox.php fetch inside modal");
  });

  await t.test("body.iframed (embedded dashboard): no bell, no client", async (st) => {
    const IFRAMED = `<!doctype html><html><head></head><body class="iframed"><div id="page"></div></body></html>`;
    const { window, document, fetched } = await boot(st, IFRAMED, { "inbox.php": inboxList });
    assert.equal(document.querySelector(".glpi-rt-bell") === null, true, "no floating bell inside iframed view");
    assert.equal((window as any).glpiRealtime === undefined, true, "realtime client does not boot inside iframed view");
    assert.equal(fetched.length, 0, "no plugin AJAX requests inside iframed view");
  });

  await t.test("Html::popHeader without in_modal class (body > div#page without div.page): no bell, no client", async (st) => {
    const POPUP = `<!doctype html><html><head></head><body><div id="page"><form><input name="name"></form></div></body></html>`;
    const { window, document, fetched } = await boot(st, POPUP, { "inbox.php": inboxList });
    assert.equal(document.querySelector(".glpi-rt-bell") === null, true, "no floating bell in popHeader popup");
    assert.equal((window as any).glpiRealtime === undefined, true, "realtime client does not boot in popHeader popup");
    assert.equal(fetched.length, 0, "no plugin AJAX requests in popHeader popup");
  });

  await t.test("?_in_modal=1 query parameter suppresses boot even without body.in_modal", async (st) => {
    const { window, document, fetched } = await boot(st, TICKET, { "inbox.php": inboxList }, "en", { search: "?_in_modal=1" });
    assert.equal(document.querySelector(".glpi-rt-bell") === null, true, "no bell with ?_in_modal=1");
    assert.equal((window as any).glpiRealtime === undefined, true, "no client with ?_in_modal=1");
    assert.equal(FakeWs.all.length, 0, "no WebSocket with ?_in_modal=1");
    assert.equal(fetched.length, 0, "no fetch with ?_in_modal=1");
  });

  await t.test("same-origin iframe inside .modal (e.g. Infocom without _in_modal/in_modal): no bell, no client", async (st) => {
    const host = page(`<!doctype html><html><head></head><body><div class="modal"><div class="modal-body"><iframe id="f"></iframe></div></div></body></html>`);
    const iframeEl = host.document.getElementById("f");
    const INFOCOM = `<!doctype html><html><head></head><body><form><input name="name"></form></body></html>`;
    const { window, document, fetched } = await boot(st, INFOCOM, { "inbox.php": inboxList }, "en", { frameElement: iframeEl, parent: {} });
    assert.equal(document.querySelector(".glpi-rt-bell") === null, true, "no bell inside .modal iframe");
    assert.equal((window as any).glpiRealtime === undefined, true, "no client inside .modal iframe");
    assert.equal(FakeWs.all.length, 0, "no WebSocket inside .modal iframe");
    assert.equal(fetched.length, 0, "no fetch inside .modal iframe");
  });

  await t.test("full GLPI page in a non-GLPI portal iframe still boots and docks the bell (and prior frameElement did not leak)", async (st) => {
    const host = page(`<!doctype html><html><head></head><body><iframe id="portal"></iframe></body></html>`);
    const iframeEl = host.document.getElementById("portal");
    const { window, document } = await boot(st, TICKET, { "inbox.php": inboxList }, "en", { frameElement: iframeEl, parent: {} });
    assert.equal(document.querySelector(".glpi-rt-bell.is-docked") !== null, true, "docked bell renders in non-GLPI portal iframe");
    assert.equal((window as any).glpiRealtime !== undefined, true, "client boots normally in non-GLPI portal iframe");
  });
});
