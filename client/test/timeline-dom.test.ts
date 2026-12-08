import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import { LiveTimeline, syncTimeline, type TimelineClient } from "../src/timeline.ts";
import { TabCoordinator } from "../src/tabs.ts";
import { event, page } from "./dom.ts";

// The live timeline in a DOM without a browser: items merged from GLPI's tab, who is
// writing, the solution's guards. Timers are mocked (the locks' keepalive re-arms forever).

const ROOM = "Ticket:5";
const ME = { conn: "c-me", id: 1, name: "Me" };
const BOB = { conn: "c-bob", id: 2, name: "Bob" };

function item(type: string, id: number, text: string, extra = ""): string {
  return `<div class="timeline-item mb-3${extra}" data-itemtype="${type}" data-items-id="${id}"><div class="timeline-content">${text}</div></div>`;
}

const keys = (root: Element) => Array.from(root.querySelectorAll(":scope > .timeline-item[data-itemtype]")).map((e) => `${e.getAttribute("data-itemtype")}:${e.getAttribute("data-items-id")}`);

test("merge: new items after their predecessor, changed ones replaced, deleted ones removed", () => {
  const { document } = page(`<!doctype html><html><body><div id="local">${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}${item("ITILFollowup", 2, "two")}</div>
    <div id="remote">${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one, edited")}${item("ITILFollowup", 3, "three")}</div></body></html>`);
  const local = document.getElementById("local")!;
  const remote = document.getElementById("remote")!;
  const insert = (html: string, where: { after?: Element; before?: Node | null; parent: Element }) => {
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    const el = tpl.content.firstElementChild!;
    if (where.after) where.after.after(el);
    else where.parent.insertBefore(el, where.before ?? where.parent.firstChild);
    return el;
  };
  const res = syncTimeline(local, remote, new Set(["ITILFollowup:1"]), insert);
  assert.deepEqual(keys(local), ["Ticket:5", "ITILFollowup:1", "ITILFollowup:3"]);
  assert.deepEqual([res.added, res.replaced, res.removed], [["ITILFollowup:3"], ["ITILFollowup:1"], ["ITILFollowup:2"]]);
  assert.match(local.textContent ?? "", /one, edited/);
  assert.equal(local.querySelector("[data-items-id='3']")?.classList.contains("glpi-rt-new"), true, "new items are highlighted");
});

/** A ticket page: its timeline in a tab GLPI loads from a URL, the answer blocks, the Solution button. */
function setup(t: TestContext, served: string[] = []) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { document } = page(`<!doctype html><html lang="en"><head></head><body>
    <a data-bs-target="#tab-main" data-glpi-ajax-content="/ajax/timeline.php?id=5">Ticket</a>
    <div class="tab-pane" id="tab-main"><div class="itil-timeline">
      ${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}
      <div id="new-ITILFollowup-block"><form><textarea name="content"></textarea><input type="checkbox" name="pending"></form></div>
      <div id="new-ITILSolution-block"><div class="card-body"><form><button type="submit">Add</button></form></div></div>
    </div></div>
    <button data-bs-target="#new-ITILSolution-block" id="solution-btn">Solution</button></body></html>`);
  const sent: string[] = [];
  const handlers = new Map<string, ((m: any) => void)[]>();
  // The shared drafts the timeline creates also send through it.
  const client: TimelineClient & { send: (m: unknown) => number } = {
    send: () => 0,
    conn: ME.conn,
    user: { id: ME.id, name: ME.name },
    lockTtl: 30,
    lock: (_room, force, scope, reason) => void sent.push(`lock ${scope ?? "fields"}${reason ? ` ${reason}` : ""}${force ? " force" : ""}`),
    unlock: (_room, scope) => void sent.push(`unlock ${scope ?? "fields"}`),
    compose: (_room, kind) => void sent.push(`compose ${kind}`),
    on: (type, h) => (handlers.set(type, [...(handlers.get(type) ?? []), h]), () => {}),
  };
  const emit = (type: string, m: any) => (handlers.get(type) ?? []).forEach((h) => h(m));
  const fetched: string[] = [];
  (globalThis as any).fetch = async (url: string) => {
    fetched.push(url);
    const body = served.shift() ?? "";
    return { ok: true, text: async () => body };
  };
  const tl = new LiveTimeline(document, client, ROOM, "en");
  const timeline = () => document.querySelector(".itil-timeline")!;
  return { document, client, tl, sent, emit, fetched, timeline };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

