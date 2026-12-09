import assert from "node:assert/strict";
import { test } from "node:test";

import { backoff } from "../src/backoff.ts";
import { RealtimeClient } from "../src/client.ts";

class FakeWs {
  static all: FakeWs[] = [];
  sent: Record<string, unknown>[] = [];
  closed = false;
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
  close() {
    this.closed = true;
  }
  serverSays(m: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ v: 1, ...m }) });
  }
  serverCloses(code: number) {
    this.onclose?.({ code });
  }
}

function setup() {
  FakeWs.all = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const c = new RealtimeClient({
    url: "wss://glpi.test/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    clearTimeout: () => {},
    random: () => 0.5,
  });
  return { c, timers };
}

const hello = { t: "hello", conn: "x", user: { id: 2, name: "glpi" }, ping_interval: 30 };

test("backoff grows, is capped and jittered", () => {
  assert.equal(backoff(0, () => 0), 250);
  assert.equal(backoff(0, () => 1), 500);
  assert.equal(backoff(3, () => 1), 4000);
  assert.equal(backoff(20, () => 1), 30_000);
  assert.equal(backoff(20, () => 0), 15_000);
});

test("subscribes to known rooms once the server says hello", () => {
  const { c } = setup();
  c.subscribe("Ticket:1");
  c.start();
  const ws = FakeWs.all[0];
  assert.equal(ws.url, "wss://glpi.test/ws");
  assert.equal(ws.sent.length, 0, "nothing sent before hello");
  ws.serverSays(hello);
  assert.equal(c.state, "open");
  assert.deepEqual(c.user, { id: 2, name: "glpi" });
  assert.deepEqual(ws.sent.map((m) => [m.v, m.t, m.room]), [[1, "sub", "Ticket:1"]]);
  c.subscribe("Ticket:2");
  c.subscribe("Ticket:2");
  assert.equal(ws.sent.length, 2, "duplicate subscription ignored");
  ws.serverSays({ t: "subscribed", room: "Ticket:2" });
  assert.ok(c.isJoined("Ticket:2"));
  assert.ok(!c.isJoined("Ticket:1"));
});

test("reconnects with backoff and re-subscribes", () => {
  const { c, timers } = setup();
  c.subscribe("Ticket:7");
  c.start();
  FakeWs.all[0].serverSays(hello);
  FakeWs.all[0].serverCloses(1012); // server restart
  assert.equal(c.state, "waiting");
  assert.equal(timers.length, 1);
  timers[0].fn();
  FakeWs.all[1].serverCloses(1006); // still down
  assert.ok(timers[1].ms > timers[0].ms, "delay increases");
  timers[1].fn();
  FakeWs.all[2].serverSays(hello);
  assert.deepEqual(FakeWs.all[2].sent.map((m) => m.room), ["Ticket:7"]);
  FakeWs.all[2].serverCloses(1006);
  assert.equal(timers[2].ms, timers[0].ms, "attempts reset after a successful connection");
});

test("reconnected after a loss: resync once the rooms are subscribed again, not on the first connection", () => {
  const { c, timers } = setup();
  const resyncs: unknown[] = [];
  c.on("resync", (m) => resyncs.push(m));
  c.subscribe("Ticket:7");
  c.subscribe("Ticket:8");
  c.start();
  FakeWs.all[0].serverCloses(1006); // refused before any hello: still the first connection
  timers[0].fn();
  FakeWs.all[1].serverSays(hello);
  FakeWs.all[1].serverSays({ t: "subscribed", room: "Ticket:7", id: 1 });
  FakeWs.all[1].serverSays({ t: "subscribed", room: "Ticket:8", id: 2 });
  assert.equal(resyncs.length, 0, "the first connection missed nothing the page does not show");

  FakeWs.all[1].serverCloses(1006); // network blip: what was published meanwhile is lost
  timers[1].fn();
  const ws = FakeWs.all[2];
  ws.serverSays(hello);
  const subs = ws.sent.filter((m) => m.t === "sub");
  ws.serverSays({ t: "subscribed", room: subs[0].room, id: subs[0].id });
  assert.equal(resyncs.length, 0, "not before every room is joined again (the banner marks joined rooms)");
  assert.equal(c.isJoined(subs[1].room as string), false);
  ws.serverSays({ t: "subscribed", room: subs[1].room, id: subs[1].id });
  assert.equal(resyncs.length, 1);
  assert.ok(c.isJoined("Ticket:7") && c.isJoined("Ticket:8"));
  ws.serverSays({ t: "pong" });
  assert.equal(resyncs.length, 1, "once per reconnection");

  // Without rooms (the bell, a list page): at once.
  c.unsubscribe("Ticket:7");
  c.unsubscribe("Ticket:8");
  ws.serverCloses(1006);
  timers[2].fn();
  FakeWs.all[3].serverSays(hello);
  assert.equal(resyncs.length, 2);
});

