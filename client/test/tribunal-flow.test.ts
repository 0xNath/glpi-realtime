import assert from "node:assert/strict";
import { test } from "node:test";

import { ChairsGame } from "../src/world/games/chairs.ts";
import { GAME_DURATION_CAP_MS } from "../src/world/games/types.ts";
import { RouletteGame } from "../src/world/games/roulette.ts";
import { worldLabels } from "../src/world/i18n.ts";
import { ARENAS, chairPositions } from "../src/world/layout.ts";
import { DIM_MS, DRUM_MS, NO_VERDICT_GRACE_MS, RETURN_MS, TribunalFlow, VERDICT_RETRY_MS } from "../src/world/tribunal-flow.ts";
import { TribunalClient, type AcceptReply, type TribunalMatch, type TribunalState } from "../src/world/tribunal.ts";

const EN = worldLabels("en");
const FR = worldLabels("fr");
const START = 2_000_000_000_000;
const MATCH_ID = "0123456789abcdef";
const HOME = { x: 0, z: 22.2, yaw: Math.PI };

interface Harness {
  flow: TribunalFlow;
  calls: { join: number; leave: number; verdicts: [string, number, number[]][]; accepts: string[]; inside: boolean[]; lobby: boolean[] };
  sent: [string, string, number[]][];
  teleports: [number, number, number][];
  celebrations: number;
  present: number[];
  clock: { now: number };
  verdictFails: { count: number };
  net: { gameRejected: boolean };
  acceptReply: { value: AcceptReply };
  /** While set, join() waits for it: lets a state arrive before GLPI has the user in its lobby. */
  joinGate: { wait: Promise<void> | null };
}

function harness(selfId: number): Harness {
  const h = {} as Harness;
  h.calls = { join: 0, leave: 0, verdicts: [], accepts: [], inside: [], lobby: [] };
  h.net = { gameRejected: false };
  h.sent = [];
  h.teleports = [];
  h.celebrations = 0;
  h.present = [selfId];
  h.clock = { now: START - 10_000 };
  h.verdictFails = { count: 0 };
  h.joinGate = { wait: null };
  h.acceptReply = { value: { ok: true, outcome: "assigned", url: "/front/ticket.form.php?id=7" } };
  h.flow = new TribunalFlow({
    selfId,
    tribunal: {
      join: async () => {
        h.calls.join++;
        if (h.joinGate.wait) await h.joinGate.wait;
      },
      leave: async () => {
        h.calls.leave++;
      },
      verdict: async (m: string, loser: number, absent: number[]) => {
        h.calls.verdicts.push([m, loser, absent]);
        if (h.verdictFails.count > 0) {
          h.verdictFails.count--;
          throw new Error("tribunal 500");
        }
      },
      accept: async (m: string) => (h.calls.accepts.push(m), h.acceptReply.value),
      setInside: (b: boolean) => void h.calls.inside.push(b),
      setLobby: (b: boolean) => void h.calls.lobby.push(b),
    },
    net: {
      sendGame: (m: string, k: string, a: number[]) => (h.sent.push([m, k, a]), true),
      presentUserIds: () => h.present,
      get gameRejected() {
        return h.net.gameRejected;
      },
    },
    teleport: (x, z, yaw) => void h.teleports.push([x, z, yaw]),
    now: () => h.clock.now,
    labels: EN,
    home: HOME,
    onCelebrate: () => {
      h.celebrations++;
    },
  });
  return h;
}

function match(over: Partial<TribunalMatch> = {}): TribunalMatch {
  return {
    id: MATCH_ID,
    game: "potato",
    seed: 42,
    players: [
      { id: 3, name: "Carol" },
      { id: 1, name: "Alice" },
      { id: 2, name: "Bob" },
    ],
    referee: 1,
    group: { id: 5, name: "Support" },
    starts_at: START,
    ticket: { id: 7, name: "Printer on fire", ttr: Math.floor((START - 3 * 3_600_000) / 1000), url: "/front/ticket.form.php?id=7" },
    ...over,
  };
}