test("an event: the tab is fetched once after the burst, the new followup appears", async (t) => {
  const served = `<div class="itil-timeline">${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}${item("ITILFollowup", 2, "Bob's answer")}</div>`;
  const { emit, fetched, timeline } = setup(t, [served]);
  for (let i = 0; i < 3; i++) emit("event", { room: ROOM, kind: "followup.add", by: { id: BOB.id, name: BOB.name }, item: { type: "ITILFollowup", id: 2 } });
  emit("event", { room: ROOM, kind: "item.update", by: { id: BOB.id, name: BOB.name } }); // not the timeline's
  t.mock.timers.tick(1_600);
  await settle();
  assert.deepEqual(fetched, ["/ajax/timeline.php?id=5"], "one request for the burst");
  assert.deepEqual(keys(timeline()), ["Ticket:5", "ITILFollowup:1", "ITILFollowup:2"]);
  assert.match(timeline().textContent ?? "", /Bob's answer/);
});

test("a tab in the background waits until it is shown", async (t) => {
  const { document, emit, fetched } = setup(t, [`<div class="itil-timeline"></div>`]);
  Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
  emit("event", { room: ROOM, kind: "task.add", by: { id: BOB.id, name: BOB.name } });
  t.mock.timers.tick(5_000);
  await settle();
  assert.deepEqual(fetched, [], "nothing while hidden");
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  document.dispatchEvent(event("visibilitychange"));
  t.mock.timers.tick(1_600);
  await settle();
  assert.equal(fetched.length, 1, "once shown");
});

test("who is writing: a placeholder per other user, gone when they stop", (t) => {
  const { emit, timeline } = setup(t);
  emit("presence", { room: ROOM, users: [{ id: BOB.id, name: BOB.name, active: true, composing: "followup" }, { id: ME.id, name: ME.name, active: true, composing: "task" }] });
  const holders = () => Array.from(timeline().querySelectorAll(".glpi-rt-composing")).map((e) => e.textContent ?? "");
  assert.equal(holders().length, 1, "not for ourselves");
  assert.match(holders()[0], /Bob is writing a followup/);
  emit("presence", { room: ROOM, users: [{ id: BOB.id, name: BOB.name, active: true }] });
  assert.equal(holders().length, 0);
});

test("opening an answer says what we write; a solution also takes its locks; closing ends it", (t) => {
  const { document, sent } = setup(t);
  const block = document.getElementById("new-ITILFollowup-block")!;
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  block.dispatchEvent(event("hidden.bs.collapse", {}, { bubbles: true }));
  const sol = document.getElementById("new-ITILSolution-block")!;
  sol.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  assert.deepEqual(sent, ["compose followup", "compose null", "compose solution", "lock solution", "lock fields solution"]);
  sent.length = 0;
  t.mock.timers.tick(10_000);
  assert.deepEqual(sent, ["lock solution", "lock fields solution"], "renewed while writing it");
  sent.length = 0;
  sol.dispatchEvent(event("hidden.bs.collapse", {}, { bubbles: true }));
  assert.deepEqual(sent, ["unlock solution", "unlock fields", "compose null"]);
});

test("someone else writes a solution: ours cannot be opened nor sent", (t) => {
  const { document, emit } = setup(t);
  emit("lock", { room: ROOM, scope: "solution", holder: { ...BOB, since: 0 } });
  const btn = document.getElementById("solution-btn")!;
  assert.equal(btn.classList.contains("disabled"), true);
  assert.equal(btn.getAttribute("title"), "Bob is already writing a solution.");
  assert.equal(btn.dispatchEvent(event("click", {}, { bubbles: true, cancelable: true })), false, "the click is refused");
  const submit = document.querySelector<HTMLButtonElement>("#new-ITILSolution-block button[type=submit]")!;
  assert.equal(submit.disabled, true);
  const form = document.querySelector("#new-ITILSolution-block form")!;
  assert.equal(form.dispatchEvent(event("submit", {}, { bubbles: true, cancelable: true })), false, "nor sent");
  emit("lock", { room: ROOM, scope: "solution", holder: null });
  assert.equal(btn.classList.contains("disabled"), false, "free again");
});

test("a solution proposed by someone else: no second one", (t) => {
  const { document, emit } = setup(t);
  emit("event", { room: ROOM, kind: "solution.add", by: { id: BOB.id, name: BOB.name } });
  assert.equal(document.getElementById("solution-btn")!.getAttribute("title"), "Bob already proposed a solution. Refresh the page to see it.");
  assert.match(document.getElementById("glpi-rt-solution-note")?.textContent ?? "", /already proposed/);
});

test("put on hold while someone else edits the fields: refused, said in the answer", (t) => {
  const { document, emit, sent } = setup(t);
  emit("lock", { room: ROOM, scope: "fields", holder: { ...BOB, since: 0 } });
  const box = document.querySelector<HTMLInputElement>("#new-ITILFollowup-block input[name=pending]")!;
  box.checked = true;
  box.dispatchEvent(event("change", {}, { bubbles: true }));
  assert.equal(box.checked, false, "unchecked again");
  assert.match(document.querySelector("#new-ITILFollowup-block .glpi-rt-solution-note")?.textContent ?? "", /Bob is editing the fields of this ticket/);
  assert.equal(sent.some((m) => m.startsWith("lock fields")), false);
});

test("reconnected while writing: says it again and takes the locks back", (t) => {
  const { document, emit, sent } = setup(t);
  document.getElementById("new-ITILSolution-block")!.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  sent.length = 0;
  emit("subscribed", { room: ROOM });
  assert.deepEqual(sent, ["compose solution", "lock solution", "lock fields solution"]);
});

test("newest first (GLPI's reversed timeline): placeholders go on top, under the answer forms", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { document } = page(`<!doctype html><html lang="en"><head></head><body><div class="itil-timeline">
    <div id="new-itilobject-form"></div>${item("ITILFollowup", 2, "two")}${item("ITILFollowup", 1, "one")}${item("Ticket", 5, "description", " ITILContent")}
  </div></body></html>`);
  const handlers = new Map<string, ((m: any) => void)[]>();
  const client = { send: () => 0, conn: ME.conn, user: { id: ME.id, name: ME.name }, lockTtl: 30, lock() {}, unlock() {}, compose() {}, on: (type: string, h: (m: any) => void) => (handlers.set(type, [...(handlers.get(type) ?? []), h]), () => {}) };
  new LiveTimeline(document, client as any, ROOM, "en");
  (handlers.get("presence") ?? []).forEach((h) => h({ room: ROOM, users: [{ id: BOB.id, name: BOB.name, active: true, composing: "task" }] }));
  const placeholder = document.querySelector(".glpi-rt-composing")!;
  assert.equal(placeholder.nextElementSibling?.getAttribute("data-items-id"), "2", "before the newest item");
});

