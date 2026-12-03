import assert from "node:assert/strict";
import { test } from "node:test";

import { jitter } from "../src/backoff.ts";
import { INBOX_DEBOUNCE_MS, INBOX_RESYNC_JITTER_MS, InboxController } from "../src/bell.ts";
import { RealtimeClient, REFRESH_JITTER_MS, REGRANT_JITTER_MS } from "../src/client.ts";
import type { InboxApi, InboxList } from "../src/inbox.ts";
import { CLOSE_REVOKED } from "../src/protocol.ts";

class FakeWs {
  static all: FakeWs[] = [];
  sent: Record<string, any>[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  constructor(_url: string) {
    FakeWs.all.push(this);
  }
  send(s: string) {
    this.sent.push(JSON.parse(s));
  }
  close() {}
  serverSays(m: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ v: 1, ...m }) });
  }
  serverCloses(code: number) {
    this.onclose?.({ code });
  }
}

interface FakeTimer {
  id: number;
  fn: () => void;
  ms: number;
  cleared: boolean;
}

function fakeTimers() {
  let nextId = 1;
  const list: FakeTimer[] = [];
  return {
    list,
    active: () => list.filter((t) => !t.cleared),
    setTimeout: (fn: () => void, ms: number) => {
      const entry: FakeTimer = { id: nextId++, fn, ms, cleared: false };
      list.push(entry);
      return entry.id;
    },
    clearTimeout: (h: unknown) => {
      const entry = list.find((t) => t.id === h);
      if (entry) entry.cleared = true;
    },
    fire: (entry: FakeTimer) => {
      if (!entry.cleared) {
        entry.cleared = true;
        entry.fn();
      }
    },
  };
}

const hello = { t: "hello", conn: "c1", user: { id: 2, name: "me" }, ping_interval: 30 };
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const emptyList: InboxList = {
  enabled: true,
  items: [],
  objects: {},
  users: {},
  counts: { all: 0 },
  preferences: { update_message_style: "priority", resolved_closed_style: "separate" },
  can_see_others: false,
};

test("jitter returns a bounded integer in [0, maxMs]", () => {
  assert.equal(jitter(0, () => 0.5), 0);
  assert.equal(jitter(-100, () => 0.5), 0);
  assert.equal(jitter(3_000, () => 0), 0);
  assert.equal(jitter(3_000, () => 0.5), 1_500);
  assert.equal(jitter(3_000, () => 1), 3_000);
  assert.equal(jitter(3_000, () => -0.5), 0);
  assert.equal(jitter(3_000, () => 1.5), 3_000);
});

test("initial connection and subscription are not delayed", () => {
  FakeWs.all = [];
  const timers = fakeTimers();
  const c = new RealtimeClient({
    url: "wss://glpi.test/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    random: () => 0.9,
  });
  c.subscribe("Ticket:1");
  c.start();
  assert.equal(FakeWs.all.length, 1, "connects immediately");
  assert.equal(timers.list.length, 0, "no timer scheduled on initial connect");
  FakeWs.all[0].serverSays(hello);
  assert.deepEqual(
    FakeWs.all[0].sent.map((m) => [m.t, m.room]),
    [["sub", "Ticket:1"]],
    "subscribes immediately after hello",
  );
  c.subscribe("Ticket:2");
  assert.equal(FakeWs.all[0].sent.length, 2, "subsequent interactive subscribe is immediate");
  assert.equal(timers.list.length, 0);
});

test("regrant spreads ajax/grant.php across tabs within [0, REGRANT_JITTER_MS]", async () => {
  const delays: number[] = [];
  for (const r of [0.1, 0.5, 0.9]) {
    FakeWs.all = [];
    const timers = fakeTimers();
    const asked: string[] = [];
    const c = new RealtimeClient({
      url: "wss://glpi.test/ws",
      WebSocket: FakeWs as unknown as typeof WebSocket,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      random: () => r,
      regrant: async (room) => {
        asked.push(room);
      },
    });
    c.subscribe("Ticket:5");
    c.start();
    const ws = FakeWs.all[0];
    ws.serverSays(hello);
    ws.serverSays({ id: ws.sent[0].id, t: "subscribed", room: "Ticket:5" });

    ws.serverSays({ t: "regrant", room: "Ticket:5" });
    await flush();
    assert.deepEqual(asked, [], "does not hit GLPI immediately");
    assert.equal(timers.list.length, 1);
    const delay = timers.list[0].ms;
    assert.ok(delay >= 0 && delay <= REGRANT_JITTER_MS, `delay ${delay} within [0, ${REGRANT_JITTER_MS}]`);
    delays.push(delay);

    timers.fire(timers.list[0]);
    await flush();
    assert.deepEqual(asked, ["Ticket:5"], "calls GLPI once jitter elapses");
    assert.deepEqual(ws.sent.at(-1)?.t, "sub", "re-subscribes after GLPI answers");
  }
  assert.deepEqual(delays, [300, 1_500, 2_700]);
});