function state(over: Partial<TribunalState> = {}): TribunalState {
  return { available: true, lobby: [], starts_in_ms: null, match: null, verdict: null, accepted: false, caps: [], ...over };
}

const flush = () => new Promise<void>((r) => setImmediate(r));

/** In the room, consented, match received and started (teleported, playing). */
async function playing(h: Harness, m = match()): Promise<void> {
  h.flow.enterRoom();
  await h.flow.consent();
  h.flow.onState(state({ match: m }));
  h.clock.now = m.starts_at;
  h.flow.tick(h.clock.now, new Map());
}

test("flow: entering shows consent, leaving hides it, consent joins and polls fast", async () => {
  const h = harness(1);
  assert.equal(h.flow.view().phase, "outside");
  h.flow.enterRoom();
  assert.equal(h.flow.view().phase, "consent");
  h.flow.leaveRoom();
  assert.equal(h.flow.view().phase, "outside");
  assert.equal(h.calls.join, 0);

  h.flow.enterRoom();
  await h.flow.consent();
  assert.equal(h.calls.join, 1);
  assert.equal(h.flow.view().phase, "lobby");
  assert.equal(h.calls.inside.at(-1), true);
  h.flow.onState(state({ lobby: [{ id: 1, name: "Alice" }, { id: 2, name: "Bob" }], starts_in_ms: 4_200 }));
  assert.deepEqual(h.flow.view().lobbyNames, ["Alice", "Bob"]);
  assert.equal(h.flow.view().countdownS, 5);

  h.flow.leaveRoom();
  await flush();
  assert.equal(h.calls.leave, 1);
  assert.equal(h.flow.view().phase, "outside");
});

test("flow: a failed join goes back to the consent prompt with an error", async () => {
  const h = harness(1);
  const flow = new TribunalFlow({
    selfId: 1,
    tribunal: {
      join: async () => {
        throw new Error("tribunal 500");
      },
      leave: async () => undefined,
      verdict: async () => undefined,
      accept: async () => ({ ok: false }),
      setInside: () => undefined,
      setLobby: () => undefined,
    },
    net: { sendGame: () => true, presentUserIds: () => [1], gameRejected: false },
    teleport: () => undefined,
    now: () => h.clock.now,
    labels: EN,
  });
  flow.enterRoom();
  await flow.consent();
  assert.equal(flow.view().phase, "consent");
  assert.equal(flow.view().error, EN.tribunal.joinFailed);
});

test("flow: available false closes the room's door, availability reopens it", () => {
  const h = harness(1);
  h.flow.enterRoom();
  h.flow.onState({ available: false });
  assert.equal(h.flow.view().phase, "closed");
  h.flow.leaveRoom();
  assert.equal(h.flow.view().phase, "outside");
  h.flow.enterRoom();
  assert.equal(h.flow.view().phase, "closed");
  h.flow.onState(state());
  assert.equal(h.flow.view().phase, "consent");
});

test("flow: a match counts down in the room, then teleports to the arena spawn at starts_at", async () => {
  const h = harness(2);
  h.flow.enterRoom();
  await h.flow.consent();
  h.flow.onState(state({ match: match() }));
  assert.equal(h.flow.view().phase, "countdown");
  assert.equal(h.flow.view().game, "potato");
  assert.equal(h.flow.view().countdownS, 10);
  h.flow.tick(START - 1, new Map());
  assert.deepEqual(h.teleports, []);
  h.clock.now = START;
  h.flow.tick(START, new Map());
  // Players sorted by id: [1, 2, 3]; self (2) is index 1 of 3.
  const sp = ARENAS.potato.spawn(1, 3);
  assert.deepEqual(h.teleports, [[sp.x, sp.z, sp.yaw]]);
  assert.equal(h.flow.view().phase, "playing");
  assert.equal(h.flow.view().gameTitle, EN.tribunal.games.potato.title);
  assert.ok(h.flow.view().hud);
  // Leaving the room (the arena is outside it) does not abandon the match.
  h.flow.leaveRoom();
  assert.equal(h.flow.view().phase, "playing");
  assert.equal(h.calls.leave, 0);
});