test("a followup sent: no longer writing; on hold unchecked: the fields released", (t) => {
  const { document, sent } = setup(t);
  const block = document.getElementById("new-ITILFollowup-block")!;
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  const box = block.querySelector<HTMLInputElement>("input[name=pending]")!;
  box.checked = true;
  box.dispatchEvent(event("change", {}, { bubbles: true }));
  assert.equal(sent.at(-1), "lock fields pending", "on hold changes the status: the fields are held");
  box.checked = false;
  box.dispatchEvent(event("change", {}, { bubbles: true }));
  assert.equal(sent.at(-1), "unlock fields");
  sent.length = 0;
  block.querySelector("form")!.dispatchEvent(event("submit", {}, { bubbles: true, cancelable: true }));
  assert.deepEqual(sent, ["compose null"]);
});

test("a draft left by a closed tab: a placeholder to take it over, gone when taken", (t) => {
  const { emit, timeline } = setup(t);
  emit("draft_info", { room: ROOM, kind: "followup", draft_id: "d-bob-1", writer: { ...BOB, conn: "c-bob" }, private: false, updated: 10, away: true, rev: 1 });
  const left = () => timeline().querySelector(".glpi-rt-draft-left");
  assert.match(left()?.textContent ?? "", /followup draft left by Bob/);
  assert.equal([...left()!.querySelectorAll("button")].some((b) => b.textContent === "Take over"), true);
  emit("draft_info", { room: ROOM, kind: "followup", draft_id: "d-bob-1", writer: null, private: false, updated: 11, away: false, rev: 2 });
  assert.equal(left() === null, true);
});

test("multiple concurrent drafts and own draft from before F5 each render their own card", (t) => {
  const { emit, timeline } = setup(t);
  const ALICE = { conn: "c-alice", id: 3, name: "Alice" };
  emit("presence", {
    room: ROOM,
    users: [
      { id: BOB.id, name: BOB.name, active: true, composing: "followup" },
      { id: ALICE.id, name: ALICE.name, active: true, composing: "followup" },
    ],
  });
  emit("draft_info", { room: ROOM, kind: "followup", draft_id: "d-bob", writer: BOB, private: false, updated: 10, away: false, rev: 1 });
  emit("draft_info", { room: ROOM, kind: "followup", draft_id: "d-alice", writer: ALICE, private: false, updated: 11, away: false, rev: 1 });
  emit("draft_info", { room: ROOM, kind: "followup", draft_id: "d-me-old", writer: { id: ME.id, name: ME.name, conn: "c-me-old" }, private: false, updated: 12, away: true, rev: 1 });

  const bobEl = timeline().querySelector(`.glpi-rt-composing[data-uid="${BOB.id}"]`)!;
  const aliceEl = timeline().querySelector(`.glpi-rt-composing[data-uid="${ALICE.id}"]`)!;
  assert.ok([...bobEl.querySelectorAll("button")].some((b) => b.textContent === "Request hand"), "Bob's draft has Request hand");
  assert.ok([...aliceEl.querySelectorAll("button")].some((b) => b.textContent === "Request hand"), "Alice's draft has Request hand");

  const ownCard = timeline().querySelector(".glpi-rt-draft-own")!;
  assert.ok(ownCard, "own draft from before F5 gets its own card");
  const ownBtns = [...ownCard.querySelectorAll("button")].map((b) => b.textContent);
  assert.deepEqual(ownBtns, ["Resume your draft", "Discard"]);
});

test("with GLPI's jQuery, new items are inserted through it (their inline scripts run)", async (t) => {
  const served = `<div class="itil-timeline">${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}${item("ITILFollowup", 2, "two")}</div>`;
  const { emit, timeline, document } = setup(t, [served]);
  const used: string[] = [];
  const $ = (x: any) => {
    const wrap = Array.isArray(x) ? x : [x];
    return Object.assign(wrap, {
      after: (nodes: Element[]) => (used.push("after"), (x as Element).after(...nodes)),
      before: (nodes: Element[]) => (used.push("before"), (x as Element).before(...nodes)),
      prepend: (nodes: Element[]) => (used.push("prepend"), (x as Element).prepend(...nodes)),
      filter: (sel: string) => Array.prototype.filter.call(wrap, (n: Element) => n.matches?.(sel)),
    });
  };
  ($ as any).parseHTML = (html: string) => {
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    return Array.from(tpl.content.children);
  };
  (globalThis as any).jQuery = $;
  t.after(() => delete (globalThis as any).jQuery);
  emit("event", { room: ROOM, kind: "followup.add", by: { id: BOB.id, name: BOB.name }, item: { type: "ITILFollowup", id: 2 } });
  t.mock.timers.tick(1_600);
  await settle();
  assert.deepEqual(used, ["after"]);
  assert.deepEqual(keys(timeline()), ["Ticket:5", "ITILFollowup:1", "ITILFollowup:2"]);
});

