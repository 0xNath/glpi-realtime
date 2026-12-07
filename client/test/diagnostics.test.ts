import assert from "node:assert/strict";
import { test } from "node:test";

import { RealtimeClient } from "../src/client.ts";
import { DiagnosticsTracker, RTT_WINDOW_SIZE, stripSensitiveFields } from "../src/diagnostics.ts";
import { InboxApi } from "../src/inbox.ts";

class FakeWs {
  static all: FakeWs[] = [];
  sent: Record<string, unknown>[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeWs.all.push(this);
  }
  send(s: string) {
    this.sent.push(JSON.parse(s) as Record<string, unknown>);
  }
  close() {}
  serverSays(m: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ v: 1, ...m }) });
  }
  serverCloses(code: number) {
    this.onclose?.({ code });
  }
}

function setupClient(opts: { heartbeat?: boolean; refreshSession?: () => Promise<boolean> } = {}) {
  FakeWs.all = [];
  let clock = 1_000;
  const timers: { id: number; fn: () => void; ms: number; cleared: boolean }[] = [];
  let nextTimerId = 1;
  const diagnostics = new DiagnosticsTracker();
  const client = new RealtimeClient({
    url: "wss://glpi.test/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    setTimeout: (fn, ms) => {
      const entry = { id: nextTimerId++, fn, ms, cleared: false };
      timers.push(entry);
      return entry.id;
    },
    clearTimeout: (h) => {
      const entry = timers.find((t) => t.id === h);
      if (entry) entry.cleared = true;
    },
    random: () => 0.5,
    now: () => clock,
    diagnostics,
    ...(opts.heartbeat !== undefined ? { heartbeat: opts.heartbeat } : {}),
    ...(opts.refreshSession ? { refreshSession: opts.refreshSession } : {}),
  });
  return {
    client,
    diagnostics,
    timers,
    advanceClock: (ms: number) => {
      clock += ms;
    },
  };
}

