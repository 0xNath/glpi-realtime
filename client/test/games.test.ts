import assert from "node:assert/strict";
import { test } from "node:test";

import { ChairsGame, SEAT_RADIUS_M, SEAT_WINDOW_MS } from "../src/world/games/chairs.ts";
import { createGame } from "../src/world/games/index.ts";
import { ANSWER_GRACE_MS, EARLY_PENALTY_MS, MISSING_ANSWER_MS, PhoneGame } from "../src/world/games/phone.ts";
import { IMMUNITY_MS, PotatoGame, TAG_RADIUS_M } from "../src/world/games/potato.ts";
import { currentReferee } from "../src/world/games/referee.ts";
import { mulberry32 } from "../src/world/games/rng.ts";
import { PULL_INTERVAL_MS, RouletteGame } from "../src/world/games/roulette.ts";
import { GAME_DURATION_CAP_MS, type Game, type GameEvent, type GameSetup, type Outgoing, type PlayerPos } from "../src/world/games/types.ts";

const START = 1_000_000;

function setup(players: number[], selfId: number, seed = 42): GameSetup {
  return { matchId: "0123456789abcdef", players, selfId, seed, startsAtMs: START };
}

function pos(entries: [number, number, number][]): Map<number, PlayerPos> {
  return new Map(entries.map(([id, x, z]) => [id, { x, z }]));
}

function assertFrame(o: Outgoing): void {
  assert.ok(o.a.length <= 4);
  for (const n of o.a) assert.ok(Number.isInteger(n) && n >= -1_000_000 && n <= 1_000_000, `bad int ${n}`);
}

/** Runs ticks every 100 ms from `from` to `to` on every game. */
function runTicks(games: Game[], from: number, to: number, positions = new Map<number, PlayerPos>()): void {
  for (let t = from; t <= to; t += 100) for (const g of games) for (const o of g.tick(t, positions)) assertFrame(o);
}

// --- rng / referee --------------------------------------------------------------------

test("mulberry32 is deterministic and in [0, 1)", () => {
  const a = mulberry32(1234);
  const b = mulberry32(1234);
  const c = mulberry32(1235);
  const sa = Array.from({ length: 50 }, a);
  const sb = Array.from({ length: 50 }, b);
  const sc = Array.from({ length: 50 }, c);
  assert.deepEqual(sa, sb);
  assert.notDeepEqual(sa, sc);
  for (const v of sa) assert.ok(v >= 0 && v < 1);
  // Pinned: the algorithm must never change, or clients of two versions would disagree.
  assert.equal(mulberry32(0)(), 0.26642920868471265);
  // Seeds are uint32 from GLPI: the top of the range works.
  const top = mulberry32(0xffffffff)();
  assert.ok(top >= 0 && top < 1);
});

test("currentReferee is the lowest player still present (Review Focus 1)", () => {
  assert.equal(currentReferee([3, 5, 9], [3, 5, 9]), 3);
  assert.equal(currentReferee([3, 5, 9], [9, 5]), 5);
  assert.equal(currentReferee([3, 5, 9], [9, 1, 2]), 9);
  assert.equal(currentReferee([3, 5, 9], []), null);
  assert.equal(currentReferee([3, 5, 9], [4, 7]), null);
});

test("createGame builds each game with its id", () => {
  for (const id of ["potato", "chairs", "phone", "roulette"] as const) {
    const g = createGame(id, setup([1, 2], 1));
    assert.equal(g.id, id);
    assert.equal(g.outcome(), null);
    const h = g.hud(START);
    assert.equal(typeof h.key, "string");
  }
});

// --- potato ---------------------------------------------------------------------------

test("potato: holder and fuse come from the seed, fuse end makes the holder lose", () => {
  const players = [4, 7, 11];
  const r = mulberry32(99);
  const holder = players[Math.floor(r() * 3)];
  const fuse = 20_000 + Math.floor(r() * 20_001);
  const g = new PotatoGame(setup(players, 4, 99));
  assert.equal(g.holder, holder);
  assert.equal(g.fuseEndMs, START + fuse);
  g.tick(START + fuse - 1, new Map());
  assert.equal(g.outcome(), null);
  g.tick(START + fuse, new Map());
  assert.equal(g.outcome(), holder);
});