/** GLPI's jQuery, as far as the timeline uses it (parseHTML, after, before, prepend, filter). */
function fakeJquery(document: Document, used: string[]) {
  const $ = (x: any) => {
    const wrap = Array.isArray(x) ? x : [x];
    return Object.assign(wrap, {
      after: (nodes: Element[]) => (used.push("after"), (x as Element).after(...nodes)),
      before: (nodes: Element[]) => (used.push("before"), (x as Element).before(...nodes)),
      prepend: (nodes: Element[]) => (used.push("prepend"), (x as Element).prepend(...nodes)),
      filter: (sel: string) => Array.prototype.filter.call(wrap, (n: Element) => n.matches?.(sel)),
    });
  };
  ($ as any).parseHTML = (html: string) => {
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    return Array.from(tpl.content.children);
  };
  return $;
}

test("with jQuery, an item with no predecessor goes before the first, or first in an empty timeline", async (t) => {
  const served = `<div class="itil-timeline">${item("ITILFollowup", 9, "newest")}${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}</div>`;
  const { emit, timeline, document } = setup(t, [served, `<div class="itil-timeline">${item("ITILFollowup", 7, "only")}</div>`]);
  const used: string[] = [];
  (globalThis as any).jQuery = fakeJquery(document, used);
  t.after(() => delete (globalThis as any).jQuery);
  emit("event", { room: ROOM, kind: "followup.add", by: { id: BOB.id, name: BOB.name }, item: { type: "ITILFollowup", id: 9 } });
  t.mock.timers.tick(1_600);
  await settle();
  assert.deepEqual(used, ["before"]);
  assert.equal(keys(timeline())[0], "ITILFollowup:9");
  // A timeline with no item at all (a new ticket's tab, its description not drawn yet).
  timeline().querySelectorAll(".timeline-item").forEach((e) => e.remove());
  emit("event", { room: ROOM, kind: "followup.add", by: { id: BOB.id, name: BOB.name }, item: { type: "ITILFollowup", id: 7 } });
  t.mock.timers.tick(1_600);
  await settle();
  assert.equal(used.at(-1), "prepend");
  assert.deepEqual(keys(timeline()), ["ITILFollowup:7"]);
});

test("live sync jump pill: shows when newly inserted item is off-screen, accumulates count, scrolls and hides on click", async (t) => {
  const callbacks: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
  class FakeIO {
    constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
      callbacks.push(cb);
    }
    observe() {}
    disconnect() {}
  }
  const prevIO = (globalThis as any).IntersectionObserver;
  (globalThis as any).IntersectionObserver = FakeIO;
  t.after(() => {
    if (prevIO === undefined) delete (globalThis as any).IntersectionObserver;
    else (globalThis as any).IntersectionObserver = prevIO;
  });

  const served1 = `<div class="itil-timeline">${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}${item("ITILFollowup", 2, "two")}</div>`;
  const served2 = `<div class="itil-timeline">${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}${item("ITILFollowup", 2, "two")}${item("ITILFollowup", 3, "three")}</div>`;
  const { document, emit, timeline } = setup(t, [served1, served2]);

  emit("event", { room: ROOM, kind: "followup.add", by: { id: BOB.id, name: BOB.name }, item: { type: "ITILFollowup", id: 2 } });
  t.mock.timers.tick(1_600);
  await settle();

  const pill = document.querySelector<HTMLButtonElement>(".glpi-rt-jump-live")!;
  assert.ok(pill, "live jump pill created");
  assert.equal(pill.textContent, "New entry ↓");
  callbacks[0]!([{ isIntersecting: false }]);
  assert.equal(pill.hidden, false);

  // Second live entry arrives before user scrolled: count increments on the same pill.
  emit("event", { room: ROOM, kind: "followup.add", by: { id: BOB.id, name: BOB.name }, item: { type: "ITILFollowup", id: 3 } });
  t.mock.timers.tick(1_600);
  await settle();
  assert.equal(pill.textContent, "2 new entries ↓");

  const firstAdded = timeline().querySelector("[data-items-id='2']")!;
  let scrolled = false;
  (firstAdded as any).scrollIntoView = () => {
    scrolled = true;
  };
  pill.click();
  assert.equal(scrolled, true, "scrolls to first unseen live item");
  assert.equal(document.querySelector(".glpi-rt-jump-live"), null, "removed after click");
});