test("regrant after reconnect forbidden error is also jittered", async () => {
  FakeWs.all = [];
  const timers = fakeTimers();
  const asked: string[] = [];
  const c = new RealtimeClient({
    url: "wss://glpi.test/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    random: () => 0.4,
    regrant: async (room) => {
      asked.push(room);
    },
  });
  c.subscribe("Ticket:9");
  c.start();
  FakeWs.all[0].serverSays(hello);
  FakeWs.all[0].serverSays({ id: FakeWs.all[0].sent[0].id, t: "subscribed", room: "Ticket:9" });

  // Server restarts and Valkey lost the grant: reconnect gets `forbidden` on `sub`.
  FakeWs.all[0].serverCloses(1012);
  timers.fire(timers.list[0]); // reconnect backoff
  const ws2 = FakeWs.all[1];
  ws2.serverSays(hello);
  ws2.serverSays({ id: ws2.sent[0].id, t: "error", code: "forbidden", message: "" });
  await flush();
  assert.deepEqual(asked, [], "delayed before calling ajax/grant.php");
  const regrantTimer = timers.list.at(-1)!;
  assert.equal(regrantTimer.ms, Math.round(REGRANT_JITTER_MS * 0.4));

  timers.fire(regrantTimer);
  await flush();
  assert.deepEqual(asked, ["Ticket:9"]);
  assert.equal(ws2.sent.at(-1)?.t, "sub");
});

test("regrant jitter is cancelled on stop(), disconnect, or unsubscribe", async () => {
  // 1. stop() clears pending jitter timer and never calls regrant.
  {
    FakeWs.all = [];
    const timers = fakeTimers();
    const asked: string[] = [];
    const c = new RealtimeClient({
      url: "wss://glpi.test/ws",
      WebSocket: FakeWs as unknown as typeof WebSocket,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      random: () => 0.5,
      regrant: async (room) => {
        asked.push(room);
      },
    });
    c.subscribe("Ticket:1");
    c.start();
    const ws = FakeWs.all[0];
    ws.serverSays(hello);
    ws.serverSays({ id: ws.sent[0].id, t: "subscribed", room: "Ticket:1" });
    ws.serverSays({ t: "regrant", room: "Ticket:1" });
    assert.equal(timers.active().length, 1);
    c.stop();
    assert.equal(timers.active().length, 0, "stop() clears pending regrant timer");
    await flush();
    assert.deepEqual(asked, []);
  }

  // 2. unsubscribe() before jitter elapses aborts the GLPI call.
  {
    FakeWs.all = [];
    const timers = fakeTimers();
    const asked: string[] = [];
    const c = new RealtimeClient({
      url: "wss://glpi.test/ws",
      WebSocket: FakeWs as unknown as typeof WebSocket,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      random: () => 0.5,
      regrant: async (room) => {
        asked.push(room);
      },
    });
    c.subscribe("Ticket:1");
    c.start();
    const ws = FakeWs.all[0];
    ws.serverSays(hello);
    ws.serverSays({ id: ws.sent[0].id, t: "subscribed", room: "Ticket:1" });
    ws.serverSays({ t: "regrant", room: "Ticket:1" });
    c.unsubscribe("Ticket:1");
    timers.fire(timers.list[0]);
    await flush();
    assert.deepEqual(asked, [], "does not call ajax/grant.php for unsubscribed room");
  }
});