test("activity is sent on change and restored after reconnection", () => {
  const { c, timers } = setup();
  c.subscribe("Ticket:1");
  c.setActive(false); // before connecting: remembered
  c.start();
  FakeWs.all[0].serverSays(hello);
  assert.deepEqual(FakeWs.all[0].sent.map((m) => [m.t, m.active ?? m.room]), [
    ["activity", false],
    ["sub", "Ticket:1"],
  ]);
  c.setActive(false);
  assert.equal(FakeWs.all[0].sent.length, 2, "unchanged: nothing sent");
  c.setActive(true);
  assert.deepEqual(FakeWs.all[0].sent[2], { v: 1, id: 3, t: "activity", active: true });
  // New connection while active: the server default (active) is right, nothing sent.
  FakeWs.all[0].serverCloses(1006);
  timers[0].fn();
  FakeWs.all[1].serverSays(hello);
  assert.deepEqual(FakeWs.all[1].sent.map((m) => m.t), ["sub"]);
});

test("does not reconnect after revocation", () => {
  const { c, timers } = setup();
  c.start();
  FakeWs.all[0].serverSays(hello);
  FakeWs.all[0].serverSays({ t: "bye", reason: "revoked" });
  FakeWs.all[0].serverCloses(4001);
  assert.equal(c.state, "revoked");
  assert.equal(timers.length, 0);
});

test("stop() prevents reconnection and handlers survive errors", () => {
  const { c, timers } = setup();
  const seen: string[] = [];
  c.on("*", () => {
    throw new Error("buggy handler");
  });
  c.on("hello", (m) => seen.push(m.t));
  c.start();
  FakeWs.all[0].serverSays(hello);
  FakeWs.all[0].serverSays({ t: "pong" });
  FakeWs.all[0].onmessage?.({ data: "garbage" });
  FakeWs.all[0].onmessage?.({ data: JSON.stringify({ v: 2, t: "hello" }) });
  assert.deepEqual(seen, ["hello"]);
  c.stop();
  FakeWs.all[0].serverCloses(1006);
  assert.equal(timers.length, 0);
  assert.equal(c.state, "stopped");
});

test("state changes are announced (the presence bar shows the link's status)", () => {
  const { c, timers } = setup();
  const seen: string[] = [];
  const off = c.onState((s) => seen.push(`${s}${c.retrying ? "+" : ""}`));
  c.subscribe("Ticket:7");
  c.start();
  FakeWs.all[0].serverSays(hello);
  assert.equal(c.followed().join(), "Ticket:7");
  FakeWs.all[0].serverCloses(1006);
  timers[0].fn();
  FakeWs.all[1].serverSays(hello);
  assert.deepEqual(seen, ["connecting", "open", "waiting+", "connecting+", "open"], "each change once; retrying while lost");
  off();
  c.stop();
  assert.equal(seen.length, 5, "no more once unsubscribed");
});

