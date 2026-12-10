import assert from "node:assert/strict";
import { test } from "node:test";

import { GAME_SEND_INTERVAL_MS, WorldNetwork } from "../src/world/network.ts";
import { TribunalClient, type TribunalState } from "../src/world/tribunal.ts";
import { page } from "./dom.ts";

function reply(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as Response;
}

function client(fetchFn: typeof fetch, states: TribunalState[] = []): TribunalClient {
  return new TribunalClient({ rootDoc: "/glpi/", fetch: fetchFn, onState: (s) => states.push(s) });
}

test("tribunal: poll parses state and calls onState", async () => {
  const states: TribunalState[] = [];
  const urls: string[] = [];
  const c = client(async (u) => (urls.push(u as string), reply({ available: true, lobby: [{ id: 1, name: "A" }], caps: [2] })), states);
  const s = await c.poll();
  assert.equal(urls[0], "/glpi/plugins/realtime/ajax/tribunal.php?action=state");
  assert.equal(s.available, true);
  assert.deepEqual(states, [s]);
});

test("tribunal: available false does not throw", async () => {
  const c = client(async () => reply({ available: false }));
  assert.deepEqual(await c.poll(), { available: false });
});

test("tribunal: network error keeps the last state", async () => {
  let fail = false;
  const c = client(async () => {
    if (fail) throw new Error("down");
    return reply({ available: true, caps: [] });
  });
  const first = await c.poll();
  fail = true;
  assert.equal(await c.poll(), first);
});

test("tribunal: join sends CSRF header and JSON body", async () => {
  const { document } = page('<!doctype html><html><head><meta property="glpi:csrf_token" content="tok"></head><body></body></html>');
  const prev = (globalThis as any).document;
  (globalThis as any).document = document;
  try {
    let init: RequestInit | undefined;
    const c = client(async (_u, i) => ((init = i), reply({ ok: true })));
    await c.join();
    assert.equal((init!.headers as Record<string, string>)["X-Glpi-Csrf-Token"], "tok");
    assert.equal(init!.method, "POST");
    assert.deepEqual(JSON.parse(init!.body as string), { action: "join" });
  } finally {
    (globalThis as any).document = prev;
  }
});

test("tribunal: accept returns the reply, verdict posts fields", async () => {
  const bodies: any[] = [];
  const c = client(async (_u, i) => (bodies.push(JSON.parse(i!.body as string)), reply({ ok: true, outcome: "assigned", url: "/t" })));
  await c.verdict("ab", 3, [4]);
  const r = await c.accept("ab");
  assert.deepEqual(bodies[0], { action: "verdict", match: "ab", loser: 3, absent: [4] });
  assert.equal(r.outcome, "assigned");
});

class Ws {
  static all: Ws[] = [];
  readyState = 1;
  sent: any[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror = null;
  onclose = null;
  constructor() {
    Ws.all.push(this);
  }
  send(raw: string): void {
    this.sent.push(JSON.parse(raw));
  }
  close(): void {}
  receive(msg: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify({ v: 1, ...msg }) });
  }
}

function net(extra: Record<string, unknown> = {}) {
  let t = 0;
  const timers: Array<{ fn: () => void; at: number }> = [];
  const games: any[] = [];
  const n = new WorldNetwork({
    url: "ws://x",
    selfUserId: 1,
    WebSocket: Ws as any,
    now: () => t,
    onGame: (e) => games.push(e),
    setTimer: (fn, ms) => (timers.push({ fn, at: t + ms }), timers.length),
    clearTimer: () => {},
    ...extra,
  });
  const advance = (ms: number) => {
    t += ms;
    for (const x of timers.splice(0).sort((a, b) => a.at - b.at)) {
      if (x.at <= t) x.fn();
      else timers.push(x);
    }
  };
  return { n, ws: () => Ws.all[Ws.all.length - 1]!, games, advance, setT: (v: number) => (t = v) };
}

function live(h: ReturnType<typeof net>): void {
  h.n.connect();
  h.ws().receive({ t: "hello", conn: "me" });
  h.ws().receive({ t: "subscribed", room: "World:0" });
}

test("network: sendGame drops when not live", () => {
  const h = net();
  assert.equal(h.n.sendGame("ab", "tag", [1]), false);
  h.n.connect();
  assert.equal(h.n.sendGame("ab", "tag", [1]), false);
});

test("network: sendGame queues and spaces frames, losing none", () => {
  const h = net();
  live(h);
  const count = () => h.ws().sent.filter((f) => f.t === "world_game").length;
  assert.equal(h.n.sendGame("ab", "tag", [1]), true);
  assert.equal(h.n.sendGame("ab", "seat", [2]), true);
  assert.equal(h.n.sendGame("ab", "answer", [3]), true);
  assert.equal(count(), 1);
  h.advance(GAME_SEND_INTERVAL_MS);
  assert.equal(count(), 2);
  h.advance(GAME_SEND_INTERVAL_MS);
  assert.deepEqual(h.ws().sent.filter((f) => f.t === "world_game").map((f) => f.k), ["tag", "seat", "answer"]);
});