test("refreshSession spreads ajax/session.php on CLOSE_REVOKED and is cancelled on stop()", async () => {
  const delays: number[] = [];
  for (const r of [0.2, 0.8]) {
    FakeWs.all = [];
    const timers = fakeTimers();
    let calls = 0;
    const c = new RealtimeClient({
      url: "wss://glpi.test/ws",
      WebSocket: FakeWs as unknown as typeof WebSocket,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      random: () => r,
      now: () => 100_000,
      refreshSession: async () => {
        calls++;
        return true;
      },
    });
    c.start();
    FakeWs.all[0].serverSays(hello);
    FakeWs.all[0].serverCloses(CLOSE_REVOKED);
    await flush();
    assert.equal(calls, 0, "does not hit ajax/session.php immediately");
    assert.equal(c.state, "waiting");
    assert.equal(timers.list.length, 1);
    const delay = timers.list[0].ms;
    assert.ok(delay >= 0 && delay <= REFRESH_JITTER_MS);
    delays.push(delay);

    timers.fire(timers.list[0]);
    await flush();
    assert.equal(calls, 1, "calls ajax/session.php after jitter");
    assert.equal(timers.list.length, 2, "schedules reconnect backoff after refresh succeeds");
  }
  assert.deepEqual(delays, [600, 2_400]);

  // stop() while waiting cancels the refresh timer.
  FakeWs.all = [];
  const timers = fakeTimers();
  let calls = 0;
  const c = new RealtimeClient({
    url: "wss://glpi.test/ws",
    WebSocket: FakeWs as unknown as typeof WebSocket,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    random: () => 0.5,
    now: () => 100_000,
    refreshSession: async () => {
      calls++;
      return true;
    },
  });
  c.start();
  FakeWs.all[0].serverSays(hello);
  FakeWs.all[0].serverCloses(CLOSE_REVOKED);
  assert.equal(timers.active().length, 1);
  c.stop();
  assert.equal(timers.active().length, 0);
  await flush();
  assert.equal(calls, 0);
});

test("InboxController: initial load and live notifications are not delayed; resync/reconnect refreshes are spread", async () => {
  const mkApi = () => {
    let loads = 0;
    let acts = 0;
    const api = {
      list: async () => {
        loads++;
        return emptyList;
      },
      act: async () => {
        acts++;
        return emptyList;
      },
    } as unknown as InboxApi;
    return { api, loads: () => loads, acts: () => acts };
  };

  // Initial load and user actions run immediately without scheduling timers.
  {
    const timers = fakeTimers();
    const { api, loads, acts } = mkApi();
    const ctl = new InboxController(api, false, {
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      random: () => 0.9,
    });
    await ctl.load();
    await ctl.act({ action: "read_all" });
    assert.equal(loads(), 1);
    assert.equal(acts(), 1);
    assert.equal(timers.list.length, 0);
  }

  // Live notification uses the normal 250 ms debounce regardless of random().
  {
    const timers = fakeTimers();
    const { api, loads } = mkApi();
    const ctl = new InboxController(api, false, {
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      random: () => 0.9,
    });
    ctl.refresh(true);
    assert.equal(timers.list.length, 1);
    assert.equal(timers.list[0].ms, INBOX_DEBOUNCE_MS);
    timers.fire(timers.list[0]);
    await flush();
    assert.equal(loads(), 1);
  }

  // Recovery spread (resync / hello) distributes delays across [INBOX_DEBOUNCE_MS, INBOX_DEBOUNCE_MS + INBOX_RESYNC_JITTER_MS].
  const spreadDelays: number[] = [];
  for (const r of [0, 0.5, 1]) {
    const timers = fakeTimers();
    const { api, loads } = mkApi();
    const ctl = new InboxController(api, false, {
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      random: () => r,
    });
    ctl.refresh(false, true);
    assert.equal(timers.list.length, 1);
    const ms = timers.list[0].ms;
    assert.ok(ms >= INBOX_DEBOUNCE_MS && ms <= INBOX_DEBOUNCE_MS + INBOX_RESYNC_JITTER_MS);
    spreadDelays.push(ms);
    // A second recovery refresh (e.g. hello then resync) does not reset the pending timer.
    ctl.refresh(false, true);
    assert.equal(timers.list.length, 1);
    timers.fire(timers.list[0]);
    await flush();
    assert.equal(loads(), 1);
  }
  assert.deepEqual(spreadDelays, [250, 2_750, 5_250]);

  // A live notification overrides a pending long recovery spread timer so the user is not delayed.
  {
    const timers = fakeTimers();
    const { api, loads } = mkApi();
    const ctl = new InboxController(api, false, {
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      random: () => 0.8,
    });
    ctl.refresh(false, true);
    assert.equal(timers.list[0].ms, 4_250);
    ctl.refresh(true, false);
    assert.equal(timers.list[0].cleared, true, "long recovery timer cancelled");
    assert.equal(timers.list[1].ms, INBOX_DEBOUNCE_MS, "live notification scheduled at 250 ms");
    // A subsequent resync does not push back the pending live notification.
    ctl.refresh(false, true);
    assert.equal(timers.list.length, 2);
    assert.equal(timers.list[1].cleared, false);
    timers.fire(timers.list[1]);
    await flush();
    assert.equal(loads(), 1);
  }
});