test("flow: a match found in the state is ignored unless this tab consented", () => {
  const h = harness(1);
  h.flow.onState(state({ match: match() }));
  assert.equal(h.flow.view().phase, "outside");
  h.flow.enterRoom();
  h.flow.onState(state({ match: match() }));
  assert.equal(h.flow.view().phase, "consent");
});

test("flow: only the referee posts the verdict, once, with the absent players", async () => {
  const h = harness(1);
  h.present = [1, 3];
  await playing(h);
  h.clock.now = START + GAME_DURATION_CAP_MS;
  h.flow.tick(h.clock.now, new Map());
  await flush();
  h.clock.now += 5_000;
  h.flow.tick(h.clock.now, new Map());
  await flush();
  assert.equal(h.calls.verdicts.length, 1);
  const [m, loser, absent] = h.calls.verdicts[0]!;
  assert.equal(m, MATCH_ID);
  assert.ok([1, 2, 3].includes(loser));
  assert.deepEqual(absent, [2]);
});

test("flow: a non-referee never posts the verdict", async () => {
  const h = harness(2);
  h.present = [1, 2, 3];
  await playing(h);
  h.clock.now = START + GAME_DURATION_CAP_MS;
  h.flow.tick(h.clock.now, new Map());
  await flush();
  assert.equal(h.calls.verdicts.length, 0);
});

test("flow: the successor posts once the referee is gone", async () => {
  const h = harness(2);
  h.present = [1, 2, 3];
  await playing(h);
  h.clock.now = START + GAME_DURATION_CAP_MS;
  h.flow.tick(h.clock.now, new Map());
  await flush();
  assert.equal(h.calls.verdicts.length, 0);
  h.present = [2, 3];
  h.clock.now += 100;
  h.flow.tick(h.clock.now, new Map());
  await flush();
  assert.equal(h.calls.verdicts.length, 1);
  assert.deepEqual(h.calls.verdicts[0]![2], [1]);
});

test("flow: a rejected verdict is retried on a later tick", async () => {
  const h = harness(1);
  h.verdictFails.count = 1;
  await playing(h);
  h.clock.now = START + GAME_DURATION_CAP_MS;
  h.flow.tick(h.clock.now, new Map());
  await flush();
  assert.equal(h.calls.verdicts.length, 1);
  h.clock.now += 10;
  h.flow.tick(h.clock.now, new Map());
  await flush();
  assert.equal(h.calls.verdicts.length, 1, "spaced retries");
  h.clock.now += VERDICT_RETRY_MS;
  h.flow.tick(h.clock.now, new Map());
  await flush();
  assert.equal(h.calls.verdicts.length, 2);
  h.clock.now += VERDICT_RETRY_MS;
  h.flow.tick(h.clock.now, new Map());
  await flush();
  assert.equal(h.calls.verdicts.length, 2, "posted once it succeeded");
});

test("flow: action sends the game's frame for the current match", async () => {
  const m = match({ game: "roulette", seed: 7 });
  const shooter = new RouletteGame({ matchId: MATCH_ID, players: [1, 2, 3], selfId: 1, seed: 7, startsAtMs: START }).shooter();
  const h = harness(shooter);
  await playing(h, m);
  assert.equal(h.flow.action(), true);
  assert.deepEqual(h.sent, [[MATCH_ID, "spin", [0]]]);
  // Outside a match, E is not the flow's.
  const idle = harness(1);
  assert.equal(idle.flow.action(), false);
});