test("what is sent depends on the connection and on the joined rooms", () => {
  const { c } = setup();
  c.subscribe("Ticket:7");
  c.setActive(false); // before the connection: remembered, sent with hello
  c.lock("Ticket:7");
  c.watch(["Ticket:8"]);
  c.start();
  const ws = FakeWs.all[0];
  assert.equal(ws.sent.length, 0, "nothing before hello");
  ws.serverSays(hello);
  assert.deepEqual(ws.sent.map((m) => m.t), ["activity", "sub", "watch"], "the state again on hello");
  assert.equal(c.isWatched("Ticket:8"), true);
  ws.sent.length = 0;
  c.lock("Ticket:7");
  c.compose("Ticket:7", "followup");
  assert.equal(ws.sent.length, 0, "not joined yet: no lock, no compose");
  ws.serverSays({ t: "subscribed", room: "Ticket:7" });
  c.lock("Ticket:7");
  c.lock("Ticket:7", true, "solution", "solution");
  c.unlock("Ticket:7");
  c.unlock("Ticket:7", "solution");
  c.compose("Ticket:7", null);
  c.setActive(false);
  c.setActive(true);
  c.watch([]);
  assert.deepEqual(ws.sent.map(({ v: _v, id: _id, ...m }) => m), [
    { t: "lock", room: "Ticket:7" },
    { t: "lock", room: "Ticket:7", force: true, scope: "solution", reason: "solution" },
    { t: "unlock", room: "Ticket:7" },
    { t: "unlock", room: "Ticket:7", scope: "solution" },
    { t: "compose", room: "Ticket:7", kind: null },
    { t: "activity", active: true },
    { t: "watch", rooms: [] },
  ], "a repeated activity is not sent");
  ws.serverSays({ t: "lock", room: "Ticket:7", scope: "fields", holder: { conn: "y", id: 3, name: "Bob", since: 1 } });
  assert.equal(c.lockOf("Ticket:7")?.name, "Bob", "the fields' holder is remembered");
  ws.serverSays({ t: "lock", room: "Ticket:7", scope: "solution", holder: { conn: "z", id: 4, name: "Carol", since: 1 } });
  assert.equal(c.lockOf("Ticket:7")?.name, "Bob", "not the solution's");
  ws.sent.length = 0;
  c.unsubscribe("Ticket:7");
  c.unsubscribe("Ticket:7");
  assert.deepEqual(ws.sent.map((m) => m.t), ["unsub"], "once");
  assert.equal(c.isJoined("Ticket:7"), false);
  assert.equal(c.lockOf("Ticket:9"), null);
});

test("a WebSocket that cannot even be created is retried", () => {
  FakeWs.all = [];
  const timers: { fn: () => void; ms: number }[] = [];
  let attempts = 0;
  const c = new RealtimeClient({
    url: "wss://glpi.test/ws",
    WebSocket: function () {
      attempts++;
      throw new Error("blocked by CSP");
    } as unknown as typeof WebSocket,
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    clearTimeout: () => {},
    random: () => 0.5,
  });
  c.start();
  assert.equal(attempts, 1);
  assert.equal(c.state, "waiting");
  timers[0].fn();
  assert.equal(attempts, 2, "tried again after the delay");
});

test("refused twice and GLPI's session cannot be renewed: keeps trying (not revoked)", async () => {
  FakeWs.all = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const c = new RealtimeClient({
    url: "wss://glpi.test/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    clearTimeout: () => {},
    random: () => 0.5,
    refreshSession: async () => {
      throw new Error("network");
    },
  });
  c.start();
  FakeWs.all[0].serverCloses(1006); // refused before hello
  timers.shift()!.fn();
  FakeWs.all[1].serverCloses(1006);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(c.state, "waiting", "a failed renewal is not a revocation");
  assert.equal(timers.length > 0, true, "another attempt scheduled");
});

test("a state listener that throws does not stop the others", () => {
  const { c } = setup();
  const seen: string[] = [];
  c.onState(() => {
    throw new Error("bad listener");
  });
  c.onState((s) => seen.push(s));
  c.start();
  assert.deepEqual(seen, ["connecting"]);
});