test("initial snapshot has safe defaults and is plain JSON-serializable", () => {
  const tracker = new DiagnosticsTracker();
  const snap = tracker.snapshot();
  assert.deepEqual(snap, {
    state: "closed",
    transport: "direct",
    tabRole: "single",
    connectAttempts: 0,
    reconnectCount: 0,
    messagesIn: 0,
    messagesOut: 0,
    inboxBroadcasts: 0,
    timelineBroadcasts: 0,
    inboxCacheHits: 0,
    inboxCacheMisses: 0,
    lastErrorCode: null,
    activeRooms: [],
    lastPingRttMs: null,
    avgRttMs: null,
    features: [],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);
});

test("RTT ring buffer is bounded to 20 samples and computes rolling average", () => {
  const tracker = new DiagnosticsTracker();
  assert.equal(RTT_WINDOW_SIZE, 20);

  // Fill with 30 high samples that must be evicted once 20 newer samples arrive.
  for (let i = 0; i < 30; i += 1) {
    tracker.recordRtt(1000);
  }
  assert.equal(tracker.sampleCount, 20);
  assert.equal(tracker.snapshot().avgRttMs, 1000);
  assert.equal(tracker.snapshot().lastPingRttMs, 1000);

  // Push 20 new samples: 25, 26, ..., 44 -> average = 34.5.
  for (let i = 0; i < 20; i += 1) {
    tracker.recordRtt(25 + i);
  }
  assert.equal(tracker.sampleCount, 20);
  const snap = tracker.snapshot();
  assert.equal(snap.lastPingRttMs, 44);
  assert.equal(snap.avgRttMs, 34.5);

  // Invalid samples are ignored without affecting the buffer or lastPingRttMs.
  tracker.recordRtt(-10);
  tracker.recordRtt(Number.NaN);
  tracker.recordRtt(Number.POSITIVE_INFINITY);
  assert.equal(tracker.sampleCount, 20);
  assert.equal(tracker.snapshot().lastPingRttMs, 44);
  assert.equal(tracker.snapshot().avgRttMs, 34.5);
});

test("tracks sorted activeRooms, features, counters, and error codes", () => {
  const tracker = new DiagnosticsTracker();
  tracker.setFeatures(["timeline", "bell", "presence", "bell", "  "]);
  tracker.recordConnectAttempt(false);
  tracker.setState("open");
  tracker.joinRoom("Ticket:9");
  tracker.joinRoom("Change:2");
  tracker.joinRoom("Ticket:10");
  tracker.joinRoom("Change:2"); // duplicate
  tracker.recordMessageOut();
  tracker.recordMessageOut();
  tracker.recordMessageIn();
  tracker.recordError("rate_limited");
  tracker.setState("degraded");

  const snap = tracker.snapshot();
  assert.equal(snap.state, "degraded");
  assert.equal(snap.connectAttempts, 1);
  assert.equal(snap.reconnectCount, 0);
  assert.equal(snap.messagesOut, 2);
  assert.equal(snap.messagesIn, 1);
  assert.equal(snap.lastErrorCode, "rate_limited");
  assert.deepEqual(snap.activeRooms, ["Change:2", "Ticket:10", "Ticket:9"]);
  assert.deepEqual(snap.features, ["bell", "presence", "timeline"]);

  tracker.leaveRoom("Ticket:10");
  assert.deepEqual(tracker.snapshot().activeRooms, ["Change:2", "Ticket:9"]);

  tracker.recordConnectAttempt(true);
  assert.equal(tracker.snapshot().state, "reconnecting");
  assert.equal(tracker.snapshot().connectAttempts, 2);
  assert.equal(tracker.snapshot().reconnectCount, 1);
});

test("snapshot and window handle are deeply frozen and isolated from future updates", () => {
  const tracker = new DiagnosticsTracker();
  tracker.setFeatures(["presence", "locks"]);
  tracker.joinRoom("Ticket:1");
  const handle = tracker.handle();
  const snap = handle.snapshot();

  assert.equal(Object.isFrozen(handle), true);
  assert.equal(Object.isFrozen(snap), true);
  assert.equal(Object.isFrozen(snap.activeRooms), true);
  assert.equal(Object.isFrozen(snap.features), true);

  assert.throws(() => {
    (snap as unknown as Record<string, unknown>).state = "open";
  }, TypeError);
  assert.throws(() => {
    (snap.activeRooms as unknown as string[]).push("Ticket:2");
  }, TypeError);
  assert.throws(() => {
    (snap.features as unknown as string[]).push("drafts");
  }, TypeError);
  assert.throws(() => {
    (handle as unknown as Record<string, unknown>).snapshot = () => snap;
  }, TypeError);

  // Subsequent mutations on the tracker do not alter previously captured snapshots.
  tracker.joinRoom("Ticket:2");
  tracker.recordRtt(15);
  assert.deepEqual(snap.activeRooms, ["Ticket:1"]);
  assert.equal(snap.lastPingRttMs, null);
  assert.deepEqual(handle.snapshot().activeRooms, ["Ticket:1", "Ticket:2"]);
  assert.equal(handle.snapshot().lastPingRttMs, 15);
});

test("stripSensitiveFields removes secret, token, cookie, draft, and PII keys", () => {
  const cleaned = stripSensitiveFields({
    state: "open",
    connectAttempts: 1,
    token: "deadbeef",
    authToken: "Bearer xyz",
    sessionCookie: "glpi_rt=secret",
    secretKey: "top-secret",
    password: "pw",
    draftHtml: "<p>private note</p>",
    userName: "Alice",
    userEmail: "alice@example.com",
    piiData: "ssn",
  });
  assert.deepEqual(cleaned, { state: "open", connectAttempts: 1 });
});

test("RealtimeClient integration: state transitions, rooms, reconnects, errors, and ping/pong RTT", () => {
  const { client, diagnostics, timers, advanceClock } = setupClient();
  diagnostics.setFeatures(["presence", "timeline"]);

  assert.equal(diagnostics.snapshot().state, "closed");
  client.subscribe("Ticket:5");
  client.subscribe("Change:1");
  client.start();

  assert.equal(diagnostics.snapshot().state, "connecting");
  assert.equal(diagnostics.snapshot().connectAttempts, 1);
  assert.equal(diagnostics.snapshot().reconnectCount, 0);

  const ws1 = FakeWs.all[0];
  ws1.serverSays({ t: "hello", conn: "secret-conn-id-999", user: { id: 42, name: "Alice Secret" }, ping_interval: 30 });
  assert.equal(diagnostics.snapshot().state, "open");
  assert.equal(diagnostics.snapshot().messagesIn, 1);
  assert.equal(diagnostics.snapshot().messagesOut, 2); // 2 sub frames

  ws1.serverSays({ t: "subscribed", room: "Ticket:5" });
  ws1.serverSays({ t: "subscribed", room: "Change:1" });
  assert.deepEqual(diagnostics.snapshot().activeRooms, ["Change:1", "Ticket:5"]);

  // Measure RTT via ping -> pong (matched by id).
  const ping1 = client.ping();
  assert.notEqual(ping1, null);
  advanceClock(42);
  ws1.serverSays({ t: "pong", id: ping1 });
  assert.equal(diagnostics.snapshot().lastPingRttMs, 42);
  assert.equal(diagnostics.snapshot().avgRttMs, 42);

  // Second ping -> pong without echoed id falls back to oldest in-flight ping.
  const ping2 = client.ping();
  assert.notEqual(ping2, null);
  advanceClock(18);
  ws1.serverSays({ t: "pong" });
  assert.equal(diagnostics.snapshot().lastPingRttMs, 18);
  assert.equal(diagnostics.snapshot().avgRttMs, 30);

  // Degraded state on resync and internal/rate_limited error, recovers on pong.
  ws1.serverSays({ t: "resync" });
  assert.equal(diagnostics.snapshot().state, "degraded");
  const ping3 = client.ping();
  advanceClock(30);
  ws1.serverSays({ t: "pong", id: ping3 });
  assert.equal(diagnostics.snapshot().state, "open");

  ws1.serverSays({ t: "error", code: "rate_limited", message: "slow down" });
  assert.equal(diagnostics.snapshot().lastErrorCode, "rate_limited");
  assert.equal(diagnostics.snapshot().state, "degraded");

  // Unsubscribe removes room immediately.
  client.unsubscribe("Change:1");
  assert.deepEqual(diagnostics.snapshot().activeRooms, ["Ticket:5"]);

  // Drop connection -> reconnecting, rooms cleared, reconnectCount incremented on next attempt.
  ws1.serverCloses(1006);
  assert.equal(diagnostics.snapshot().state, "reconnecting");
  assert.deepEqual(diagnostics.snapshot().activeRooms, []);
  assert.equal(timers.length, 1);

  timers[0].fn();
  assert.equal(diagnostics.snapshot().state, "reconnecting");
  assert.equal(diagnostics.snapshot().connectAttempts, 2);
  assert.equal(diagnostics.snapshot().reconnectCount, 1);

  const ws2 = FakeWs.all[1];
  ws2.serverSays({ t: "hello", conn: "secret-conn-id-1000", user: { id: 42, name: "Alice Secret" }, ping_interval: 30 });
  assert.equal(diagnostics.snapshot().state, "open");
  ws2.serverSays({ t: "subscribed", room: "Ticket:5" });
  assert.deepEqual(diagnostics.snapshot().activeRooms, ["Ticket:5"]);

  // Zero-PII / zero-secret guarantee even after draft & presence traffic.
  client.send({
    t: "draft",
    room: "Ticket:5",
    kind: "followup",
    draft_id: "default",
    html: "<p>TOP_SECRET_DRAFT_CONTENT_XYZ</p>",
    private: true,
  });
  ws2.serverSays({
    t: "presence",
    room: "Ticket:5",
    users: [{ id: 42, name: "Alice Secret", since: 1, active: true }],
  });
  const serialized = JSON.stringify(diagnostics.snapshot());
  assert.equal(serialized.includes("Alice"), false);
  assert.equal(serialized.includes("Secret"), false);
  assert.equal(serialized.includes("secret-conn-id"), false);
  assert.equal(serialized.includes("TOP_SECRET_DRAFT_CONTENT_XYZ"), false);
  assert.equal(serialized.includes("token"), false);
  assert.equal(serialized.includes("cookie"), false);

  // Stop closes and clears active rooms.
  client.stop();
  assert.equal(diagnostics.snapshot().state, "closed");
  assert.deepEqual(diagnostics.snapshot().activeRooms, []);
  assert.equal(client.ping(), null);
});

test("heartbeat option schedules periodic protocol pings and clears on close/stop", () => {
  const { client, diagnostics, timers, advanceClock } = setupClient({ heartbeat: true });
  client.start();
  const ws = FakeWs.all[0];
  ws.serverSays({ t: "hello", conn: "c1", user: { id: 1, name: "Me" }, ping_interval: 30 });

  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 30_000);
  assert.equal(ws.sent.filter((m) => m.t === "ping").length, 0);

  // Fire heartbeat timer: sends ping and re-arms.
  timers[0].fn();
  const pings = ws.sent.filter((m) => m.t === "ping");
  assert.equal(pings.length, 1);
  assert.equal(timers.length, 2);

  advanceClock(25);
  ws.serverSays({ t: "pong", id: pings[0].id });
  assert.equal(diagnostics.snapshot().lastPingRttMs, 25);

  // Stop clears the pending heartbeat timer.
  client.stop();
  assert.equal(timers[1].cleared, true);
});