test("flow: GLPI's verdict drives the staging; the loser's view differs from the others'", async () => {
  const loser = harness(2);
  const other = harness(3);
  for (const h of [loser, other]) {
    await playing(h);
    h.clock.now = START + 20_000;
    h.flow.onState(state({ match: match(), verdict: { loser: 2 } }));
  }
  const lv = loser.flow.view();
  assert.equal(lv.phase, "verdict");
  assert.equal(lv.verdict?.isSelf, true);
  assert.equal(lv.verdict?.loserId, 2);
  assert.equal(lv.verdict?.ticketLabel, "#7 — Printer on fire");
  assert.equal(lv.verdict?.overdue, EN.tribunal.overdueBy(3 * 3_600_000 + 20_000));
  assert.equal(lv.verdict?.headline, EN.tribunal.sentencedSelf);
  assert.equal(lv.verdict?.canClose, false);
  const ov = other.flow.view();
  assert.equal(ov.verdict?.isSelf, false);
  assert.equal(ov.verdict?.loserName, "Bob");
  assert.equal(ov.verdict?.headline, EN.tribunal.sentenced("Bob"));
  assert.equal(ov.verdict?.canAccept, false);
  assert.equal(ov.verdict?.canClose, true);

  // Timeline: lights down, drum roll, reveal (others celebrate once), then home.
  for (const h of [loser, other]) {
    assert.equal(h.flow.view().verdict?.stage, "dim");
    h.clock.now += DIM_MS;
    h.flow.tick(h.clock.now, new Map());
    assert.equal(h.flow.view().verdict?.stage, "drum");
    h.clock.now += DRUM_MS;
    h.flow.tick(h.clock.now, new Map());
    h.flow.tick(h.clock.now + 50, new Map());
    assert.equal(h.flow.view().verdict?.stage, "reveal");
  }
  assert.equal(loser.celebrations, 0);
  assert.equal(other.celebrations, 1);
  assert.equal(loser.flow.view().verdict?.canAccept, true);

  for (const h of [loser, other]) {
    h.teleports.length = 0;
    h.clock.now = START + 20_000 + RETURN_MS;
    h.flow.tick(h.clock.now, new Map());
    assert.deepEqual(h.teleports, [[HOME.x, HOME.z, HOME.yaw]]);
    assert.equal(h.flow.view().phase, "done");
  }
  // The loser keeps the verdict (and the button) after the return, and may now close it.
  assert.equal(loser.flow.view().verdict?.canClose, true);
  assert.equal(other.flow.view().verdict, null);
  loser.flow.closeVerdict();
  assert.equal(loser.flow.view().verdict, null);
});

test("flow: a classified ticket shows its number only; no ticket acquits everyone", async () => {
  const h = harness(1);
  const classified = match();
  classified.ticket!.name = null;
  await playing(h, classified);
  h.flow.onState(state({ match: classified, verdict: { loser: 1 } }));
  assert.equal(h.flow.view().verdict?.ticketLabel, EN.tribunal.classified(7));

  const g = harness(1);
  await playing(g, match({ ticket: null }));
  g.flow.onState(state({ match: match({ ticket: null }), verdict: { loser: 1 } }));
  assert.equal(g.flow.view().verdict?.ticketLabel, EN.tribunal.acquittedAll);
  assert.equal(g.flow.view().verdict?.overdue, "");
});

test("flow: accepting the mission shows the outcome's text", async () => {
  const cases: [AcceptReply, string][] = [
    [{ ok: true, outcome: "assigned", url: "/front/ticket.form.php?id=7" }, EN.tribunal.assigned],
    [{ ok: true, outcome: "open_only", url: "/front/ticket.form.php?id=7" }, EN.tribunal.openOnly],
    [{ ok: true, outcome: "acquitted", url: "" }, EN.tribunal.acquitted],
    [{ ok: true, outcome: "no_jurisdiction", url: "/front/ticket.form.php?id=7" }, EN.tribunal.noJurisdiction],
    [{ ok: false }, EN.tribunal.acceptFailed],
  ];
  for (const [reply, text] of cases) {
    const h = harness(1);
    h.acceptReply.value = reply;
    await playing(h);
    h.flow.onState(state({ match: match(), verdict: { loser: 1 } }));
    h.clock.now += DIM_MS + DRUM_MS;
    const got = await h.flow.acceptMission();
    assert.deepEqual(got, reply);
    assert.deepEqual(h.calls.accepts, [MATCH_ID]);
    const v = h.flow.view();
    assert.equal(v.acceptOutcome?.text, text);
    const opens = reply.ok && (reply.outcome === "assigned" || reply.outcome === "open_only");
    assert.equal(v.acceptOutcome?.openUrl, opens ? "/front/ticket.form.php?id=7" : null);
    // The button stays only for a retry after a failure.
    assert.equal(v.verdict?.canAccept, !reply.ok);
  }
});