test("potato: the holder tags a close player; immunity forbids an immediate tag-back", () => {
  // Find a seed where player 1 holds the potato first.
  let seed = 0;
  while (new PotatoGame(setup([1, 2, 3], 1, seed)).holder !== 1) seed++;
  const a = new PotatoGame(setup([1, 2, 3], 1, seed));
  const b = new PotatoGame(setup([1, 2, 3], 2, seed));
  const positions = pos([[1, 0, 0], [2, TAG_RADIUS_M - 0.1, 0], [3, 10, 0]]);
  a.tick(START + 100, positions);
  b.tick(START + 100, positions);
  // Out of range player 3 is not chosen; player 2 (index 1 in players) is.
  const out = a.input("action", START + 200, { x: 0, z: 0 });
  assert.deepEqual(out, { k: "tag", a: [1] });
  assert.equal(a.holder, 2);
  b.receive({ from: 1, ...out! }, START + 250);
  assert.equal(b.holder, 2);
  // A non-holder's tag is ignored.
  a.receive({ from: 3, k: "tag", a: [0] }, START + 300);
  assert.equal(a.holder, 2);
  // Tag-back within the immunity is refused, locally and remotely.
  assert.equal(b.input("action", START + 250 + IMMUNITY_MS - 10, { x: TAG_RADIUS_M - 0.1, z: 0 }), null);
  a.receive({ from: 2, k: "tag", a: [0] }, START + 200 + IMMUNITY_MS - 10);
  assert.equal(a.holder, 2);
  // After it, the tag-back works.
  const back = b.input("action", START + 250 + IMMUNITY_MS + 10, { x: TAG_RADIUS_M - 0.1, z: 0 });
  assert.deepEqual(back, { k: "tag", a: [0] });
  a.receive({ from: 2, ...back! }, START + 300 + IMMUNITY_MS);
  assert.equal(a.holder, 1);
  // Two clients with the same history agree at fuse end.
  runTicks([a, b], START + 2_000, START + 41_000);
  assert.equal(a.outcome(), 1);
  assert.equal(b.outcome(), 1);
});

test("potato: user ids above the frame bound; tags carry the player index", () => {
  const players = [2_000_001, 2_000_002];
  let seed = 0;
  while (new PotatoGame(setup(players, players[0], seed)).holder !== players[0]) seed++;
  const a = new PotatoGame(setup(players, players[0], seed));
  const b = new PotatoGame(setup(players, players[1], seed));
  const positions = pos([[players[0], 0, 0], [players[1], 1, 0]]);
  a.tick(START + 100, positions);
  b.tick(START + 100, positions);
  const out = a.input("action", START + 200, { x: 0, z: 0 })!;
  assertFrame(out);
  assert.deepEqual(out, { k: "tag", a: [1] });
  b.receive({ from: players[0], ...out }, START + 250);
  assert.equal(b.holder, players[1]);
  // Out-of-range indices and raw ids are rejected.
  for (const bad of [-1, 2, players[0]]) {
    a.receive({ from: players[1], k: "tag", a: [bad] }, START + 2_000);
    assert.equal(a.holder, players[1]);
  }
  const back = b.input("action", START + 2_000, { x: 1, z: 0 })!;
  assertFrame(back);
  a.receive({ from: players[1], ...back }, START + 2_050);
  assert.equal(a.holder, players[0]);
});

test("potato: no tag before the start, out of range, or by a non-holder", () => {
  let seed = 0;
  while (new PotatoGame(setup([1, 2], 1, seed)).holder !== 1) seed++;
  const g = new PotatoGame(setup([1, 2], 1, seed));
  g.tick(START - 500, pos([[1, 0, 0], [2, 1, 0]]));
  assert.equal(g.input("action", START - 400, { x: 0, z: 0 }), null);
  g.tick(START + 100, pos([[1, 0, 0], [2, TAG_RADIUS_M + 0.2, 0]]));
  assert.equal(g.input("action", START + 150, { x: 0, z: 0 }), null);
  const other = new PotatoGame(setup([1, 2], 2, seed));
  other.tick(START + 100, pos([[1, 0, 0], [2, 1, 0]]));
  assert.equal(other.input("action", START + 150, { x: 1, z: 0 }), null);
});

// --- chairs ---------------------------------------------------------------------------

function chairsSetup(players: number[], selfId: number, seed = 7): GameSetup {
  const chairs = Array.from({ length: players.length - 1 }, (_, i) => ({ x: i * 3, z: 0 }));
  return { ...setup(players, selfId, seed), chairs };
}