test("sibling tab on the same ticket merges shared timeline HTML from BroadcastChannel without HTTP refetch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const peers = new Set<{ listeners: Set<(e: { data: unknown }) => void>; closed: boolean }>();
  const hub = () => {
    const peer = { listeners: new Set<(e: { data: unknown }) => void>(), closed: false };
    peers.add(peer);
    return {
      postMessage(msg: unknown) {
        if (peer.closed) return;
        const copy = structuredClone(msg);
        for (const other of peers) if (other !== peer && !other.closed) for (const fn of other.listeners) fn({ data: copy });
      },
      addEventListener(_type: "message", fn: (e: { data: unknown }) => void) { peer.listeners.add(fn); },
      removeEventListener(_type: "message", fn: (e: { data: unknown }) => void) { peer.listeners.delete(fn); },
      close() { peer.closed = true; peers.delete(peer); },
    };
  };
  const makeDoc = () => page(`<!doctype html><html lang="en"><body>
    <a data-bs-target="#tab-main" data-glpi-ajax-content="/ajax/timeline.php?id=5">Ticket</a>
    <div class="tab-pane" id="tab-main"><div class="itil-timeline">${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}</div></div></body></html>`);

  const p1 = makeDoc();
  const p2 = makeDoc();
  const tabs1 = new TabCoordinator({ win: p1.window, doc: p1.document, createChannel: hub, heartbeatMs: 0 });
  const tabs2 = new TabCoordinator({ win: p2.window, doc: p2.document, createChannel: hub, heartbeatMs: 0 });

  const makeClient = () => {
    const handlers = new Map<string, ((m: any) => void)[]>();
    const client: TimelineClient & { send: (m: unknown) => number } = {
      send: () => 0,
      conn: ME.conn,
      user: { id: ME.id, name: ME.name },
      lockTtl: 30,
      lock() {},
      unlock() {},
      compose() {},
      on(type: string, h: (m: any) => void) {
        let l = handlers.get(type);
        if (!l) handlers.set(type, (l = []));
        l.push(h);
        return () => {};
      },
    };
    return { client, emit: (type: string, m: Record<string, unknown>) => handlers.get(type)?.forEach((h) => h({ v: 1, t: type, ...m })) };
  };

  let fetches = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetches++;
    return {
      ok: true,
      text: async () => `<div class="itil-timeline">${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}${item("ITILFollowup", 2, "from sibling")}</div>`,
    } as Response;
  }) as typeof fetch;
  t.after(() => (globalThis.fetch = origFetch));

  const c1 = makeClient();
  const c2 = makeClient();
  let sharedCount = 0;
  const tl1 = new LiveTimeline(p1.document, c1.client, ROOM, "en", { tabs: tabs1, drafts: false, locks: false });
  new LiveTimeline(p2.document, c2.client, ROOM, "en", { tabs: tabs2, drafts: false, locks: false, onSharedTimeline: () => sharedCount++ });

  // Both tabs receive the event; tab 2 schedules its timer, tab 1 refreshes immediately and broadcasts.
  c2.emit("event", { room: ROOM, kind: "followup.add", by: { id: BOB.id, name: BOB.name }, item: { type: "ITILFollowup", id: 2 } });
  await tl1.refresh();
  // Advance past any remaining timer: tab 2's timer must have been cancelled!
  t.mock.timers.tick(2_000);
  await settle();

  assert.equal(fetches, 1, "only tab 1 fetched timeline HTML from GLPI");
  assert.equal(sharedCount, 1, "tab 2 recorded shared timeline broadcast");
  assert.deepEqual(keys(p2.document.querySelector(".itil-timeline")!), ["Ticket:5", "ITILFollowup:1", "ITILFollowup:2"]);

  // Stale sibling broadcast (fetched before a newer event arrived on tab 2) must NOT cancel tab 2's pending refresh.
  c2.emit("event", { room: ROOM, kind: "followup.update", by: { id: BOB.id, name: BOB.name }, item: { type: "ITILFollowup", id: 2 } });
  tabs1.broadcastTimeline(ROOM, "/ajax/timeline.php?id=5", `<div class="itil-timeline">${item("Ticket", 5, "description", " ITILContent")}</div>`, Date.now() - 10_000);
  t.mock.timers.tick(2_000);
  await settle();
  assert.equal(fetches, 2, "stale broadcast did not cancel tab 2's refresh for newer event");
  assert.equal(sharedCount, 1, "stale broadcast was ignored");

  tabs1.destroy();
  tabs2.destroy();
});

test("orphaned live jump pill is dismissed before creating replacement and solution takeover renews fields lock", async (t) => {
  let disconnected = 0;
  class FakeIO {
    observe() {}
    disconnect() {
      disconnected++;
    }
  }
  const prevIO = (globalThis as any).IntersectionObserver;
  (globalThis as any).IntersectionObserver = FakeIO;
  t.after(() => {
    if (prevIO === undefined) delete (globalThis as any).IntersectionObserver;
    else (globalThis as any).IntersectionObserver = prevIO;
  });

  const served1 = `<div class="itil-timeline">${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}${item("ITILFollowup", 2, "two")}</div>`;
  const served2 = `<div class="itil-timeline">${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}${item("ITILFollowup", 3, "three")}</div>`;
  const { emit, sent, timeline } = setup(t, [served1, served2]);

  // First live item attaches jump pill to ITILFollowup:2.
  emit("event", { room: ROOM, kind: "followup.add", by: { id: BOB.id, name: BOB.name }, item: { type: "ITILFollowup", id: 2 } });
  t.mock.timers.tick(1_600);
  await settle();
  assert.equal(disconnected, 0);

  // Second refresh removes ITILFollowup:2 (detaching jump pill's target) and adds ITILFollowup:3.
  emit("event", { room: ROOM, kind: "followup.add", by: { id: BOB.id, name: BOB.name }, item: { type: "ITILFollowup", id: 3 } });
  t.mock.timers.tick(1_600);
  await settle();
  assert.equal(disconnected, 1, "orphaned jump pill dismissed before creating replacement");
  assert.ok(timeline());

  // Server grants us a solution fields lock (e.g. after solution draft takeover) -> renew tick must renew it!
  emit("lock", { room: ROOM, scope: "fields", holder: { id: ME.id, name: ME.name, conn: ME.conn, since: 1, reason: "solution" } });
  const beforeTick = sent.length;
  t.mock.timers.tick(10_500);
  assert.equal(
    sent.slice(beforeTick).includes("lock fields solution"),
    true,
    "LiveTimeline renews solution fields lock even if acquired via draft takeover",
  );
});