test("flow: a non-loser cannot accept", async () => {
  const h = harness(3);
  await playing(h);
  h.flow.onState(state({ match: match(), verdict: { loser: 1 } }));
  assert.deepEqual(await h.flow.acceptMission(), { ok: false });
  assert.deepEqual(h.calls.accepts, []);
});

test("flow: a finished match is not replayed; consenting again waits for a new one", async () => {
  const h = harness(1);
  await playing(h);
  h.flow.onState(state({ match: match(), verdict: { loser: 2 } }));
  h.clock.now += RETURN_MS;
  h.flow.tick(h.clock.now, new Map());
  assert.equal(h.flow.view().phase, "done");
  h.flow.enterRoom();
  assert.equal(h.flow.view().phase, "done");
  h.flow.lectern();
  assert.equal(h.flow.view().phase, "consent");
  await h.flow.consent();
  h.flow.onState(state({ match: match(), verdict: { loser: 2 } }));
  assert.equal(h.flow.view().phase, "lobby");
  h.flow.onState(state({ match: match({ id: "fedcba9876543210", starts_at: h.clock.now + 3_000 }) }));
  assert.equal(h.flow.view().phase, "countdown");
});

test("flow: caps from the state are exposed for the renderer", () => {
  const h = harness(1);
  h.flow.onState(state({ caps: [4, 9] }));
  assert.deepEqual(h.flow.view().caps, [4, 9]);
});

// --- review round 1 -------------------------------------------------------------------

test("flow: a fresh flow never replays a match that already has a verdict", async () => {
  for (const loser of [1, 2]) {
    const h = harness(1);
    h.flow.enterRoom();
    await h.flow.consent();
    h.clock.now = START + 30_000;
    h.flow.onState(state({ match: match(), verdict: { loser } }));
    for (const dt of [0, GAME_DURATION_CAP_MS, GAME_DURATION_CAP_MS + NO_VERDICT_GRACE_MS]) h.flow.tick(START + dt, new Map());
    await flush();
    assert.deepEqual(h.teleports, [], `loser ${loser}: no teleport`);
    assert.deepEqual(h.calls.verdicts, [], `loser ${loser}: no verdict post`);
    assert.equal(h.flow.view().phase, "consent", `loser ${loser}: not stuck in the lobby`);
    // The loser may still accept the existing verdict; the others see nothing.
    assert.equal(h.flow.view().verdict?.canAccept ?? false, loser === 1);
  }
});

test("flow: consenting again within the match's lifetime waits in the lobby while join is pending", async () => {
  // The previous match (already judged) is still in GLPI's state until join() replaces it:
  // a poll answered before join must not send the player back to the consent prompt.
  const h = harness(1);
  let release!: () => void;
  h.joinGate.wait = new Promise<void>((r) => (release = r));
  h.flow.enterRoom();
  const consenting = h.flow.consent();
  h.clock.now = START + 60_000;
  h.flow.onState(state({ match: match(), verdict: { loser: 2 } }));
  assert.equal(h.flow.view().phase, "lobby", "still waiting in the lobby");
  release();
  await consenting;
  h.flow.onState(state({ lobby: [{ id: 1, name: "Alice" }] }));
  assert.equal(h.flow.view().phase, "lobby", "still in the lobby once GLPI has the user");
  assert.deepEqual(h.teleports, []);
});