test("a subscription refused while Valkey is unavailable is sent again", () => {
  const { c, timers } = setup();
  c.subscribe("Ticket:1");
  c.subscribe("Ticket:2");
  c.start();
  const ws = FakeWs.all[0];
  ws.serverSays(hello);
  const subs = () => ws.sent.filter((m) => m.t === "sub").map((m) => m.room);
  assert.deepEqual(subs(), ["Ticket:1", "Ticket:2"]);
  const before = timers.length;
  ws.serverSays({ t: "error", id: ws.sent[0].id, code: "internal", message: "temporarily unavailable" });
  ws.serverSays({ t: "error", id: ws.sent[1].id, code: "internal", message: "temporarily unavailable" });
  const retries = timers.slice(before);
  assert.equal(retries.length, 2, "a retry is scheduled for each");
  assert.ok(retries[0].ms >= 250 && retries[0].ms <= 30_000, "with the usual backoff");
  c.unsubscribe("Ticket:2"); // left meanwhile: not retried
  for (const t of retries) t.fn();
  assert.deepEqual(subs().slice(2), ["Ticket:1"], "sent again, only for the room still wanted");
  // Refused again: the backoff grows; accepted: no more retries.
  ws.serverSays({ t: "error", id: ws.sent.at(-1)!.id, code: "internal", message: "temporarily unavailable" });
  const next = timers.at(-1)!;
  assert.ok(next.ms > retries[0].ms, "the delay grows");
  next.fn();
  ws.serverSays({ t: "subscribed", room: "Ticket:1" });
  assert.ok(c.isJoined("Ticket:1"));
  const count = timers.length;
  ws.serverSays({ t: "error", code: "internal", message: "temporarily unavailable" }); // no id: not ours
  assert.equal(timers.length, count, "an error without id schedules nothing");
});

test("identity mismatch on hello revokes client without emitting hello or re-subscribing, and stop() ignores stale frames", () => {
  FakeWs.all = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const c = new RealtimeClient({
    url: "wss://glpi/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    expectedUserId: 2,
    setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimeout: () => {},
  });
  let hellos = 0;
  let events = 0;
  c.on("hello", () => hellos++);
  c.on("event", () => events++);
  c.subscribe("Ticket:42");
  c.start();
  const ws1 = FakeWs.all[0]!;
  // Different user id (impersonation or account switch in another tab): must revoke immediately.
  ws1.serverSays({ t: "hello", conn: "c-wrong", user: { id: 5, name: "Bob" }, ping_interval: 30, lock_ttl: 30 });
  assert.equal(c.state, "revoked", "identity mismatch sets revoked state");
  assert.equal(hellos, 0, "mismatched hello is never emitted");
  assert.equal(ws1.sent.length, 0, "no room subscriptions sent under mismatched identity");
  assert.equal(ws1.closed, true, "mismatched socket closed immediately");
  assert.equal(timers.length, 0, "no reconnect timer scheduled after identity mismatch");

  // Also test stale socket message after stop() is ignored.
  FakeWs.all = [];
  const c2 = new RealtimeClient({
    url: "wss://glpi/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimeout: () => {},
  });
  c2.on("event", () => events++);
  c2.start();
  const ws2 = FakeWs.all[0]!;
  ws2.serverSays({ t: "hello", conn: "c2", user: { id: 2, name: "Alice" }, ping_interval: 30, lock_ttl: 30 });
  c2.stop();
  ws2.serverSays({ t: "event", room: "Ticket:42", kind: "item.update", by: { id: 3, name: "Carol" } });
  assert.equal(events, 0, "frames arriving on stopped socket are ignored");
});

test("refreshSession returning 'revoked' revokes immediately even on 2x401 (refresh(false)) path", async () => {
  FakeWs.all = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const c = new RealtimeClient({
    url: "wss://glpi/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    refreshJitterMs: 0,
    refreshSession: async () => "revoked",
    setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimeout: () => {},
  });
  c.start();
  // First 401 before hello -> schedules retry
  FakeWs.all[0]!.serverCloses(1006);
  assert.equal(timers.length, 1);
  timers[0]!.fn();
  // Second 401 before hello -> triggers refresh(false) -> refreshSession() returns "revoked"
  FakeWs.all[1]!.serverCloses(1006);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(c.state, "revoked", "scope/profile mismatch revokes even on 2x401 path");
  assert.equal(timers.length, 1, "no further reconnect scheduled after revoked");
});