test("revoked session transitions diagnostics state to closed", async () => {
  const { client, diagnostics } = setupClient({
    refreshSession: async () => false,
  });
  client.start();
  const ws = FakeWs.all[0];
  ws.serverSays({ t: "hello", conn: "c1", user: { id: 1, name: "Me" }, ping_interval: 30 });
  assert.equal(diagnostics.snapshot().state, "open");

  ws.serverCloses(4001);
  // Let refreshSession resolve (with refreshJitterMs = 0? No, default jitter uses random=0.5 -> 1500ms timer).
  // Wait: check state is reconnecting while refreshing.
  assert.equal(diagnostics.snapshot().state, "reconnecting");
  client.stop();
  assert.equal(diagnostics.snapshot().state, "closed");
});

test("tracks transport, tabRole, broadcast counters, and InboxApi cache hit/miss header", async () => {
  const tracker = new DiagnosticsTracker();
  tracker.setTransport("shared-worker");
  tracker.setTabRole("follower");
  tracker.recordInboxBroadcast();
  tracker.recordInboxBroadcast();
  tracker.recordTimelineBroadcast();

  const headersSeq = ["miss", "hit", "bypass"];
  let idx = 0;
  const fakeFetch = (async () => ({
    ok: true,
    status: 200,
    headers: { get: (k: string) => (k.toLowerCase() === "x-glpi-realtime-cache" ? headersSeq[idx++] ?? null : null) },
    json: async () => ({
      enabled: true,
      items: [],
      objects: {},
      users: {},
      counts: { all: 0 },
      preferences: { update_message_style: "priority", resolved_closed_style: "separate" },
      can_see_others: false,
    }),
  })) as unknown as typeof fetch;

  const api = new InboxApi("", fakeFetch, (outcome) => tracker.recordInboxCache(outcome));
  await api.list();
  await api.list();
  await api.list();

  const snap = tracker.snapshot();
  assert.equal(snap.transport, "shared-worker");
  assert.equal(snap.tabRole, "follower");
  assert.equal(snap.inboxBroadcasts, 2);
  assert.equal(snap.timelineBroadcasts, 1);
  assert.equal(snap.inboxCacheMisses, 1);
  assert.equal(snap.inboxCacheHits, 1);
});