test("flow: a judged match in the state is ignored while GLPI lists the user in its lobby", async () => {
  const h = harness(1);
  h.flow.enterRoom();
  await h.flow.consent();
  h.clock.now = START + 60_000;
  h.flow.onState(state({ lobby: [{ id: 1, name: "Alice" }], match: match(), verdict: { loser: 2 } }));
  assert.equal(h.flow.view().phase, "lobby", "a leftover match does not pull the user out of the lobby");
  assert.deepEqual(h.teleports, []);
  assert.deepEqual(h.calls.verdicts, []);
});

test("flow: a fresh flow never joins a match that started more than 2 s ago", async () => {
  const h = harness(1);
  h.flow.enterRoom();
  await h.flow.consent();
  h.clock.now = START + 10_000;
  h.flow.onState(state({ match: match() }));
  assert.equal(h.flow.view().phase, "consent", "not stuck in the lobby");
  h.clock.now = START + GAME_DURATION_CAP_MS;
  h.flow.tick(h.clock.now, new Map());
  await flush();
  assert.deepEqual(h.teleports, []);
  assert.deepEqual(h.calls.verdicts, []);
});

/** The loser, back home after the staging (phase done). */
async function sentencedAndHome(): Promise<Harness> {
  const h = harness(1);
  await playing(h);
  h.flow.onState(state({ match: match(), verdict: { loser: 1 } }));
  h.clock.now += RETURN_MS;
  h.flow.tick(h.clock.now, new Map());
  assert.equal(h.flow.view().phase, "done");
  return h;
}

test("flow: the loser keeps the accept button after walking out of the room", async () => {
  const h = await sentencedAndHome();
  h.flow.leaveRoom();
  assert.equal(h.flow.view().phase, "outside");
  assert.equal(h.flow.view().verdict?.canAccept, true);
  h.flow.onState(state({ match: match(), verdict: { loser: 1 } }));
  assert.equal(h.flow.view().verdict?.canAccept, true);
  await h.flow.acceptMission();
  assert.deepEqual(h.calls.accepts, [MATCH_ID]);
});

test("flow: the lectern does not close a pending accept; closing hides it until the lectern", async () => {
  const h = await sentencedAndHome();
  h.flow.lectern();
  assert.equal(h.flow.view().phase, "consent");
  assert.equal(h.flow.view().verdict?.canAccept, true);
  h.flow.closeVerdict();
  assert.equal(h.flow.view().verdict, null);
  h.flow.dismiss();
  h.flow.lectern();
  assert.equal(h.flow.view().verdict?.canAccept, true);
});

test("flow: the pending accept ends when the match leaves the state, or once answered", async () => {
  const gone = await sentencedAndHome();
  gone.flow.onState(state({ match: null }));
  assert.equal(gone.flow.view().verdict, null);

  const answered = await sentencedAndHome();
  answered.acceptReply.value = { ok: true, outcome: "open_only", url: "/front/ticket.form.php?id=7" };
  await answered.flow.acceptMission();
  assert.equal(answered.flow.view().verdict?.canAccept, false);
  assert.equal(answered.flow.view().acceptOutcome?.text, EN.tribunal.openOnly);
  answered.flow.closeVerdict();
  // open_only leaves state.accepted false: the verdict must not pop up again.
  answered.flow.onState(state({ match: match(), verdict: { loser: 1 }, accepted: false }));
  assert.equal(answered.flow.view().verdict, null);
});

test("flow: the chairs game gets chairPositions(n - 1)", async () => {
  const m = match({ game: "chairs" });
  const h = harness(1);
  await playing(h, m);
  const stop = new ChairsGame({ matchId: MATCH_ID, players: [1, 2, 3], selfId: 1, seed: 42, startsAtMs: START }).musicStopMs;
  const chair = chairPositions(2)[1]!;
  h.clock.now = stop;
  h.flow.tick(stop, new Map([[1, chair]]));
  assert.deepEqual(h.sent, [[MATCH_ID, "seat", [1]]]);
});