test("network: peer game frames reach onGame", () => {
  const h = net();
  live(h);
  h.ws().receive({ t: "world_game_peer", conn: "o", user: { id: 7, name: "B" }, m: "ab", k: "tag", a: [5] });
  assert.deepEqual(h.games, [{ fromUserId: 7, m: "ab", k: "tag", a: [5] }]);
});

test("network: presentUserIds forgets a peer after 5 s", () => {
  const h = net();
  live(h);
  h.ws().receive({ t: "world_peer", conn: "o", user: { id: 7, name: "B" }, x: 0, y: 1, z: 0, yaw: 0 });
  assert.deepEqual(h.n.presentUserIds(4_000).sort((a, b) => a - b), [1, 7]);
  assert.deepEqual(h.n.presentUserIds(5_001), [1]);
});

function timerHarness() {
  const timers: Array<{ fn: () => void; ms: number; id: number; live: boolean }> = [];
  return {
    timers,
    setTimer: (fn: () => void, ms: number) => {
      const t = { fn, ms, id: timers.length + 1, live: true };
      timers.push(t);
      return t.id;
    },
    clearTimer: (id: unknown) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.live = false;
    },
    pending: () => timers.filter((t) => t.live),
  };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

test("tribunal: stop during an in-flight poll suppresses onState", async () => {
  const h = timerHarness();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const states: TribunalState[] = [];
  const c = new TribunalClient({
    rootDoc: "/",
    fetch: async () => (await gate, reply({ available: true })),
    onState: (s) => states.push(s),
    setTimer: h.setTimer,
    clearTimer: h.clearTimer,
  });
  c.start();
  c.stop();
  release();
  await flush();
  assert.equal(states.length, 0);
  assert.equal(h.pending().length, 0);
});

test("tribunal: stop+start during an in-flight poll leaves exactly one loop", async () => {
  const h = timerHarness();
  const gates: Array<() => void> = [];
  const c = new TribunalClient({
    rootDoc: "/",
    fetch: () => new Promise<Response>((r) => gates.push(() => r(reply({ available: true })))),
    onState: () => {},
    setTimer: h.setTimer,
    clearTimer: h.clearTimer,
  });
  c.start();
  c.stop();
  c.start();
  gates.forEach((g) => g());
  await flush();
  assert.equal(h.pending().length, 1);
});

test("tribunal: cadence is 1000 ms inside the room, 15000 ms elsewhere", async () => {
  const h = timerHarness();
  const c = new TribunalClient({ rootDoc: "/", fetch: async () => reply({ available: true }), onState: () => {}, setTimer: h.setTimer, clearTimer: h.clearTimer, isHidden: () => false });
  c.start();
  await flush();
  assert.equal(h.pending()[0]!.ms, 15_000);
  c.setInside(true);
  await flush();
  assert.equal(h.pending().length, 1);
  assert.equal(h.pending()[0]!.ms, 1_000);
  c.stop();
});

test("tribunal: malformed bodies keep the last state", async () => {
  const bodies: unknown[] = [{ available: true, caps: [1] }, { available: true, match: { players: "x" } }, { available: true, caps: ["a"] }, { available: true, lobby: {} }];
  let i = 0;
  const states: TribunalState[] = [];
  const c = client(async () => reply(bodies[i++]), states);
  const first = await c.poll();
  for (let j = 0; j < 3; j++) assert.equal(await c.poll(), first);
  assert.equal(states.length, 1);
});

test("tribunal: join rejects on a non-OK reply", async () => {
  const c = client(async () => reply({}, false));
  await assert.rejects(c.join());
});

test("network: queued game events survive a reconnect and flush spaced", () => {
  const h = net();
  live(h);
  h.n.sendGame("ab", "tag", [1]);
  h.n.sendGame("ab", "seat", [2]);
  const first = h.ws();
  (first as any).readyState = 3;
  (first as any).onclose?.({ code: 1006 });
  h.advance(GAME_SEND_INTERVAL_MS);
  live(h);
  const second = h.ws();
  assert.notEqual(second, first);
  h.advance(GAME_SEND_INTERVAL_MS);
  assert.deepEqual(second.sent.filter((f) => f.t === "world_game").map((f) => f.k), ["seat"]);
});

test("network: an older server's error on a world_game frame disables games only, never moves", () => {
  const h = net();
  live(h);
  assert.equal(h.n.sendGame("ab", "tag", [1]), true);
  assert.equal(h.n.sendGame("ab", "seat", [2]), true);
  const frame = h.ws().sent.find((f) => f.t === "world_game")!;
  // 1.2.0 does not know world_game: bad_request with the frame's id.
  h.ws().receive({ t: "error", id: frame.id, code: "bad_request", message: "unknown variant world_game" });
  assert.equal(h.n.sendMove(1, 1.65, 1, 0, undefined, true), true, "moves keep flowing");
  assert.equal(h.n.gameRejected, true);
  h.advance(1_000);
  assert.equal(h.ws().sent.filter((f) => f.t === "world_game").length, 1, "the queue is dropped");
  assert.equal(h.n.sendGame("ab", "answer", [3]), false, "further games refused");
  // A new connection (the server may have been upgraded) clears the flag.
  live(h);
  assert.equal(h.n.gameRejected, false);
});