test("chairs: 2 players, 1 chair; first seat wins, the other loses after the window", () => {
  const r = mulberry32(7);
  const music = 8_000 + Math.floor(r() * 7_001);
  const a = new ChairsGame(chairsSetup([1, 2], 1));
  const b = new ChairsGame(chairsSetup([1, 2], 2));
  assert.equal(a.musicStopMs, START + music);
  // While the music plays, standing on the chair sends nothing.
  assert.deepEqual(a.tick(START + 1_000, pos([[1, 0, 0], [2, 5, 5]])), []);
  assert.equal(a.input("action", START + 1_000, { x: 0, z: 0 }), null);
  // Music stops: reaching the chair seats automatically.
  const stop = a.musicStopMs;
  const sent = a.tick(stop + 50, pos([[1, SEAT_RADIUS_M - 0.1, 0], [2, 5, 5]]));
  assert.deepEqual(sent, [{ k: "seat", a: [0] }]);
  // Nothing sent twice.
  assert.deepEqual(a.tick(stop + 100, pos([[1, 0, 0], [2, 5, 5]])), []);
  // b's own late seat on the same chair loses on a's side; b saw a's first.
  b.receive({ from: 1, k: "seat", a: [0] }, stop + 200);
  assert.equal(b.input("action", stop + 300, { x: 0, z: 0 }), null);
  a.receive({ from: 2, k: "seat", a: [0] }, stop + 400);
  assert.equal(a.seatOf(1), 0);
  assert.equal(a.seatOf(2), null);
  runTicks([a, b], stop + 500, stop + SEAT_WINDOW_MS - 100);
  assert.equal(a.outcome(), null);
  runTicks([a, b], stop + SEAT_WINDOW_MS, stop + SEAT_WINDOW_MS);
  assert.equal(a.outcome(), 2);
  assert.equal(b.outcome(), 2);
});

test("chairs: 8 players, 7 chairs; the one left standing loses, double seats ignored", () => {
  const players = [10, 20, 30, 40, 50, 60, 70, 80];
  const games = players.map((id) => new ChairsGame(chairsSetup(players, id)));
  const stop = games[0].musicStopMs;
  const events: GameEvent[] = [
    { from: 10, k: "seat", a: [0] },
    { from: 20, k: "seat", a: [0] }, // taken: ignored
    { from: 20, k: "seat", a: [1] },
    { from: 30, k: "seat", a: [2] },
    { from: 30, k: "seat", a: [3] }, // already seated: ignored
    { from: 40, k: "seat", a: [3] },
    { from: 50, k: "seat", a: [4] },
    { from: 60, k: "seat", a: [5] },
    { from: 99, k: "seat", a: [6] }, // not a player
    { from: 80, k: "seat", a: [7] }, // no such chair
    { from: 80, k: "seat", a: [6] },
  ];
  // Own seats go through input() (the server never echoes them); chair i stands at x = 3i.
  games.forEach((g, gi) =>
    events.forEach((ev, i) => {
      if (ev.from === players[gi]) g.input("action", stop + 100 + i * 10, { x: ev.a[0] * 3, z: 0 });
      else g.receive(ev, stop + 100 + i * 10);
    }),
  );
  runTicks(games, stop + 200, stop + SEAT_WINDOW_MS);
  for (const g of games) assert.equal(g.outcome(), 70);
});

test("chairs: two left standing, the seed draws the loser among them", () => {
  const a = new ChairsGame(chairsSetup([1, 2, 3], 1, 5));
  const b = new ChairsGame(chairsSetup([1, 2, 3], 3, 5));
  a.receive({ from: 2, k: "seat", a: [1] }, a.musicStopMs + 10);
  b.receive({ from: 2, k: "seat", a: [1] }, b.musicStopMs + 10);
  runTicks([a, b], a.musicStopMs, a.musicStopMs + SEAT_WINDOW_MS);
  assert.ok(a.outcome() === 1 || a.outcome() === 3);
  assert.equal(a.outcome(), b.outcome());
});

// --- phone ----------------------------------------------------------------------------