test("LiveTimeline detects solution takeover across reconnect and preserves pending keys on failed refresh or invalid sibling HTML", async (t) => {
  const updatedHtml = `<div class="itil-timeline">${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "edited-v2")}</div>`;
  let failNext = true;
  const { document, emit, client, tl } = setup(t, [updatedHtml]);
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    if (failNext) {
      failNext = false;
      return { ok: false, status: 503, text: async () => "" } as Response;
    }
    return { ok: true, status: 200, text: async () => updatedHtml } as Response;
  }) as typeof fetch;
  t.after(() => (globalThis.fetch = origFetch));

  // 1. Fast self-reconnect replaying our own previous conn must NOT trigger solutionLost.
  emit("lock", { room: ROOM, scope: "solution", holder: { id: ME.id, name: ME.name, conn: ME.conn, since: 1 } });
  client.conn = "c-me-fast";
  emit("lock", { room: ROOM, scope: "solution", holder: { id: ME.id, name: ME.name, conn: ME.conn, since: 1 } });
  assert.doesNotMatch(
    document.getElementById("glpi-rt-solution-note")?.textContent ?? "",
    /took over/,
    "own previous conn replayed on fast reconnect is not a solution takeover",
  );

  // Genuine solution takeover across reconnect conn change must show solutionLost note.
  emit("lock", { room: ROOM, scope: "solution", holder: { id: ME.id, name: ME.name, conn: "c-me-fast", since: 1 } });
  client.conn = "c-me-reconnected";
  emit("lock", { room: ROOM, scope: "solution", holder: { id: BOB.id, name: BOB.name, conn: BOB.conn, since: 2 } });
  assert.match(
    document.getElementById("glpi-rt-solution-note")?.textContent ?? "",
    /Bob took over the solution/,
    "solution takeover detected even after client.conn changed on reconnect",
  );

  // 2. Failed refresh must preserve pending edited item keys so the retry replaces ITILFollowup:1!
  emit("event", { room: ROOM, kind: "followup.update", by: { id: BOB.id, name: BOB.name }, item: { type: "ITILFollowup", id: 1 } });
  const r1 = await tl.refresh();
  assert.equal(r1, null, "failed fetch returns null");
  const r2 = await tl.refresh();
  assert.deepEqual(r2?.replaced, ["ITILFollowup:1"], "pending key preserved across failed refresh");
  assert.match(document.querySelector('[data-items-id="1"]')?.textContent ?? "", /edited-v2/);
});

test("Pass 3: LiveTimeline preserves watched draft iframe across repeated presence refreshes", async (t) => {
  const { document, emit } = setup(t, []);

  // Bob is composing a followup and shares a draft.
  emit("presence", { room: ROOM, users: [ME, { ...BOB, composing: "followup" }] });
  emit("draft_info", {
    room: ROOM,
    kind: "followup",
    draft_id: "d-live",
    writer: { id: BOB.id, name: BOB.name, conn: BOB.conn, since: 1 },
    private: false,
    updated: 1,
    away: false,
    rev: 1,
  });

  const joinBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Join"));
  assert.ok(joinBtn, "Join button rendered on Bob's composing placeholder");
  joinBtn.click();

  const iframe1 = document.querySelector(".glpi-rt-composing iframe");
  assert.ok(iframe1, "watched draft iframe attached inside composing placeholder");

  // Another presence update arrives (e.g., Carol joins the ticket): the watched iframe MUST stay in place!
  emit("presence", {
    room: ROOM,
    users: [ME, { ...BOB, composing: "followup" }, { id: 3, name: "Carol", since: 2, active: true }],
  });
  const iframe2 = document.querySelector(".glpi-rt-composing iframe");
  assert.equal(iframe2, iframe1, "LiveTimeline presence refresh must not detach/reload watched draft iframe");
});