test("regrant retries on transient GLPI error without doomed sub and clears regranted on reconnect", async () => {
  FakeWs.all = [];
  const timers: { fn: () => void; ms: number }[] = [];
  let regrantCalls = 0;
  const c = new RealtimeClient({
    url: "wss://glpi/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    regrantJitterMs: 0,
    regrant: async () => {
      regrantCalls++;
      if (regrantCalls === 1) throw new Error("HTTP 503");
    },
    setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimeout: () => {},
    random: () => 0.5,
  });
  const unsubs: string[] = [];
  c.on("unsubscribed", (m) => unsubs.push(m.room));
  c.subscribe("Ticket:7");
  c.start();
  const ws = FakeWs.all[0]!;
  ws.serverSays(hello);
  ws.serverSays({ id: ws.sent[0]!.id, t: "subscribed", room: "Ticket:7" });
  const subsBefore = ws.sent.filter((m) => m.t === "sub").length;

  // Server asks for regrant; first GLPI HTTP call transiently fails (503).
  // Must schedule a backed-off regrant retry WITHOUT sending a doomed `sub`!
  ws.serverSays({ t: "regrant", room: "Ticket:7" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ws.sent.filter((m) => m.t === "sub").length, subsBefore, "no doomed sub after transient regrant error");
  assert.equal(unsubs.length, 0, "transient regrant error must not permanently lose room");
  assert.ok(timers.length > 0, "regrant retry scheduled");
  // Fire backoff retry -> second GLPI call succeeds -> sub -> subscribed!
  timers.shift()!.fn();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(regrantCalls, 2);
  const sub2 = ws.sent.at(-1)!;
  assert.equal(sub2.t, "sub");
  ws.serverSays({ id: sub2.id, t: "subscribed", room: "Ticket:7" });
  assert.equal(c.isJoined("Ticket:7"), true, "room recovered after transient regrant failure");

  // Reconnect after a Valkey restart: regranted must have been cleared on close/hello
  // so a forbidden reply on the new socket triggers a fresh regrant instead of losing the room.
  ws.serverCloses(1006);
  timers.shift()!.fn();
  const ws2 = FakeWs.all[1]!;
  ws2.serverSays(hello);
  const reconnSub = ws2.sent.find((m) => m.t === "sub" && m.room === "Ticket:7")!;
  ws2.serverSays({ id: reconnSub.id, t: "error", code: "forbidden", message: "no grant" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(regrantCalls, 3, "regranted cleared on reconnect -> triggers fresh regrant");
});

test("heartbeat missed-pong watchdog closes with valid WHATWG code and prunes older dropped pings", () => {
  FakeWs.all = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimer = 1;
  let closedCode: number | undefined;
  class StrictWs extends FakeWs {
    override close(code?: number) {
      if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
        throw new RangeError(`Invalid WHATWG close code: ${code}`);
      }
      closedCode = code;
      super.close();
    }
  }
  const c = new RealtimeClient({
    url: "wss://glpi/ws",
    WebSocket: StrictWs as unknown as typeof WebSocket,
    heartbeat: true,
    setTimeout: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => timers.delete(id as number),
    random: () => 0.5,
  });
  c.start();
  const ws1 = FakeWs.all[0]!;
  ws1.serverSays({ t: "hello", conn: "c1", user: { id: 1, name: "Alice" }, ping_interval: 10, lock_ttl: 30 });
  assert.equal(c.state, "open");
  // Tick 1: sends ping #1 (dropped, never answered)
  [...timers.values()][0]!.fn();
  // Tick 2: ping #1 unanswered (missed=1), sends ping #2 -> server answers ping #2
  [...timers.values()][0]!.fn();
  const ping2 = ws1.sent.filter((m) => m.t === "ping").at(-1)!;
  ws1.serverSays({ t: "pong", id: ping2.id });
  // Tick 3: ping #1 was pruned by ping #2's pong, so pendingPings is empty (missed stays 0)
  [...timers.values()][0]!.fn();
  assert.equal(c.state, "open", "older dropped ping pruned by newer pong");
  // Tick 4: ping #3 unanswered (missed=1), sends ping #4
  [...timers.values()][0]!.fn();
  assert.equal(c.state, "open", "single missed pong does not close socket");
  // Tick 5: ping #4 unanswered (missed=2) -> watchdog closes with valid WHATWG code 4008
  [...timers.values()][0]!.fn();
  assert.equal(c.state, "waiting", "watchdog closed silent socket and scheduled reconnect");
  assert.equal(ws1.closed, true);
  assert.equal(closedCode, 4008, "used valid WHATWG private close code");
});

test("Pass 3: RealtimeClient.send ignores non-open socket and swallows WebSocket.send throws", () => {
  FakeWs.all = [];
  const c = new RealtimeClient({ url: "wss://x/ws", WebSocket: FakeWs as unknown as typeof WebSocket });
  c.start();
  const ws = FakeWs.all[0]!;
  // State is still "connecting" (before hello): send() must not transmit.
  c.send({ t: "ping" });
  assert.equal(ws.sent.length, 0, "send() must not transmit before hello (state !== open)");

  ws.serverSays({ t: "hello", conn: "c1", user: { id: 1, name: "A" }, ping_interval: 30, lock_ttl: 30 });
  // Simulate WebSocket closing (readyState = 2 CLOSING) or throwing InvalidStateError.
  (ws as unknown as { readyState: number }).readyState = 2;
  c.send({ t: "ping" });
  assert.equal(ws.sent.length, 0, "send() must not transmit when readyState !== OPEN (1)");

  (ws as unknown as { readyState: number }).readyState = 1;
  ws.send = () => {
    throw new Error("InvalidStateError");
  };
  assert.doesNotThrow(() => c.send({ t: "ping" }), "send() must catch WebSocket.send throws cleanly");
});

test("RealtimeClient caches both fields and solution locks and clears them on unsubscribe, forbidden, reconnect, and close", () => {
  FakeWs.all = [];
  const c = new RealtimeClient({
    url: "wss://x/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  c.start();
  const ws = FakeWs.all[0]!;
  ws.serverSays({ t: "hello", conn: "c1", user: { id: 1, name: "Alice" }, ping_interval: 30, lock_ttl: 30 });
  c.subscribe("Ticket:9");
  ws.serverSays({ t: "subscribed", room: "Ticket:9", id: ws.sent.at(-1)!.id });
  ws.serverSays({ t: "lock", room: "Ticket:9", scope: "fields", holder: { conn: "bob", id: 2, name: "Bob", since: 1 } });
  ws.serverSays({ t: "lock", room: "Ticket:9", scope: "solution", holder: { conn: "carol", id: 3, name: "Carol", since: 2 } });

  assert.equal(c.lockOf("Ticket:9")?.conn, "bob");
  assert.equal(c.lockOf("Ticket:9", "fields")?.conn, "bob");
  assert.equal(c.lockOf("Ticket:9", "solution")?.conn, "carol", "solution scope lock must be cached for late-mounted LiveTimeline");

  // Unsubscribe clears cached locks for that room.
  c.unsubscribe("Ticket:9");
  assert.equal(c.lockOf("Ticket:9", "fields"), null, "unsubscribe must clear cached fields lock");
  assert.equal(c.lockOf("Ticket:9", "solution"), null, "unsubscribe must clear cached solution lock");

  // Forbidden unsubscribed (rights lost) clears cached locks for that room.
  c.subscribe("Ticket:11");
  ws.serverSays({ t: "subscribed", room: "Ticket:11", id: ws.sent.at(-1)!.id });
  ws.serverSays({ t: "lock", room: "Ticket:11", scope: "fields", holder: { conn: "bob", id: 2, name: "Bob", since: 3 } });
  ws.serverSays({ t: "lock", room: "Ticket:11", scope: "solution", holder: { conn: "carol", id: 3, name: "Carol", since: 4 } });
  ws.serverSays({ t: "unsubscribed", room: "Ticket:11", reason: "forbidden" });
  assert.equal(c.lockOf("Ticket:11", "fields"), null, "forbidden must clear cached fields lock");
  assert.equal(c.lockOf("Ticket:11", "solution"), null, "forbidden must clear cached solution lock");

  // Close / reconnect clears cached locks so stale holders never leak across disconnects.
  c.subscribe("Ticket:10");
  ws.serverSays({ t: "subscribed", room: "Ticket:10", id: ws.sent.at(-1)!.id });
  ws.serverSays({ t: "lock", room: "Ticket:10", scope: "fields", holder: { conn: "bob", id: 2, name: "Bob", since: 5 } });
  ws.serverSays({ t: "lock", room: "Ticket:10", scope: "solution", holder: { conn: "carol", id: 3, name: "Carol", since: 6 } });
  ws.serverCloses(1006);
  assert.equal(c.lockOf("Ticket:10", "fields"), null, "onClose must clear stale cached fields lock");
  assert.equal(c.lockOf("Ticket:10", "solution"), null, "onClose must clear stale cached solution lock");

  // stop() must clear joined state cleanly so isJoined() never stays true after stopping.
  const c2 = new RealtimeClient({
    url: "wss://x/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  c2.start();
  const ws2 = FakeWs.all.at(-1)!;
  ws2.serverSays({ t: "hello", conn: "c2", user: { id: 1, name: "Alice" }, ping_interval: 30, lock_ttl: 30 });
  c2.subscribe("Ticket:10");
  ws2.serverSays({ t: "subscribed", room: "Ticket:10", id: ws2.sent.at(-1)!.id });
  assert.equal(c2.isJoined("Ticket:10"), true);
  c2.stop();
  assert.equal(c2.isJoined("Ticket:10"), false, "stop() must clear joined room state");
});

test("CLOSE_REVOKED retries ajax/session.php on transient network error instead of permanently revoking", async () => {
  FakeWs.all = [];
  const timers: { id: number; fn: () => void; ms: number; cleared?: boolean }[] = [];
  let nextId = 1;
  let nowMs = 100_000;
  let calls = 0;
  const startedAts: (number | undefined)[] = [];
  const c = new RealtimeClient({
    url: "wss://glpi/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    refreshJitterMs: 0,
    random: () => 0.5,
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      const t = { id: nextId++, fn, ms };
      timers.push(t);
      return t.id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    refreshSession: async (startedAt) => {
      calls++;
      startedAts.push(startedAt);
      if (calls === 1) throw new TypeError("Failed to fetch"); // e.g. net::ERR_NETWORK_CHANGED
      return true;
    },
  });
  c.start();
  FakeWs.all[0]!.serverSays({ t: "hello", conn: "c1", user: { id: 1, name: "Alice" }, ping_interval: 30, lock_ttl: 30 });
  FakeWs.all[0]!.serverCloses(4001); // CLOSE_REVOKED
  for (let i = 0; i < 5; i++) await Promise.resolve();

  assert.equal(calls, 1, "initial refreshSession attempted");
  assert.equal(c.state, "waiting", "transient network error must keep state=waiting, not permanently revoke");
  const pending = timers.filter((t) => !t.cleared);
  assert.equal(pending.length, 1, "backoff retry timer scheduled for refreshSession");

  // Fire retry 1s later: refreshSession succeeds, client reconnects.
  nowMs += 1_000;
  pending[0]!.fn();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(calls, 2, "refreshSession retried after backoff");
  assert.equal(startedAts[1], startedAts[0], "retry preserves original disconnect timestamp for cross-tab lease");
  const reconnectTimer = timers.filter((t) => !t.cleared).at(-1)!;
  reconnectTimer.fn();
  assert.equal(FakeWs.all.length, 2, "WebSocket reconnected after transient refreshSession recovery");
  FakeWs.all[1]!.serverSays({ t: "hello", conn: "c2", user: { id: 1, name: "Alice" }, ping_interval: 30, lock_ttl: 30 });
  assert.equal(c.state, "open", "client recovered to open state");

  // Consecutive CLOSE_REVOKED within 30s of the successful retry hits the refresh cooldown and revokes.
  nowMs += 5_000;
  FakeWs.all[1]!.serverCloses(4001);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(calls, 2, "cooldown prevents immediate second refreshSession");
  assert.equal(c.state, "revoked", "subsequent CLOSE_REVOKED inside cooldown still revokes");
});

test("CLOSE_REVOKED retries on 'retry' (5xx/429) and still revokes once GLPI definitively rejects (false) or on stop()", async () => {
  FakeWs.all = [];
  const timers: { id: number; fn: () => void; ms: number; cleared?: boolean }[] = [];
  let nextId = 1;
  let calls = 0;
  const c = new RealtimeClient({
    url: "wss://glpi/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    refreshJitterMs: 0,
    random: () => 0.5,
    setTimeout: (fn, ms) => {
      const t = { id: nextId++, fn, ms };
      timers.push(t);
      return t.id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    refreshSession: async () => {
      calls++;
      return calls === 1 ? "retry" : false;
    },
  });
  c.start();
  FakeWs.all[0]!.serverSays({ t: "hello", conn: "c1", user: { id: 1, name: "Alice" }, ping_interval: 30, lock_ttl: 30 });
  FakeWs.all[0]!.serverCloses(4001);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(c.state, "waiting", "transient 'retry' keeps client waiting");
  assert.equal(timers.filter((t) => !t.cleared).length, 1);

  // Second attempt returns false (logged out / 401): permanently revoked.
  timers[0]!.fn();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(calls, 2);
  assert.equal(c.state, "revoked", "definitive rejection after transient retry transitions to revoked");

  // stop() cancels a pending transient refresh retry timer cleanly.
  FakeWs.all = [];
  const timers2: { id: number; fn: () => void; ms: number; cleared?: boolean }[] = [];
  let id2 = 1;
  const c2 = new RealtimeClient({
    url: "wss://glpi/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    refreshJitterMs: 0,
    random: () => 0.5,
    setTimeout: (fn, ms) => {
      const t = { id: id2++, fn, ms };
      timers2.push(t);
      return t.id;
    },
    clearTimeout: (id) => {
      const t = timers2.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    refreshSession: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  c2.start();
  FakeWs.all[0]!.serverSays({ t: "hello", conn: "c3", user: { id: 1, name: "Alice" }, ping_interval: 30, lock_ttl: 30 });
  FakeWs.all[0]!.serverCloses(4001);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(timers2.filter((t) => !t.cleared).length, 1);
  c2.stop();
  assert.equal(c2.state, "stopped");
  assert.equal(timers2.filter((t) => !t.cleared).length, 0, "stop() cancels pending refresh retry timer");

  // stop() -> start() while a refreshSession call is still in flight invalidates the stale
  // refresh (refreshGen) and restores lastRefresh so the restarted client can refresh immediately.
  FakeWs.all = [];
  const timers3: { id: number; fn: () => void; ms: number; cleared?: boolean }[] = [];
  let id3 = 1;
  let calls3 = 0;
  let resolveFirst!: (v: boolean | "retry") => void;
  const c3 = new RealtimeClient({
    url: "wss://glpi/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    refreshJitterMs: 0,
    now: () => 50_000,
    random: () => 0.5,
    setTimeout: (fn, ms) => {
      const t = { id: id3++, fn, ms };
      timers3.push(t);
      return t.id;
    },
    clearTimeout: (id) => {
      const t = timers3.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    refreshSession: async () => {
      calls3++;
      if (calls3 === 1) {
        return new Promise<boolean | "retry">((r) => {
          resolveFirst = r;
        });
      }
      return true;
    },
  });
  c3.start();
  FakeWs.all[0]!.serverSays({ t: "hello", conn: "c4", user: { id: 1, name: "Alice" }, ping_interval: 30, lock_ttl: 30 });
  FakeWs.all[0]!.serverCloses(4001);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(calls3, 1);
  // Stop and restart before the first refresh settles.
  c3.stop();
  c3.start();
  FakeWs.all[1]!.serverSays({ t: "hello", conn: "c5", user: { id: 1, name: "Alice" }, ping_interval: 30, lock_ttl: 30 });
  // Stale first refresh settles with false: must be ignored and restore cooldown.
  resolveFirst(false);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(c3.state, "open", "stale refresh settlement ignored after stop()/start()");
  // A fresh CLOSE_REVOKED on the restarted client must not be blocked by the aborted refresh's cooldown.
  FakeWs.all[1]!.serverCloses(4001);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(calls3, 2, "restarted client is not blocked by aborted refresh cooldown");
  assert.equal(c3.state, "waiting");
});