test("phone: ring times from the seed; early penalty and missing answers count", () => {
  const r = mulberry32(3);
  const d = [r(), r(), r()].map((v) => 3_000 + Math.floor(v * 5_001));
  const a = new PhoneGame(setup([1, 2], 1, 3));
  const b = new PhoneGame(setup([1, 2], 2, 3));
  const rings = [START + d[0], START + d[0] + MISSING_ANSWER_MS + d[1], START + d[0] + d[1] + d[2] + 2 * MISSING_ANSWER_MS];
  assert.deepEqual(a.ringAtMs, rings);
  // Round 0: player 1 answers in 400 ms, player 2 in 600 ms.
  const a0 = a.input("action", rings[0] + 400, { x: 0, z: 0 });
  assert.deepEqual(a0, { k: "answer", a: [0, 400] });
  assert.equal(a.input("action", rings[0] + 500, { x: 0, z: 0 }), null); // already answered
  const b0 = b.input("action", rings[0] + 600, { x: 0, z: 0 })!;
  a.receive({ from: 2, ...b0 }, rings[0] + 700);
  b.receive({ from: 1, ...a0! }, rings[0] + 700);
  // Round 1: player 2 presses before the ring (+2 000), then answers in 100 ms.
  const early = b.input("action", rings[1] - 300, { x: 0, z: 0 })!;
  assert.deepEqual(early, { k: "answer", a: [1, -300] });
  assert.equal(b.input("action", rings[1] - 200, { x: 0, z: 0 }), null); // one penalty per round
  const b1 = b.input("action", rings[1] + 100, { x: 0, z: 0 })!;
  const a1 = a.input("action", rings[1] + 900, { x: 0, z: 0 })!;
  for (const ev of [early, b1]) a.receive({ from: 2, ...ev }, rings[1] + 1_000);
  b.receive({ from: 1, ...a1 }, rings[1] + 1_000);
  // Round 2: player 1 never answers (3 000), player 2 answers in 200 ms.
  const b2 = b.input("action", rings[2] + 200, { x: 0, z: 0 })!;
  a.receive({ from: 2, ...b2 }, rings[2] + 300);
  // Totals: 1 → 400 + 900 + 3000 = 4300; 2 → 600 + 2100 + 200 = 2900.
  assert.deepEqual(a.totals(), new Map([[1, 4_300], [2, 2_900]]));
  assert.deepEqual(b.totals(), a.totals());
  runTicks([a, b], rings[2] + 400, rings[2] + MISSING_ANSWER_MS + ANSWER_GRACE_MS - 100);
  assert.equal(a.outcome(), null);
  runTicks([a, b], rings[2] + MISSING_ANSWER_MS + ANSWER_GRACE_MS, rings[2] + MISSING_ANSWER_MS + ANSWER_GRACE_MS);
  assert.equal(a.outcome(), 1);
  assert.equal(b.outcome(), 1);
  assert.equal(EARLY_PENALTY_MS, 2_000);
});

test("phone: the early penalty alone can decide", () => {
  const a = new PhoneGame(setup([1, 2], 1, 8));
  const rings = a.ringAtMs;
  for (let i = 0; i < 3; i++) {
    a.input("action", rings[i] + 500, { x: 0, z: 0 });
    a.receive({ from: 2, k: "answer", a: [i, 400] }, rings[i] + 600);
  }
  a.receive({ from: 2, k: "answer", a: [2, -50] }, rings[2] + 700); // early press after an answer: impossible in order, ignored
  assert.equal(a.totals().get(2), 1_200);
  runTicks([a], rings[2] + 1_000, rings[2] + MISSING_ANSWER_MS + ANSWER_GRACE_MS);
  assert.equal(a.outcome(), 1);
  const b = new PhoneGame(setup([1, 2], 1, 8));
  b.receive({ from: 2, k: "answer", a: [0, -100] }, rings[0] - 100);
  for (let i = 0; i < 3; i++) {
    b.input("action", rings[i] + 500, { x: 0, z: 0 });
    b.receive({ from: 2, k: "answer", a: [i, 400] }, rings[i] + 600);
  }
  runTicks([b], rings[2] + 1_000, rings[2] + MISSING_ANSWER_MS + ANSWER_GRACE_MS);
  assert.equal(b.totals().get(2), 3_200);
  assert.equal(b.outcome(), 2);
});

// --- roulette -------------------------------------------------------------------------

/** Expected loser index (into players) from the rule: first shooter draw, then one bullet per spin. */
function rouletteExpected(seed: number, n: number): { offset: number; loserIndex: number; pulls: number; rounds: number } {
  const r = mulberry32(seed);
  const offset = Math.floor(r() * n);
  let pulls = 0;
  for (let round = 1; ; round++) {
    const bullet = Math.floor(r() * 6);
    if (bullet < n) return { offset, loserIndex: (offset + pulls + bullet) % n, pulls: pulls + bullet + 1, rounds: round };
    pulls += n;
  }
}

test("roulette: idle players pull every 2 s and every client finds the same loser", () => {
  for (const seed of [1, 2, 3, 1234, 0xffffffff]) {
    const players = [5, 6, 7];
    const games = players.map((id) => new RouletteGame(setup(players, id, seed)));
    const exp = rouletteExpected(seed, 3);
    runTicks(games, START, START + exp.pulls * PULL_INTERVAL_MS - 100);
    for (const g of games) assert.equal(g.outcome(), null);
    runTicks(games, START + exp.pulls * PULL_INTERVAL_MS, START + exp.pulls * PULL_INTERVAL_MS);
    for (const g of games) assert.equal(g.outcome(), players[exp.loserIndex]);
  }
});