test("Pass 3: syncTimeline preserves distinct validation request and answer nodes, updates both, and removes both", () => {
  const val = (id: number, action: string, text: string) =>
    `<div class="timeline-item mb-3" data-itemtype="TicketValidation" data-items-id="${id}" data-item-action="${action}"><div class="timeline-content">${text}</div></div>`;
  const { document } = page(`<!doctype html><html><body>
    <div id="local">${item("Ticket", 5, "desc", " ITILContent")}${val(9, "validation-request", "Request v1")}</div>
    <div id="remote">${item("Ticket", 5, "desc", " ITILContent")}${val(9, "validation-request", "Request v2")}${val(9, "validation-answer", "Approved")}</div>
    <div id="empty">${item("Ticket", 5, "desc", " ITILContent")}</div>
  </body></html>`);
  const local = document.getElementById("local")!;
  const remote = document.getElementById("remote")!;
  const empty = document.getElementById("empty")!;
  const insert = (html: string, where: { after?: Element; before?: Node | null; parent: Element }) => {
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    const el = tpl.content.firstElementChild!;
    if (where.after) where.after.after(el);
    else where.parent.insertBefore(el, where.before ?? where.parent.firstChild);
    return el;
  };
  const res1 = syncTimeline(local, remote, new Set(["TicketValidation:9"]), insert);
  assert.deepEqual(res1.added, ["TicketValidation:9:validation-answer"]);
  assert.deepEqual(res1.replaced, ["TicketValidation:9:validation-request"]);
  assert.equal(local.querySelectorAll("[data-itemtype='TicketValidation']").length, 2, "both request and answer coexist");
  assert.match(local.textContent ?? "", /Request v2.*Approved/);

  // Deletion removes BOTH request and answer (no orphan request left behind).
  const res2 = syncTimeline(local, empty, new Set(), insert);
  assert.deepEqual(res2.removed, ["TicketValidation:9:validation-request", "TicketValidation:9:validation-answer"]);
  assert.equal(local.querySelectorAll("[data-itemtype='TicketValidation']").length, 0);
});

test("Pass 3: LiveTimeline.refresh aborts if timeline is detached mid-fetch, lost solution lock is not stolen back on renew, attach() recovers tab reload, and jump pill dismisses on detached target", async (t) => {
  const callbacks: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
  class FakeIO {
    constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
      callbacks.push(cb);
    }
    observe() {}
    disconnect() {}
  }
  const prevIO = (globalThis as any).IntersectionObserver;
  (globalThis as any).IntersectionObserver = FakeIO;
  t.after(() => {
    if (prevIO === undefined) delete (globalThis as any).IntersectionObserver;
    else (globalThis as any).IntersectionObserver = prevIO;
  });

  let resolveFetch!: (v: any) => void;
  const { document, emit, sent, tl } = setup(t, []);
  const origFetch = globalThis.fetch;
  globalThis.fetch = (() => new Promise((r) => { resolveFetch = r; })) as typeof fetch;
  t.after(() => (globalThis.fetch = origFetch));

  // 1. Detached timeline across await fetch() must NOT mutate the detached node.
  const oldTimeline = document.querySelector(".itil-timeline")!;
  const pendingRefresh = tl.refresh();
  oldTimeline.remove();
  resolveFetch({
    ok: true,
    text: async () => `<div class="itil-timeline">${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 99, "orphan")}</div>`,
  });
  const refreshRes = await pendingRefresh;
  assert.equal(refreshRes, null, "aborts when timeline was removed during fetch");
  assert.equal(oldTimeline.querySelector("[data-items-id='99']") === null, true, "detached timeline was not mutated");

  // Re-insert fresh timeline (GLPI tab reload) and verify LiveTimeline.attach().
  emit("presence", { room: ROOM, users: [{ id: BOB.id, name: BOB.name, active: true, composing: "followup" }] });
  emit("event", { room: ROOM, kind: "solution.add", by: { id: BOB.id, name: BOB.name } });
  const freshTab = document.getElementById("tab-main")!;
  freshTab.innerHTML = `<div class="itil-timeline">
    ${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}
    <div id="new-ITILSolution-block"><div class="card-body"><form><button type="submit">Add</button></form></div></div>
  </div>`;
  emit("lock", { room: ROOM, scope: "solution", holder: { ...BOB, since: 1 } });
  (tl as unknown as { attach(): void }).attach();
  assert.equal(freshTab.querySelectorAll(".glpi-rt-composing").length, 1, "attach() restores composing placeholders");
  assert.equal(
    document.querySelector<HTMLButtonElement>("#new-ITILSolution-block button[type=submit]")!.disabled,
    true,
    "attach() re-applies active solution lock to fresh submit button",
  );
  assert.equal(
    document.getElementById("solution-btn")!.getAttribute("title"),
    "Bob is already writing a solution.",
    "attach() cleared stale solutionDoneBy after tab reload while preserving active solution lock",
  );

  // 2. Lost solution lock must NOT be re-acquired by idle renew() even after winner cancels.
  emit("lock", { room: ROOM, scope: "solution", holder: null });
  const sol = document.getElementById("new-ITILSolution-block")!;
  sol.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  emit("lock", { room: ROOM, scope: "solution", holder: { ...ME, since: 1 } });
  // Bob takes over, then Bob cancels (holder -> null).
  emit("lock", { room: ROOM, scope: "solution", holder: { ...BOB, since: 2 } });
  emit("lock", { room: ROOM, scope: "solution", holder: null });
  sent.length = 0;
  t.mock.timers.tick(10_500);
  assert.equal(sent.includes("lock solution"), false, "idle tab that lost solution lock must not steal it back on renew");

  // 3. Jump pill dismisses when target is detached and IntersectionObserver reports non-intersecting.
  globalThis.fetch = (async () => ({
    ok: true,
    text: async () => `<div class="itil-timeline">${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}${item("ITILFollowup", 42, "new")}</div>`,
  })) as unknown as typeof fetch;
  await tl.refresh();
  const added = document.querySelector("[data-items-id='42']")!;
  assert.ok(document.querySelector(".glpi-rt-jump-live"), "jump pill attached");
  added.remove();
  callbacks.at(-1)!([{ isIntersecting: false }]);
  assert.equal(document.querySelector(".glpi-rt-jump-live") === null, true, "jump pill dismissed when target disconnected");
});