test("network: a forbidden world_game during a stale window keeps the frame queued for the next subscribed", () => {
  const h = net();
  live(h);
  h.n.sendGame("ab", "tag", [1]);
  const ws = h.ws();
  const frame = ws.sent.find((f) => f.t === "world_game")!;
  ws.receive({ t: "error", id: frame.id, code: "forbidden", message: "not subscribed" });
  assert.equal(h.n.sendMove(1, 1.65, 1, 0, undefined, true), true, "moves are not rejected");
  assert.equal(h.n.gameRejected, false);
  h.advance(1_000);
  assert.equal(ws.sent.filter((f) => f.t === "world_game").length, 1, "held until subscribed");
  ws.receive({ t: "subscribed", room: "World:0" });
  h.advance(1_000);
  const games = ws.sent.filter((f) => f.t === "world_game");
  assert.deepEqual(games.map((f) => f.k), ["tag", "tag"], "resent after subscribed");
});

test("network: an error on a world_move frame still stops moves", () => {
  const h = net();
  live(h);
  assert.equal(h.n.sendMove(1, 1.65, 1, 0, undefined, true), true);
  const mv = h.ws().sent.find((f) => f.t === "world_move")!;
  h.ws().receive({ t: "error", id: mv.id, code: "bad_request", message: "unknown variant world_move" });
  assert.equal(h.n.sendMove(2, 1.65, 2, 0, undefined, true), false);
  assert.notEqual(h.n.gameRejected, true);
});

test("tribunal: outside the room, a hidden tab does not poll; entering the room polls at once", async () => {
  const h = timerHarness();
  let hidden = true;
  let fetches = 0;
  const c = new TribunalClient({
    rootDoc: "/",
    fetch: async () => (fetches++, reply({ available: true })),
    onState: () => {},
    setTimer: h.setTimer,
    clearTimer: h.clearTimer,
    isHidden: () => hidden,
  });
  c.start();
  await flush();
  assert.equal(fetches, 0, "hidden and outside: no request");
  h.pending()[0]!.live = false;
  h.timers[h.timers.length - 1]!.fn();
  await flush();
  assert.equal(fetches, 0, "still hidden: no request");
  hidden = false;
  c.setInside(true);
  await flush();
  assert.equal(fetches, 1, "entering the room polls without waiting for the slow timer");
  assert.equal(h.pending().length, 1);
  assert.equal(h.pending()[0]!.ms, 1_000);
  // Inside the room, a hidden tab keeps polling (a match may be running).
  hidden = true;
  h.pending()[0]!.live = false;
  h.timers[h.timers.length - 1]!.fn();
  await flush();
  assert.equal(fetches, 2);
  c.stop();
});

test("tribunal: state asks GLPI to match only while in the lobby (lobby=1)", async () => {
  const urls: string[] = [];
  const c = client(async (u) => (urls.push(u as string), reply({ available: true })));
  await c.poll();
  c.setLobby(true);
  await c.poll();
  c.setLobby(false);
  await c.poll();
  assert.deepEqual(urls, [
    "/glpi/plugins/realtime/ajax/tribunal.php?action=state",
    "/glpi/plugins/realtime/ajax/tribunal.php?action=state&lobby=1",
    "/glpi/plugins/realtime/ajax/tribunal.php?action=state",
  ]);
});

test("tribunal: serverNow follows GLPI's now_ms (midpoint of the round trip)", async () => {
  let local = 10_000;
  const c = new TribunalClient({
    rootDoc: "/",
    now: () => local,
    fetch: async () => {
      local += 200; // 200 ms round trip; the server answered at its 4_000 + 0..200
      return reply({ available: true, now_ms: 4_100 });
    },
    onState: () => {},
  });
  assert.equal(c.serverNow(), 10_000, "no offset before the first reply");
  await c.poll();
  assert.equal(c.serverNow(), 4_100 + 100);
  local += 1_000;
  assert.equal(c.serverNow(), 5_200);
});

test("tribunal: a match whose game is not one of the four is rejected", async () => {
  const m = { id: "0123456789abcdef", seed: 1, referee: 1, starts_at: 1, players: [{ id: 1, name: "A" }], group: { id: 1, name: "G" }, ticket: null };
  const bodies: unknown[] = [{ available: true }, { available: true, match: { ...m, game: "poker" } }, { available: true, match: { ...m, game: "chairs" } }];
  let i = 0;
  const states: TribunalState[] = [];
  const c = client(async () => reply(bodies[i++]), states);
  await c.poll();
  await c.poll();
  assert.equal(states.length, 1, "unknown game dropped");
  await c.poll();
  assert.equal(states.length, 2);
});