test("flow: without a verdict, players go home after the cap and the grace", async () => {
  const h = harness(2);
  h.present = [1, 2];
  await playing(h);
  h.teleports.length = 0;
  h.clock.now = START + GAME_DURATION_CAP_MS + NO_VERDICT_GRACE_MS - 1;
  h.flow.tick(h.clock.now, new Map());
  assert.equal(h.flow.view().phase, "playing");
  h.clock.now += 1;
  h.flow.tick(h.clock.now, new Map());
  assert.deepEqual(h.teleports, [[HOME.x, HOME.z, HOME.yaw]]);
  assert.equal(h.flow.view().phase, "done");
  assert.deepEqual(h.calls.verdicts, []);
});

// --- final review -----------------------------------------------------------------------

test("flow: with game frames refused (older server) the flow says so and posts no verdict", async () => {
  const h = harness(1);
  await playing(h);
  h.net.gameRejected = true;
  assert.equal(h.flow.view().error, EN.tribunal.needsNewerServer);
  h.clock.now = START + GAME_DURATION_CAP_MS;
  h.flow.tick(h.clock.now, new Map());
  await flush();
  h.clock.now += 5_000;
  h.flow.tick(h.clock.now, new Map());
  await flush();
  assert.deepEqual(h.calls.verdicts, []);
  assert.equal(FR.tribunal.needsNewerServer !== EN.tribunal.needsNewerServer, true);
});

test("flow: a client clock 5 s ahead of the server still plays a fresh match (server time)", async () => {
  const serverNow = START - 1_000;
  let local = serverNow + 5_000;
  const body = { ...state({ match: match({ starts_at: serverNow + 2_000 }) }), now_ms: serverNow };
  let flow!: TribunalFlow;
  const client = new TribunalClient({
    rootDoc: "/",
    now: () => local,
    fetch: async () => ({ ok: true, status: 200, json: async () => body }) as Response,
    onState: (s) => flow.onState(s),
  });
  flow = new TribunalFlow({
    selfId: 1,
    tribunal: client,
    net: { sendGame: () => true, presentUserIds: () => [1], gameRejected: false },
    teleport: () => undefined,
    now: () => client.serverNow(),
    labels: EN,
  });
  flow.enterRoom();
  await flow.consent().catch(() => undefined);
  await client.poll();
  assert.equal(Math.round(client.serverNow() - serverNow), 0);
  assert.equal(flow.view().phase, "countdown");
  assert.equal(flow.view().countdownS, 2);
  local += 3_000;
  flow.tick(client.serverNow(), new Map());
  assert.equal(flow.view().phase, "playing");
  client.stop();
});

test("flow: the lobby flag follows the lobby phase only", async () => {
  const h = harness(1);
  h.flow.enterRoom();
  assert.equal(h.calls.lobby.at(-1) ?? false, false);
  await h.flow.consent();
  assert.equal(h.calls.lobby.at(-1), true);
  h.flow.onState(state({ match: match() }));
  assert.equal(h.flow.view().phase, "countdown");
  assert.equal(h.calls.lobby.at(-1), false);
});

test("flow: a ticket without ttr (unreadable) shows no overdue line", async () => {
  const h = harness(1);
  const m = match({ ticket: { id: 7, name: null, ttr: null, url: "" } });
  await playing(h, m);
  h.flow.onState(state({ match: m, verdict: { loser: 1 } }));
  assert.equal(h.flow.view().verdict?.ticketLabel, EN.tribunal.classified(7));
  assert.equal(h.flow.view().verdict?.overdue, "");
});

test("flow: the consent text follows assign_enabled", () => {
  const h = harness(1);
  h.flow.enterRoom();
  h.flow.onState(state({ assign_enabled: false }));
  assert.equal(h.flow.view().consentText, EN.tribunal.consentTextOpenOnly);
  assert.doesNotMatch(EN.tribunal.consentTextOpenOnly, /inherit/);
  assert.doesNotMatch(FR.tribunal.consentTextOpenOnly, /hérite/);
  h.flow.onState(state({ assign_enabled: true }));
  assert.equal(h.flow.view().consentText, EN.tribunal.consentText);
});