test("Pass 3 review: in-flight refresh does not roll back replaced timeline with same URL, and solution lock keeps renewing across fast/normal reconnect", async (t) => {
  let resolveStale!: (v: any) => void;
  const { document, client, emit, sent, tl } = setup(t, []);
  const origFetch = globalThis.fetch;
  globalThis.fetch = (() => new Promise((r) => { resolveStale = r; })) as typeof fetch;
  t.after(() => (globalThis.fetch = origFetch));

  // 1. Pre-reload fetch starts against tl1, then GLPI reloads tab in place under the SAME URL with Followup:2.
  const staleRefresh = tl.refresh();
  const tab = document.getElementById("tab-main")!;
  tab.innerHTML = `<div class="itil-timeline">
    ${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}${item("ITILFollowup", 2, "fresh-server-item")}
    <div id="new-ITILSolution-block"><div class="card-body"><form><button type="submit">Add</button></form></div></div>
  </div>`;
  tl.attach();

  // Pre-reload fetch resolves with older HTML lacking Followup:2 -> MUST abort and preserve Followup:2!
  resolveStale({
    ok: true,
    text: async () => `<div class="itil-timeline">${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}</div>`,
  });
  assert.equal(await staleRefresh, null, "stale pre-reload fetch aborts against replacement timeline");
  assert.ok(document.querySelector("[data-items-id='2']"), "newly rendered Followup:2 preserved");

  // 2. Fast self-reconnect: writer holds lock on c-me, reconnects to c-me-2, server replays c-me then reaps it (null).
  const sol = document.getElementById("new-ITILSolution-block")!;
  sol.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  emit("lock", { room: ROOM, scope: "solution", holder: { ...ME, since: 1 } });
  client.conn = "c-me-2";
  emit("subscribed", { room: ROOM });
  emit("lock", { room: ROOM, scope: "solution", holder: { ...ME, conn: ME.conn, since: 1 } });
  emit("lock", { room: ROOM, scope: "solution", holder: null });
  sent.length = 0;
  t.mock.timers.tick(10_500);
  assert.equal(sent.includes("lock solution"), true, "writer keeps renewing solution lock after fast self-reconnect reap");

  // 3. Normal reconnect: server sends sub snapshot holder=null ahead of re-lock reply.
  emit("lock", { room: ROOM, scope: "solution", holder: { ...ME, conn: "c-me-2", since: 2 } });
  client.conn = "c-me-3";
  emit("subscribed", { room: ROOM });
  emit("lock", { room: ROOM, scope: "solution", holder: null });
  sent.length = 0;
  t.mock.timers.tick(10_500);
  assert.equal(sent.includes("lock solution"), true, "writer keeps renewing solution lock after reconnect snapshot null");
});

test("late-mounted LiveTimeline seeds initial presence, fields lock, and solution lock from client cache", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { document } = page(`<!doctype html><html lang="en"><head></head><body>
    <a data-bs-target="#tab-main" data-glpi-ajax-content="/ajax/timeline.php?id=5">Ticket</a>
    <div class="tab-pane" id="tab-main"><div class="itil-timeline">
      ${item("Ticket", 5, "description", " ITILContent")}${item("ITILFollowup", 1, "one")}
      <div id="new-ITILFollowup-block"><form><textarea name="content"></textarea></form></div>
      <div id="new-ITILSolution-block"><div class="card-body"><form><button type="submit">Add</button></form></div></div>
    </div></div>
    <button data-bs-target="#new-ITILSolution-block" id="solution-btn">Solution</button></body></html>`);
  const client: TimelineClient & { send: (m: unknown) => number } = {
    send: () => 0,
    conn: ME.conn,
    user: { id: ME.id, name: ME.name },
    lockTtl: 30,
    lock: () => {},
    unlock: () => {},
    compose: () => {},
    on: () => () => {},
    presenceOf: () => [{ id: BOB.id, name: BOB.name, since: 1, active: true, composing: "followup" }],
    lockOf: (_room, scope = "fields") => (scope === "solution" ? { ...BOB, since: 2 } : null),
  };
  new LiveTimeline(document, client, ROOM, "en");
  const btn = document.getElementById("solution-btn")!;
  assert.equal(btn.classList.contains("disabled"), true, "Solution button must start disabled when solution lock arrived before timeline mounted");
  assert.match(btn.title, /Bob/, "Solution button tooltip must name the cached solution lock holder");
  assert.ok(document.querySelector(".glpi-rt-composing[data-uid='2']"), "cached composing user must render immediately on late mount");
});