test("roulette: the e2e's seeds (tribunal.spec.ts) keep their loser with two players", () => {
  // Literal values, not rouletteExpected(): a change of the draw order must fail here
  // before it breaks the end-to-end test that forces these seeds.
  for (const [seed, loser] of [
    [7, 10], // the first player (lowest id) loses at the first pull
    [1, 20], // the second player loses at the first pull
  ] as const) {
    const players = [10, 20];
    const games = players.map((id) => new RouletteGame(setup(players, id, seed)));
    runTicks(games, START, START + PULL_INTERVAL_MS - 100);
    for (const g of games) assert.equal(g.outcome(), null, `seed ${seed}: nobody loses before the first pull`);
    runTicks(games, START + PULL_INTERVAL_MS, START + PULL_INTERVAL_MS);
    for (const g of games) assert.equal(g.outcome(), loser, `seed ${seed}`);
  }
});

test("roulette: the cylinder re-spins when everyone survives a round; E pulls early", () => {
  let seed = 0;
  while (rouletteExpected(seed, 2).rounds < 2) seed++;
  const exp = rouletteExpected(seed, 2);
  // `a` is the first shooter (drawn), `b` the other.
  const first = [1, 2][exp.offset];
  const a = new RouletteGame(setup([1, 2], first, seed));
  const b = new RouletteGame(setup([1, 2], 3 - first, seed));
  assert.equal(a.shooter(), first);
  // The other cannot pull out of turn; the shooter pulls at once.
  assert.equal(b.input("action", START + 10, { x: 0, z: 0 }), null);
  const pull = a.input("action", START + 10, { x: 0, z: 0 })!;
  assert.deepEqual(pull, { k: "spin", a: [0] });
  b.receive({ from: first, ...pull }, START + 120);
  assert.equal(a.pulls, 1);
  assert.equal(b.pulls, 1);
  // A duplicate or stale pull is ignored.
  b.receive({ from: first, k: "spin", a: [0] }, START + 200);
  assert.equal(b.pulls, 1);
  runTicks([a, b], START + 200, START + 2 * exp.pulls * PULL_INTERVAL_MS);
  assert.ok(a.rounds >= 2);
  assert.equal(a.outcome(), [1, 2][exp.loserIndex]);
  assert.equal(b.outcome(), a.outcome());
});

test("cap at 90 s: the next in turn loses when the barrel keeps missing", () => {
  // Need enough surviving rounds of 2 pulls of 2 s to reach the cap.
  const need = Math.ceil(GAME_DURATION_CAP_MS / (2 * PULL_INTERVAL_MS)) + 1;
  let seed = 0;
  while (rouletteExpected(seed, 2).rounds <= need) seed++;
  const a = new RouletteGame(setup([1, 2], 1, seed));
  runTicks([a], START, START + GAME_DURATION_CAP_MS - 100);
  assert.equal(a.outcome(), null);
  a.tick(START + GAME_DURATION_CAP_MS, new Map());
  // 44 pulls happened before the cap (at 2 s .. 88 s); pull 44 is next: players[(offset + 44) % 2].
  assert.equal(a.pulls, 44);
  assert.equal(a.outcome(), [1, 2][(rouletteExpected(seed, 2).offset + 44) % 2]);
});

test("roulette: with 8 players every player can lose (first shooter drawn)", () => {
  const players = [11, 12, 13, 14, 15, 16, 17, 18];
  const losers = new Set<number>();
  for (let seed = 0; seed < 400; seed++) {
    const g = new RouletteGame(setup(players, 11, seed));
    runTicks([g], START, START + 20 * PULL_INTERVAL_MS);
    const exp = rouletteExpected(seed, 8);
    assert.equal(g.outcome(), players[exp.loserIndex]);
    losers.add(g.outcome()!);
  }
  assert.deepEqual([...losers].sort((x, y) => x - y), players);
});

test("cap at 90 s applies to every game", () => {
  for (const id of ["potato", "chairs", "phone"] as const) {
    const g = createGame(id, setup([1, 2], 1, 11));
    g.tick(START + GAME_DURATION_CAP_MS + 5_000, new Map());
    assert.notEqual(g.outcome(), null, id);
  }
});

test("frames received after the outcome change nothing", () => {
  const g = new RouletteGame(setup([1, 2], 1, 3));
  runTicks([g], START, START + 60_000);
  const loser = g.outcome();
  assert.notEqual(loser, null);
  g.receive({ from: 2, k: "spin", a: [g.pulls] }, START + 61_000);
  assert.equal(g.outcome(), loser);
  assert.equal(g.input("action", START + 61_000, { x: 0, z: 0 }), null);
});
