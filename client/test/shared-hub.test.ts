import assert from "node:assert/strict";
import { test } from "node:test";
import { EditorState } from "../src/editor.ts";
import type { Holder } from "../src/protocol.ts";
import { type PortLike, SharedHub, type UpstreamSocket, type WorkerToPort } from "../src/shared-hub.ts";
import { createWebSocketFactory, type TransportKind } from "../src/transport.ts";

class FakeUpstream implements UpstreamSocket {
  static all: FakeUpstream[] = [];
  readonly url: string;
  readonly sent: Record<string, unknown>[] = [];
  closed = false;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeUpstream.all.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000): void {
    this.closed = true;
    this.onclose?.({ code });
  }

  serverSays(msg: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify({ v: 1, ...msg }) });
  }
}

function makePort(hub: SharedHub) {
  const received: WorkerToPort[] = [];
  const messages: Record<string, unknown>[] = [];
  const port: PortLike = {
    postMessage(raw: unknown) {
      const m = raw as WorkerToPort;
      received.push(m);
      if (m.type === "message") messages.push(JSON.parse(m.text) as Record<string, unknown>);
    },
  };
  const id = hub.attach(port);
  return {
    id,
    received,
    messages,
    open: (url = "wss://glpi.test/ws") => hub.fromPort(id, { type: "open", url }),
    send: (msg: Record<string, unknown>) => hub.fromPort(id, { type: "send", text: JSON.stringify({ v: 1, ...msg }) }),
    close: () => hub.fromPort(id, { type: "close" }),
  };
}

test("SharedHub multiplexes two tabs over one upstream WebSocket with virtual conn IDs and refcounted rooms", () => {
  FakeUpstream.all = [];
  const hub = new SharedHub((url) => new FakeUpstream(url));

  const p1 = makePort(hub);
  const p2 = makePort(hub);
  p1.open();
  p2.open();

  assert.equal(FakeUpstream.all.length, 1, "only one upstream WebSocket opened for two tabs");
  const ws = FakeUpstream.all[0]!;

  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-1", ping_interval: 30, lock_ttl: 30 });
  assert.equal(p1.messages[0]?.conn, "srv-1:p1", "tab 1 receives isolated virtual conn");
  assert.equal(p2.messages[0]?.conn, "srv-1:p2", "tab 2 receives isolated virtual conn");

  // Tab 1 subscribes -> upstream sub
  p1.send({ id: 10, t: "sub", room: "Ticket:42" });
  assert.equal(ws.sent.filter((m) => m.t === "sub").length, 1);
  const subWireId = ws.sent[0]!.id as number;
  ws.serverSays({ id: subWireId, t: "subscribed", room: "Ticket:42" });
  ws.serverSays({ t: "presence", room: "Ticket:42", users: [{ id: 7, name: "Alice", since: 1, active: true }] });
  assert.equal(p1.messages.at(-2)?.t, "subscribed");
  assert.equal(p1.messages.at(-2)?.id, 10, "original client request ID preserved");

  // Tab 2 subscribes to same room -> zero upstream sub, instant cached replay
  p2.send({ id: 20, t: "sub", room: "Ticket:42" });
  assert.equal(ws.sent.filter((m) => m.t === "sub").length, 1, "no duplicate upstream sub");
  assert.equal(p2.messages.at(-2)?.t, "subscribed");
  assert.equal(p2.messages.at(-2)?.id, 20);
  assert.equal(p2.messages.at(-1)?.t, "presence", "cached presence replayed to tab 2");

  // Tab 1 leaves -> room stays subscribed upstream for tab 2
  p1.send({ id: 11, t: "unsub", room: "Ticket:42" });
  assert.equal(ws.sent.filter((m) => m.t === "unsub").length, 0, "room kept open while tab 2 subscribed");

  // Tab 2 leaves -> upstream unsub finally sent
  p2.send({ id: 21, t: "unsub", room: "Ticket:42" });
  assert.equal(ws.sent.filter((m) => m.t === "unsub").length, 1);
});

test("SharedHub isolates fields locks, intra-browser draft handoffs, watch union, activity OR, and regrant dedup", () => {
  FakeUpstream.all = [];
  const hub = new SharedHub((url) => new FakeUpstream(url));

  const p1 = makePort(hub);
  const p2 = makePort(hub);
  p1.open();
  const ws = FakeUpstream.all[0]!;
  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-2", ping_interval: 30, lock_ttl: 30 });
  p2.open();
  assert.equal(p2.messages[0]?.conn, "srv-2:p2", "late-joining tab gets instant virtual hello");

  p1.send({ id: 1, t: "sub", room: "Ticket:9" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "subscribed", room: "Ticket:9" });
  p2.send({ id: 1, t: "sub", room: "Ticket:9" });

  // Tab 1 takes fields lock -> server echoes holder.conn = srv-2 -> virtualized to srv-2:p1
  p1.send({ id: 2, t: "lock", room: "Ticket:9" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "lock", room: "Ticket:9", scope: "fields", holder: { id: 7, name: "Alice", conn: "srv-2" } });
  assert.deepEqual((p1.messages.at(-1) as { holder: { conn: string } }).holder.conn, "srv-2:p1");
  assert.deepEqual((p2.messages.at(-1) as { holder: { conn: string } }).holder.conn, "srv-2:p1");

  // Tab 2 tries non-forced lock -> rejected locally with tab 1 as holder, zero upstream lock
  const lockCountBefore = ws.sent.filter((m) => m.t === "lock").length;
  p2.send({ id: 9, t: "lock", room: "Ticket:9" });
  assert.equal(ws.sent.filter((m) => m.t === "lock").length, lockCountBefore, "non-forced lock from sibling blocked locally");
  assert.equal((p2.messages.at(-1) as { holder: { conn: string } }).holder.conn, "srv-2:p1");

  // Intra-browser draft request & handoff
  p1.send({ id: 3, t: "draft", room: "Ticket:9", kind: "followup", draft_id: "d1", html: "<p>hi</p>" });
  ws.serverSays({ t: "draft_info", room: "Ticket:9", kind: "followup", draft_id: "d1", writer: { id: 7, name: "Alice", conn: "srv-2", since: 1 }, private: false, updated: 100, away: false, rev: 1 });
  assert.equal((p2.messages.at(-1) as { writer: { conn: string } }).writer.conn, "srv-2:p1");

  p2.send({ id: 4, t: "draft_request", room: "Ticket:9", kind: "followup", draft_id: "d1" });
  assert.equal(p1.messages.at(-1)?.t, "draft_request");
  assert.equal((p1.messages.at(-1) as { by: { conn: string } }).by.conn, "srv-2:p2");

  p1.send({ id: 5, t: "draft_handoff", room: "Ticket:9", kind: "followup", draft_id: "d1", to_conn: "srv-2:p2" });
  assert.equal((p2.messages.at(-1) as { writer: { conn: string } }).writer.conn, "srv-2:p2", "handoff transferred virtual ownership to tab 2");

  // Watch union across tabs + per-tab filtered watching acknowledgement
  p1.send({ id: 6, t: "watch", rooms: ["Ticket:1", "Ticket:2"] });
  p2.send({ id: 7, t: "watch", rooms: ["Ticket:2", "Ticket:3"] });
  assert.deepEqual(ws.sent.filter((m) => m.t === "watch").at(-1)?.rooms, ["Ticket:1", "Ticket:2", "Ticket:3"]);
  ws.serverSays({ t: "watching", rooms: ["Ticket:1", "Ticket:2", "Ticket:3"] });
  assert.deepEqual(p1.messages.at(-1), { v: 1, t: "watching", rooms: ["Ticket:1", "Ticket:2"] });
  assert.deepEqual(p2.messages.at(-1), { v: 1, t: "watching", rooms: ["Ticket:2", "Ticket:3"] });

  // Activity OR across tabs
  p1.send({ id: 8, t: "activity", active: false });
  assert.equal(ws.sent.filter((m) => m.t === "activity").length, 0, "tab 2 still active -> stays active");
  p2.send({ id: 9, t: "activity", active: false });
  assert.equal(ws.sent.filter((m) => m.t === "activity").at(-1)?.active, false, "both inactive -> sends false");

  // Server regrant goes to ONLY ONE subscribed tab
  const p1Before = p1.messages.length;
  const p2Before = p2.messages.length;
  ws.serverSays({ t: "regrant", room: "Ticket:9" });
  const gotRegrant = (p1.messages.length - p1Before) + (p2.messages.length - p2Before);
  assert.equal(gotRegrant, 1, "regrant sent to exactly one tab");

  // Closing tab 1 releases its fields lock upstream so tab 2 is not stuck
  p1.close();
  assert.equal(ws.sent.filter((m) => m.t === "unlock").length, 1, "closing lock owner unlocks upstream");
  p2.close();
  assert.equal(ws.closed, true, "closing last tab closes upstream WebSocket");
});

test("createWebSocketFactory falls back transparently to direct WebSocket when SharedWorker throws or fails", () => {
  FakeUpstream.all = [];
  const transports: TransportKind[] = [];
  const fakeWin = {
    WebSocket: FakeUpstream,
    SharedWorker: class BrokenSharedWorker {
      constructor() {
        throw new Error("CSP blocked worker-src");
      }
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as Window;

  const Ws = createWebSocketFactory({
    workerUrl: "/plugins/realtime/realtime-worker.js",
    win: fakeWin,
    onTransport: (k) => transports.push(k),
  });
  const sock = new Ws("wss://glpi.test/ws");
  assert.equal(FakeUpstream.all.length, 1, "fell back to direct WebSocket");
  assert.deepEqual(transports, ["direct"]);
  sock.close();
});

test("createWebSocketFactory falls back to direct WebSocket if SharedWorker WS closes (1006) before first server message", () => {
  FakeUpstream.all = [];
  const transports: TransportKind[] = [];
  let started = false;
  const fakeWin = {
    WebSocket: FakeUpstream,
    SharedWorker: class FailingWsSharedWorker {
      onerror: ((ev: unknown) => void) | null = null;
      readonly port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        start() {
          started = true;
          this.onmessage?.({ data: { type: "ready" } });
        },
        postMessage(msg: { type?: string }) {
          if (msg.type === "open") {
            // Simulate worker WebSocket failing with 1006 (e.g. self-signed cert in worker context)
            this.onmessage?.({ data: { type: "close", code: 1006 } });
          }
        },
        close() {},
      };
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as Window;

  const Ws = createWebSocketFactory({
    workerUrl: "/plugins/realtime/realtime-worker.js",
    win: fakeWin,
    onTransport: (k) => transports.push(k),
  });
  let closed = false;
  const sock = new Ws("wss://glpi.test/ws");
  sock.onclose = () => {
    closed = true;
  };
  assert.equal(started, true, "worker port started");
  assert.equal(closed, false, "fallback happened transparently without surfacing worker 1006 close");
  assert.equal(FakeUpstream.all.length, 1, "direct WebSocket opened after worker pre-hello failure");
  assert.deepEqual(transports, ["shared-worker", "direct"]);
  sock.close();
});

test("SharedHub clears closed ports on upstream close and prunes unresponsive crashed tabs via heartbeat", () => {
  FakeUpstream.all = [];
  let now = 1_000;
  const hub = new SharedHub((url) => new FakeUpstream(url), () => now);
  const p1 = makePort(hub);
  p1.open();
  const ws1 = FakeUpstream.all[0]!;
  ws1.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-1", ping_interval: 30, lock_ttl: 30 });
  p1.send({ id: 1, t: "sub", room: "Ticket:42" });
  ws1.serverSays({ id: ws1.sent.at(-1)!.id, t: "subscribed", room: "Ticket:42" });

  // Upstream closes -> clients close their ports -> hub must NOT keep p1 as a zombie port!
  ws1.close(1006);
  assert.equal(hub.portCount, 0, "ports cleared when upstream closes so reconnecting tabs do not leak zombies");

  // Reconnect with p2 and p3; p3 crashes (stops replying to pings) -> heartbeat prunes p3.
  const p2 = makePort(hub);
  const p3 = makePort(hub);
  p2.open();
  p3.open();
  const ws2 = FakeUpstream.all[1]!;
  ws2.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-2", ping_interval: 30, lock_ttl: 30 });
  p2.send({ id: 1, t: "activity", active: false });
  p3.send({ id: 1, t: "activity", active: true });
  assert.equal(ws2.sent.filter((m) => m.t === "activity").length, 0, "p3 active keeps upstream active");

  // Heartbeat sends ping; p2 responds with pong, p3 stays silent.
  // Single clock jump (e.g. laptop sleep/wake) pings first instead of mass-pruning on missedPings === 0.
  now += 40_000;
  assert.equal(hub.heartbeatPorts(30_000), 0, "first overdue tick pings instead of mass-pruning on sleep/wake");
  assert.equal(p2.received.at(-1)?.type, "ping");
  hub.fromPort(p2.id, { type: "pong", ts: now });

  now += 15_000;
  assert.equal(hub.heartbeatPorts(30_000), 0, "second tick records 2nd missed ping on p3");
  hub.fromPort(p2.id, { type: "pong", ts: now });

  now += 15_000;
  assert.equal(hub.heartbeatPorts(30_000), 1, "crashed/frozen p3 pruned after >=2 missed pings and >staleMs");
  assert.equal(p3.received.at(-1)?.type, "close", "pruned port receives close(1001) so frozen tabs auto-reconnect");
  assert.equal(hub.portCount, 1);
  assert.equal(ws2.sent.filter((m) => m.t === "activity").at(-1)?.active, false, "pruning active crashed tab updates activity");
  p2.close();
});

test("SharedHub delivers remote and intra-browser draft_handoff with ServerMsg::Draft to target port", () => {
  FakeUpstream.all = [];
  const hub = new SharedHub((url) => new FakeUpstream(url));
  const p1 = makePort(hub);
  const p2 = makePort(hub);
  p1.open();
  const ws = FakeUpstream.all[0]!;
  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-h", ping_interval: 30, lock_ttl: 30 });
  p2.open();

  p1.send({ id: 1, t: "sub", room: "Ticket:9" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "subscribed", room: "Ticket:9" });
  p2.send({ id: 2, t: "sub", room: "Ticket:9" });

  // 1. Remote colleague (bob-1) owns draft d-remote; p2 requests hand -> Bob hands off to srv-h.
  ws.serverSays({
    t: "draft_info",
    room: "Ticket:9",
    kind: "followup",
    draft_id: "d-remote",
    writer: { id: 9, name: "Bob", conn: "bob-1", since: 1 },
    private: false,
    updated: 100,
    away: false,
    rev: 1,
  });
  p2.send({ id: 3, t: "draft_request", room: "Ticket:9", kind: "followup", draft_id: "d-remote" });
  assert.equal(ws.sent.at(-1)?.t, "draft_request");

  // Server transfers ownership to upstream conn srv-h and pushes un-ID'd draft_info + draft.
  ws.serverSays({
    t: "draft_info",
    room: "Ticket:9",
    kind: "followup",
    draft_id: "d-remote",
    writer: { id: 7, name: "Alice", conn: "srv-h", since: 2 },
    private: false,
    updated: 101,
    away: false,
    rev: 2,
  });
  ws.serverSays({
    t: "draft",
    room: "Ticket:9",
    kind: "followup",
    draft_id: "d-remote",
    draft: {
      writer: { id: 7, name: "Alice", conn: "srv-h", since: 2 },
      html: "<p>From Bob</p>",
      private: false,
      meta: {},
      updated: 101,
      rev: 2,
    },
  });
  const p2Draft = p2.messages.find((m) => m.t === "draft" && m.draft_id === "d-remote") as
    | { draft?: { writer?: { conn?: string }; html?: string } }
    | undefined;
  assert.equal(p2Draft?.draft?.writer?.conn, "srv-h:p2", "remote handoff assigns ownership to requesting port p2 (not away)");
  assert.equal(p2Draft?.draft?.html, "<p>From Bob</p>");

  // 2. Intra-browser handoff: p2 hands off to p1 -> upstream draft_take fetches authoritative draft for p1.
  p1.send({ id: 4, t: "draft_request", room: "Ticket:9", kind: "followup", draft_id: "d-remote" });
  p2.send({ id: 5, t: "draft_handoff", room: "Ticket:9", kind: "followup", draft_id: "d-remote", to_conn: "srv-h:p1" });
  const takeReq = ws.sent.at(-1)!;
  assert.equal(takeReq.t, "draft_take", "intra-browser handoff triggers upstream draft_take to fetch content for target tab");
  ws.serverSays({
    id: takeReq.id,
    t: "draft",
    room: "Ticket:9",
    kind: "followup",
    draft_id: "d-remote",
    draft: {
      writer: { id: 7, name: "Alice", conn: "srv-h", since: 3 },
      html: "<p>Updated by p2</p>",
      private: false,
      meta: {},
      updated: 102,
      rev: 3,
    },
  });
  const p1Draft = p1.messages.find((m) => m.t === "draft" && m.draft_id === "d-remote") as
    | { id?: number; draft?: { writer?: { conn?: string }; html?: string } }
    | undefined;
  assert.equal(p1Draft?.draft?.writer?.conn, "srv-h:p1", "p1 receives ServerMsg::Draft as owner to trigger continueWith()");
  assert.equal(p1Draft?.id, undefined, "foreign wire id stripped");

  // 3. p1 closes while p2 stays in Ticket:9 -> hub sends open draft_handoff upstream so remote peers see away=true.
  p1.close();
  assert.equal(ws.sent.at(-1)?.t, "draft_handoff", "closing writer tab with surviving sibling sends open handoff upstream");
  assert.equal(ws.sent.at(-1)?.to_conn, undefined);
  p2.close();
});

test("SharedHub handles sub retries, regrant failover/forbidden, foreign msg.id stripping, draft/lock guards & watch/compose refcounting", () => {
  FakeUpstream.all = [];
  const hub = new SharedHub((url) => new FakeUpstream(url));
  const p1 = makePort(hub);
  const p2 = makePort(hub);
  p1.open();
  const ws = FakeUpstream.all[0]!;
  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-s", ping_interval: 30, lock_ttl: 30 });

  // Late-joining active tab when p1 is inactive must trigger upstream activity=true.
  p1.send({ id: 1, t: "activity", active: false });
  assert.equal(ws.sent.at(-1)?.t, "activity");
  assert.equal(ws.sent.at(-1)?.active, false);
  p2.open();
  assert.equal(ws.sent.at(-1)?.t, "activity");
  assert.equal(ws.sent.at(-1)?.active, true, "new active port on idle upstream notifies server");

  // Sub retry after transient internal error even when 2 ports are waiting on the room.
  p1.send({ id: 10, t: "sub", room: "Ticket:50" });
  p2.send({ id: 20, t: "sub", room: "Ticket:50" });
  const firstSubId = ws.sent.at(-1)!.id as number;
  ws.serverSays({ id: firstSubId, t: "error", code: "internal", message: "valkey down" });
  // p1 retries sub -> MUST go upstream even though roomPorts.size === 2!
  p1.send({ id: 11, t: "sub", room: "Ticket:50" });
  const retrySubId = ws.sent.at(-1)!.id as number;
  assert.notEqual(retrySubId, firstSubId, "retry sub forwarded upstream despite 2 ports in room");
  ws.serverSays({ id: retrySubId, t: "subscribed", room: "Ticket:50" });
  // p2 was not in waitingSubs for retry -> must NOT receive p1's wire id!
  const p2Sub = p2.messages.find((m) => m.t === "subscribed" && m.room === "Ticket:50");
  assert.equal(p2Sub?.id, undefined, "foreign wire id stripped from sibling subscribed");

  // Non-owner sibling cannot clobber or end an active writer's draft.
  p1.send({ id: 30, t: "draft", room: "Ticket:50", kind: "followup", draft_id: "d1", html: "<p>p1</p>" });
  const sentBefore = ws.sent.length;
  p2.send({ id: 31, t: "draft", room: "Ticket:50", kind: "followup", draft_id: "d1", html: "<p>clobber</p>" });
  assert.equal(ws.sent.length, sentBefore, "non-owner draft blocked locally");
  assert.equal(p2.messages.at(-1)?.t, "error");
  assert.equal(p2.messages.at(-1)?.code, "locked");
  assert.equal(p2.messages.at(-1)?.id, 31);
  p2.send({ id: 32, t: "draft_end", room: "Ticket:50", kind: "followup", draft_id: "d1" });
  assert.equal(ws.sent.length, sentBefore, "non-owner draft_end ignored");

  // draft_watch refcount: p1 and p2 both watch -> p1 unwatches -> no upstream on:false until p2 unwatches.
  p1.send({ id: 40, t: "draft_watch", room: "Ticket:50", kind: "followup", draft_id: "d2", on: true });
  p2.send({ id: 41, t: "draft_watch", room: "Ticket:50", kind: "followup", draft_id: "d2", on: true });
  p1.send({ id: 42, t: "draft_watch", room: "Ticket:50", kind: "followup", draft_id: "d2", on: false });
  assert.equal(ws.sent.filter((m) => m.t === "draft_watch" && m.on === false).length, 0, "still watched by p2");
  p2.send({ id: 43, t: "draft_watch", room: "Ticket:50", kind: "followup", draft_id: "d2", on: false });
  assert.equal(ws.sent.filter((m) => m.t === "draft_watch" && m.on === false).length, 1, "unwatched upstream when last watcher leaves");

  // compose refcount: p1 and p2 both compose -> p1 stops -> upstream does not get kind:null until p2 stops.
  p1.send({ id: 50, t: "compose", room: "Ticket:50", kind: "followup" });
  p2.send({ id: 51, t: "compose", room: "Ticket:50", kind: "task" });
  p1.send({ id: 52, t: "compose", room: "Ticket:50", kind: null });
  assert.equal(ws.sent.filter((m) => m.t === "compose" && m.kind === null).length, 0, "p2 still composing");
  p2.send({ id: 53, t: "compose", room: "Ticket:50", kind: null });
  assert.equal(ws.sent.filter((m) => m.t === "compose" && m.kind === null).length, 1);

  // Regrant failover & forbidden propagation:
  // p3 joins BEFORE regrant so it is already subscribed (not in waitingSubs) and receives unsubscribed(forbidden).
  const p3 = makePort(hub);
  p3.open();
  p3.send({ id: 60, t: "sub", room: "Ticket:50" });
  ws.serverSays({ t: "regrant", room: "Ticket:50" });
  assert.equal(p1.messages.at(-1)?.t, "regrant", "p1 chosen for regrant");
  // p1 closes before answering regrant -> hub must re-issue regrant to surviving p2!
  p1.close();
  assert.equal(p2.messages.at(-1)?.t, "regrant", "surviving p2 receives regrant after p1 detached");

  p2.send({ id: 61, t: "sub", room: "Ticket:50" });
  const regrantSubId = ws.sent.at(-1)!.id as number;
  ws.serverSays({ id: regrantSubId, t: "error", code: "forbidden", message: "no grant" });
  const p3Unsub = p3.messages.find((m) => m.t === "unsubscribed" && m.reason === "forbidden");
  assert.ok(p3Unsub, "already-subscribed sibling receives unsubscribed(forbidden) when regrant fails");

  // Unsolicited watcher draft push must NOT echo back to the active writer (would loop continueWith).
  p2.send({ id: 70, t: "sub", room: "Ticket:51" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "subscribed", room: "Ticket:51" });
  p3.send({ id: 71, t: "sub", room: "Ticket:51" });
  p3.send({ id: 72, t: "draft_watch", room: "Ticket:51", kind: "followup", draft_id: "dw", on: true });
  p2.send({ id: 73, t: "draft", room: "Ticket:51", kind: "followup", draft_id: "dw", html: "<p>mine</p>" });
  const p2DraftCountBefore = p2.messages.filter((m) => m.t === "draft").length;
  ws.serverSays({
    t: "draft",
    room: "Ticket:51",
    kind: "followup",
    draft_id: "dw",
    draft: { writer: { id: 7, name: "Alice", conn: "srv-s", since: 1 }, html: "<p>mine</p>", private: false, meta: {}, updated: 1, rev: 1 },
  });
  assert.equal(p2.messages.filter((m) => m.t === "draft").length, p2DraftCountBefore, "active writer never receives echoed watch draft");
  assert.equal(p3.messages.at(-1)?.t, "draft", "watching sibling still receives draft update");

  // Last tab leaving while `sub` is in flight immediately unsubs upstream when late `subscribed` arrives.
  p2.send({ id: 80, t: "sub", room: "Ticket:52" });
  const inflightSubId = ws.sent.at(-1)!.id as number;
  p2.send({ id: 81, t: "unsub", room: "Ticket:52" });
  const unsubBefore = ws.sent.filter((m) => m.t === "unsub" && m.room === "Ticket:52").length;
  ws.serverSays({ id: inflightSubId, t: "subscribed", room: "Ticket:52" });
  assert.equal(ws.sent.filter((m) => m.t === "unsub" && m.room === "Ticket:52").length, unsubBefore + 1, "ghost room unsubscribed upstream");
  p2.close();
  p3.close();
});

test("createWebSocketFactory sends close on fallback and reconnects cleanly after bfcache pagehide/pageshow", () => {
  FakeUpstream.all = [];
  const portPosted: unknown[] = [];
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const fakeWin = {
    WebSocket: FakeUpstream,
    SharedWorker: class FakeWorker {
      onerror: ((ev: unknown) => void) | null = null;
      readonly port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        start() {
          this.onmessage?.({ data: { type: "ready" } });
        },
        postMessage(msg: unknown) {
          portPosted.push(msg);
          const m = msg as { type?: string };
          if (m.type === "open") {
            this.onmessage?.({ data: { type: "message", text: JSON.stringify({ v: 1, t: "hello", user: { id: 1, name: "A" }, conn: "c1", ping_interval: 30, lock_ttl: 30 }) } });
          }
        },
        close() {},
      };
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let s = listeners.get(type);
      if (!s) listeners.set(type, (s = new Set()));
      s.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
  } as unknown as Window;

  const Ws = createWebSocketFactory({ workerUrl: "/plugins/realtime/realtime-worker.js", win: fakeWin });
  const sock = new Ws("wss://glpi.test/ws");
  const closes: number[] = [];
  sock.onclose = (ev: CloseEvent) => closes.push(ev.code);

  // Entering bfcache: closes worker port without UI flicker, then pageshow(persisted) triggers onclose so RealtimeClient reconnects.
  for (const fn of Array.from(listeners.get("pagehide") ?? [])) fn({ persisted: true });
  assert.equal(portPosted.some((m) => (m as { type?: string }).type === "close"), true, "pagehide detaches worker port");
  assert.deepEqual(closes, [], "no premature onclose flicker during pagehide");
  for (const fn of Array.from(listeners.get("pageshow") ?? [])) fn({ persisted: true });
  assert.deepEqual(closes, [1001], "pageshow(persisted) notifies RealtimeClient via onclose to reconnect");
});

test("createWebSocketFactory scopes SharedWorker name by user/profile and fails closed when scope is null", () => {
  FakeUpstream.all = [];
  const workerNames: Array<string | undefined> = [];
  const fakeWin = {
    WebSocket: FakeUpstream,
    SharedWorker: class FakeWorker {
      onerror: ((ev: unknown) => void) | null = null;
      readonly port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        start() {
          this.onmessage?.({ data: { type: "ready" } });
        },
        postMessage() {},
        close() {},
      };
      constructor(_url: string, options?: { name?: string }) {
        workerNames.push(options?.name);
      }
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as Window;

  const transports: string[] = [];
  const WsCentral = createWebSocketFactory({
    workerUrl: "/plugins/realtime/realtime-worker.js",
    win: fakeWin,
    scope: "u7:central:p4",
    onTransport: (k) => transports.push(k),
  });
  const s1 = new WsCentral("wss://glpi.test/ws");
  const WsHelpdesk = createWebSocketFactory({
    workerUrl: "/plugins/realtime/realtime-worker.js",
    win: fakeWin,
    scope: "u7:helpdesk:p1",
    onTransport: (k) => transports.push(k),
  });
  const s2 = new WsHelpdesk("wss://glpi.test/ws");
  assert.deepEqual(
    workerNames,
    ["glpi-realtime:u7:central:p4:wss://glpi.test/ws", "glpi-realtime:u7:helpdesk:p1:wss://glpi.test/ws"],
    "distinct profiles/users must get distinct SharedWorker names"
  );

  // Explicit null scope (missing user meta) fails closed to direct WS so tabs cannot share a worker across accounts.
  const unscopedTransports: string[] = [];
  const WsUnscoped = createWebSocketFactory({
    workerUrl: "/plugins/realtime/realtime-worker.js",
    win: fakeWin,
    scope: null,
    onTransport: (k) => unscopedTransports.push(k),
  });
  const s3 = new WsUnscoped("wss://glpi.test/ws");
  assert.ok(unscopedTransports.length >= 1 && unscopedTransports.every((t) => t === "direct"), "null scope falls back to direct WS");
  assert.equal(workerNames.length, 2, "null scope never instantiates SharedWorker");
  assert.equal(FakeUpstream.all.length, 1, "null scope opened direct WebSocket");
  s1.close();
  s2.close();
  s3.close();
});

test("SharedHub queues second-tab sub while regrantPort is refreshing grant", () => {
  FakeUpstream.all = [];
  const hub = new SharedHub((u) => new FakeUpstream(u));
  const p1 = makePort(hub);
  const p2 = makePort(hub);
  p1.open();
  p2.open();
  const ws = FakeUpstream.all[0]!;
  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-rg", ping_interval: 30, lock_ttl: 30 });

  p1.send({ id: 1, t: "sub", room: "Ticket:60" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "subscribed", room: "Ticket:60" });

  // Server triggers regrant; hub selects p1 to call ajax/grant.php.
  ws.serverSays({ t: "regrant", room: "Ticket:60" });
  assert.ok(p1.messages.some((m) => m.t === "regrant" && m.room === "Ticket:60"), "p1 received regrant");

  // Before p1 completes ajax/grant.php, p2 sends sub for the same room.
  const sentBefore = ws.sent.length;
  p2.send({ id: 2, t: "sub", room: "Ticket:60" });
  assert.equal(ws.sent.length, sentBefore, "p2 must NOT send premature upstream sub before p1 finishes regrant");

  // Now p1 finishes ajax/grant.php and re-subscribes: both p1 and p2 receive subscribed.
  p1.send({ id: 3, t: "sub", room: "Ticket:60" });
  assert.equal(ws.sent.length, sentBefore + 1, "p1 sends the single regrant sub upstream");
  const subId = ws.sent.at(-1)!.id as number;
  ws.serverSays({ id: subId, t: "subscribed", room: "Ticket:60" });
  assert.ok(p1.messages.some((m) => m.t === "subscribed" && m.id === 3), "p1 subscribed");
  assert.ok(p2.messages.some((m) => m.t === "subscribed" && m.id === 2), "p2 also receives subscribed");
  p1.close();
  p2.close();
});

test("SharedHub keeps regrantPending while regrant sub is in flight, fails over on internal error, and evicts unwatched presenceCache", () => {
  FakeUpstream.all = [];
  const hub = new SharedHub((u) => new FakeUpstream(u));
  const p1 = makePort(hub);
  const p2 = makePort(hub);
  p1.open();
  p2.open();
  const ws = FakeUpstream.all[0]!;
  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-rg2", ping_interval: 30, lock_ttl: 30 });

  // 1. Regrant sub in flight must NOT replay cached subscribed to a late joiner.
  p1.send({ id: 1, t: "sub", room: "Ticket:61" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "subscribed", room: "Ticket:61" });
  ws.serverSays({ t: "regrant", room: "Ticket:61" });
  p1.send({ id: 2, t: "sub", room: "Ticket:61" });
  const subId = ws.sent.at(-1)!.id as number;
  // While p1's regrant sub is still awaiting server reply, p2 opens the same ticket:
  p2.send({ id: 3, t: "sub", room: "Ticket:61" });
  assert.equal(
    p2.messages.some((m) => m.t === "subscribed" && m.room === "Ticket:61"),
    false,
    "p2 must NOT get cached subscribed while regrant sub is still in flight",
  );
  // p1 closes before server responds, then server replies error(internal) -> p2 must get regrant failover!
  p1.close();
  ws.serverSays({ id: subId, t: "error", code: "internal", message: "temporarily unavailable" });
  assert.ok(
    p2.messages.some((m) => m.t === "regrant" && m.room === "Ticket:61"),
    "surviving p2 receives regrant failover after detached p1's in-flight sub returned error(internal)",
  );

  // 2. Unwatched / server-rejected rooms must be evicted from presenceCache and not replayed.
  p2.send({ id: 4, t: "watch", rooms: ["Ticket:70", "Ticket:71"] });
  ws.serverSays({ t: "watching", rooms: ["Ticket:70"] });
  ws.serverSays({ t: "presence", room: "Ticket:70", users: [{ id: 8, name: "Bob", since: 1, active: true }] });
  // p2 navigates away from Ticket:70 (unwatches all)
  p2.send({ id: 5, t: "watch", rooms: [] });
  ws.serverSays({ t: "watching", rooms: [] });
  // Later p3 watches Ticket:70 -> must NOT receive stale cached presence before server confirms watching!
  const p3 = makePort(hub);
  p3.open();
  p3.send({ id: 6, t: "watch", rooms: ["Ticket:70"] });
  assert.equal(
    p3.messages.some((m) => m.t === "presence" && m.room === "Ticket:70"),
    false,
    "stale presenceCache from unwatched room must be evicted and not replayed",
  );
  p2.close();
  p3.close();
});

test("createWebSocketFactory does not permanently latch direct fallback on transient upstream 1006 and handles post-ready worker.onerror", () => {
  FakeUpstream.all = [];
  const transports: TransportKind[] = [];
  let workerAttempts = 0;
  let workerShouldFail = true;
  const errorHook: { fn: ((ev: unknown) => void) | null } = { fn: null };
  const fakeWin = {
    WebSocket: FakeUpstream,
    SharedWorker: class TransientWorker {
      set onerror(fn: ((ev: unknown) => void) | null) {
        errorHook.fn = fn;
      }
      get onerror(): ((ev: unknown) => void) | null {
        return errorHook.fn;
      }
      readonly port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        start() {
          workerAttempts++;
          this.onmessage?.({ data: { type: "ready" } });
        },
        postMessage(msg: { type?: string }) {
          if (msg.type === "open") {
            if (workerShouldFail) {
              this.onmessage?.({ data: { type: "close", code: 1006 } });
            } else {
              this.onmessage?.({
                data: { type: "message", text: JSON.stringify({ v: 1, t: "hello", conn: "c1", user: { id: 1, name: "A" }, ping_interval: 30 }) },
              });
            }
          }
        },
        close() {},
      };
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as Window;

  const Ws = createWebSocketFactory({
    workerUrl: "/plugins/realtime/realtime-worker.js",
    win: fakeWin,
    onTransport: (k) => transports.push(k),
  });

  // Attempt 1: server is briefly down -> worker gets 1006 -> tries direct -> direct ALSO gets 1006.
  const s1 = new Ws("wss://glpi.test/ws");
  assert.equal(workerAttempts, 1);
  assert.equal(FakeUpstream.all.length, 1);
  FakeUpstream.all[0]!.close(1006);

  // Attempt 2: server is back up -> must STILL try SharedWorker (not permanently latched to direct)!
  workerShouldFail = false;
  const s2 = new Ws("wss://glpi.test/ws");
  assert.equal(workerAttempts, 2, "transient upstream outage must not permanently disable SharedWorker");

  // Post-ready worker.onerror must surface onclose(1006) instead of hanging silently forever.
  let closeCode = 0;
  s2.onclose = (ev: { code: number }) => {
    closeCode = ev.code;
  };
  errorHook.fn?.(new Event("error"));
  assert.equal(closeCode, 1006, "post-ready worker.onerror surfaces close 1006 so client reconnects");
  // Late worker.onerror after fallbackToDirect must NOT kill or duplicate the healthy direct WS.
  const WsLate = createWebSocketFactory({
    workerUrl: "/plugins/realtime/realtime-worker.js",
    win: fakeWin,
  });
  workerShouldFail = true;
  const directCountBefore = FakeUpstream.all.length;
  const s3 = new WsLate("wss://glpi.test/ws");
  assert.equal(FakeUpstream.all.length, directCountBefore + 1, "fell back to direct WS");
  let s3Closed = false;
  s3.onclose = () => {
    s3Closed = true;
  };
  errorHook.fn?.(new Event("error"));
  assert.equal(s3Closed, false, "late worker.onerror after fallbackToDirect does not kill healthy direct WS");
  assert.equal(FakeUpstream.all.length, directCountBefore + 1, "no duplicate direct WS opened");
  s1.close();
  s2.close();
  s3.close();
});

test("SharedHub tears down silent half-open upstream socket across multiple tabs on port close(4008)", () => {
  FakeUpstream.all = [];
  let now = 1_000;
  const hub = new SharedHub((u) => new FakeUpstream(u), () => now);
  const p1 = makePort(hub);
  const p2 = makePort(hub);
  p1.open();
  p2.open();
  const ws = FakeUpstream.all[0]!;
  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-wd", ping_interval: 10, lock_ttl: 30 });

  // Upstream still active (< ping_interval ago): p1 reporting 4008 only detaches p1.
  now += 2_000;
  hub.fromPort(p1.id, { type: "close", code: 4008 });
  assert.equal(ws.closed, false, "healthy upstream kept alive for p2");
  assert.equal(hub.portCount, 1);

  // Re-attach p3, then let upstream go silent for >= 10 s -> p2's watchdog 4008 tears down upstream for all tabs!
  const p3 = makePort(hub);
  p3.open();
  now += 12_000;
  hub.fromPort(p2.id, { type: "close", code: 4008 });
  assert.equal(ws.closed, true, "silent upstream torn down even with multiple tabs open");
  assert.equal(hub.portCount, 0, "all ports notified with close(1006) so they reconnect cleanly");
  assert.ok(p3.received.some((m) => m.type === "close" && m.code === 1006), "p3 received close 1006");
});

test("Pass 3: SharedHub guards pre-hello sends, catches upstream send throw, and replies bad_request on vanished handoff target", () => {
  FakeUpstream.all = [];
  const hub = new SharedHub((u) => new FakeUpstream(u));
  const p1 = makePort(hub);
  const p2 = makePort(hub);
  p1.open();
  const ws = FakeUpstream.all[0]!;
  // Before hello arrives, client sends must not be forwarded upstream.
  p1.send({ id: 1, t: "sub", room: "Ticket:1" });
  assert.equal(ws.sent.length, 0, "pre-hello messages must not be sent upstream");

  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-p3", ping_interval: 30, lock_ttl: 30 });
  p2.open();
  p1.send({ id: 2, t: "sub", room: "Ticket:1" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "subscribed", room: "Ticket:1" });
  p2.send({ id: 3, t: "sub", room: "Ticket:1" });
  p1.send({ id: 4, t: "draft", room: "Ticket:1", kind: "followup", draft_id: "d1", html: "<p>hi</p>", private: false });
  // p2 closes just before p1 hands off to p2's virtual conn: p1 MUST receive error(bad_request) instead of silent drop.
  const p2Conn = `srv-p3:${p2.id}`;
  p2.close();
  p1.send({ id: 5, t: "draft_handoff", room: "Ticket:1", kind: "followup", draft_id: "d1", to_conn: p2Conn });
  const err = p1.messages.find((m) => m.t === "error" && m.id === 5);
  assert.equal(err?.code, "bad_request", "vanished intra-browser handoff target must return error(bad_request)");

  // Upstream ws.send throwing must not crash SharedHub and must close ports cleanly for reconnect.
  ws.send = () => {
    throw new Error("socket dead");
  };
  assert.doesNotThrow(() => p1.send({ id: 6, t: "ping" }));
  assert.ok(p1.received.some((m) => m.type === "close" && m.code === 1006), "upstream send throw closes ports with 1006");
});

test("Pass 3: transport openDirect catches constructor throw on async fallback and fires onclose(1006)", async () => {
  class ThrowingWs {
    constructor() {
      throw new Error("CSP blocked");
    }
  }
  const fakeWin = {
    WebSocket: ThrowingWs,
    SharedWorker: class BrokenWorker {
      onerror: ((ev: unknown) => void) | null = null;
      readonly port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        start() {
          queueMicrotask(() => this.onmessage?.({ data: { type: "close", code: 1006 } }));
        },
        postMessage() {},
        close() {},
      };
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as Window;

  const Ws = createWebSocketFactory({ workerUrl: "/w.js", win: fakeWin, readyTimeoutMs: 5 });
  const s = new Ws("wss://glpi.test/ws");
  let closed = 0;
  s.onclose = (ev: { code: number }) => {
    closed = ev.code;
  };
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(closed, 1006, "async fallback openDirect throw must emit onclose(1006) instead of unhandled exception");
  assert.equal((s as unknown as { readyState: number }).readyState, 3, "closed MultiplexedWebSocket reports readyState 3");
});

test("SharedHub prevents in-flight sibling lock hijack and preserves sibling draft watchers across draft_take", () => {
  FakeUpstream.all = [];
  const hub = new SharedHub((u) => new FakeUpstream(u));
  const p1 = makePort(hub);
  const p2 = makePort(hub);
  p1.open();
  const ws = FakeUpstream.all[0]!;
  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-race", ping_interval: 30, lock_ttl: 30 });
  p2.open();

  // Subscribe both tabs to Ticket:70; lockCache is initially empty.
  p1.send({ id: 1, t: "sub", room: "Ticket:70" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "subscribed", room: "Ticket:70" });
  p2.send({ id: 2, t: "sub", room: "Ticket:70" });

  // 1a. p1 claims fields lock (upstream reply not back yet -> lockCache empty).
  p1.send({ id: 10, t: "lock", room: "Ticket:70", scope: "fields", force: false });
  const locksAfterP1 = ws.sent.filter((m) => m.t === "lock").length;
  // p2 tries non-forced lock while p1's lock is still in flight -> must NOT steal localLockOwner or send upstream.
  p2.send({ id: 11, t: "lock", room: "Ticket:70", scope: "fields", force: false });
  assert.equal(ws.sent.filter((m) => m.t === "lock").length, locksAfterP1, "in-flight lock must block sibling non-forced lock");
  const p2Reply1 = p2.messages.at(-1) as { id?: number; t?: string; holder?: { conn?: string } | null };
  assert.equal(p2Reply1?.t, "lock");
  assert.equal(p2Reply1?.id, 11);
  assert.equal(p2Reply1?.holder?.conn, `srv-race:${p1.id}`, "sibling must see p1 as holder even before upstream replies");

  // 1b. Same race when lockCache has initial { holder: null } from room join (solution scope).
  ws.serverSays({ t: "lock", room: "Ticket:70", scope: "solution", holder: null });
  p1.send({ id: 12, t: "lock", room: "Ticket:70", scope: "solution", force: false });
  const solLocksAfterP1 = ws.sent.filter((m) => m.t === "lock" && m.scope === "solution").length;
  p2.send({ id: 13, t: "lock", room: "Ticket:70", scope: "solution", force: false });
  assert.equal(ws.sent.filter((m) => m.t === "lock" && m.scope === "solution").length, solLocksAfterP1);
  const p2Reply2 = p2.messages.at(-1) as { id?: number; t?: string; holder?: { conn?: string } | null };
  assert.equal(p2Reply2?.holder?.conn, `srv-race:${p1.id}`, "cached holder:null must not be returned while p1 claim is in flight");

  // 2. Sibling watcher preservation across draft_take:
  //    p1 and p2 both watch draft d-sib; p2 calls draft_take -> server unwatches realConn, so hub must
  //    re-subscribe upstream draft_watch(on:true) because p1 is still watching.
  p1.send({ id: 20, t: "draft_watch", room: "Ticket:70", kind: "followup", draft_id: "d-sib", on: true });
  p2.send({ id: 21, t: "draft_watch", room: "Ticket:70", kind: "followup", draft_id: "d-sib", on: true });
  const watchCountBefore = ws.sent.filter((m) => m.t === "draft_watch" && m.on === true).length;
  p2.send({ id: 22, t: "draft_take", room: "Ticket:70", kind: "followup", draft_id: "d-sib" });
  const watchAfterTake = ws.sent.filter((m) => m.t === "draft_watch" && m.on === true);
  assert.equal(
    watchAfterTake.length,
    watchCountBefore + 1,
    "hub must re-register upstream draft_watch(on:true) after draft_take when sibling p1 still watches",
  );
  p1.close();
  p2.close();
});

test("SharedHub lock/draft edge cases: remote holder not masked, failed lock unlocks sibling, synthetic keeps reason, remote handoff & failed draft_take preserve watchers", () => {
  FakeUpstream.all = [];
  const hub = new SharedHub((u) => new FakeUpstream(u));
  const p1 = makePort(hub);
  const p2 = makePort(hub);
  p1.open();
  const ws = FakeUpstream.all[0]!;
  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-edge", ping_interval: 30, lock_ttl: 30 });
  p2.open();

  p1.send({ id: 1, t: "sub", room: "Ticket:71" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "subscribed", room: "Ticket:71" });
  p2.send({ id: 2, t: "sub", room: "Ticket:71" });

  // 1. Remote holder (Bob) must NOT be masked as sibling p1 while p1 has a forced lock in flight.
  ws.serverSays({ t: "lock", room: "Ticket:71", scope: "fields", holder: { conn: "bob-conn", id: 8, name: "Bob", since: 10 } });
  p1.send({ id: 10, t: "lock", room: "Ticket:71", scope: "fields", force: true });
  const forcedWireId = ws.sent.at(-1)!.id!;
  p2.send({ id: 11, t: "lock", room: "Ticket:71", scope: "fields", force: false });
  const p2RemoteReply = p2.messages.at(-1) as { id?: number; t?: string; holder?: { conn?: string; name?: string } | null };
  assert.equal(p2RemoteReply?.t, "lock");
  assert.equal(p2RemoteReply?.id, 11);
  assert.equal(p2RemoteReply?.holder?.conn, "bob-conn", "cached remote holder Bob must be reported, not fabricated as sibling p1");
  // Resolve p1's forced lock with Bob keeping it.
  ws.serverSays({ id: forcedWireId, t: "lock", room: "Ticket:71", scope: "fields", holder: { conn: "bob-conn", id: 8, name: "Bob", since: 10 } });

  // 2. Synthetic in-flight lock preserves `reason` AND rolls back sibling p2 on upstream lock error!
  ws.serverSays({ t: "lock", room: "Ticket:71", scope: "fields", holder: null });
  p1.send({ id: 12, t: "lock", room: "Ticket:71", scope: "fields", force: false, reason: "pending" });
  const pendingLockWireId = ws.sent.at(-1)!.id!;
  p2.send({ id: 13, t: "lock", room: "Ticket:71", scope: "fields", force: false });
  const p2PendingReply = p2.messages.at(-1) as { id?: number; t?: string; holder?: { conn?: string; reason?: string } | null };
  assert.equal(p2PendingReply?.holder?.conn, `srv-edge:${p1.id}`);
  assert.equal(p2PendingReply?.holder?.reason, "pending", "synthetic in-flight holder must preserve lock reason");

  // Upstream rejects p1's lock (e.g. forbidden): p2 MUST receive a rollback lock frame (holder: null) so its fields unlock.
  ws.serverSays({ id: pendingLockWireId, t: "error", code: "forbidden", message: "cannot edit this item" });
  const p2AfterErr = p2.messages.at(-1) as { t?: string; room?: string; scope?: string; holder?: unknown };
  assert.equal(p2AfterErr?.t, "lock", "sibling tab that saw synthetic in-flight lock must receive rollback lock frame on error");
  assert.equal(p2AfterErr?.room, "Ticket:71");
  assert.equal(p2AfterErr?.scope, "fields");
  assert.equal(p2AfterErr?.holder, null, "rollback lock frame must clear fabricated holder");

  // 3. Failed draft_take restores p2 in draftWatchers so p2 keeps receiving live updates while p1 also watches.
  ws.serverSays({
    t: "draft_info",
    room: "Ticket:71",
    kind: "followup",
    draft_id: "d-fail",
    writer: { conn: "bob-conn", id: 8, name: "Bob", since: 10 },
    private: false,
    updated: 10,
    away: false,
    rev: 1,
  });
  p1.send({ id: 20, t: "draft_watch", room: "Ticket:71", kind: "followup", draft_id: "d-fail", on: true });
  p2.send({ id: 21, t: "draft_watch", room: "Ticket:71", kind: "followup", draft_id: "d-fail", on: true });
  p2.send({ id: 22, t: "draft_take", room: "Ticket:71", kind: "followup", draft_id: "d-fail" });
  const failedTakeId = ws.sent.find((m) => m.t === "draft_take" && m.draft_id === "d-fail")!.id!;
  ws.serverSays({ id: failedTakeId, t: "error", code: "locked", message: "the writer is still there" });
  const p2DraftsBefore = p2.messages.filter((m) => m.t === "draft" && m.draft_id === "d-fail").length;
  ws.serverSays({
    t: "draft",
    room: "Ticket:71",
    kind: "followup",
    draft_id: "d-fail",
    draft: { writer: { conn: "bob-conn", id: 8, name: "Bob", since: 10 }, html: "<p>bob still typing</p>", private: false, updated: 11, rev: 2 },
  });
  const p2DraftsAfter = p2.messages.filter((m) => m.t === "draft" && m.draft_id === "d-fail").length;
  assert.equal(
    p2DraftsAfter,
    p2DraftsBefore + 1,
    "failed draft_take must restore p2 into draftWatchers so p2 continues receiving live draft frames",
  );

  // 4. Remote draft_handoff to p2 while sibling p1 is watching must re-register upstream draft_watch(on:true).
  ws.serverSays({
    t: "draft_info",
    room: "Ticket:71",
    kind: "followup",
    draft_id: "d-remote-ho",
    writer: { conn: "bob-conn", id: 8, name: "Bob", since: 20 },
    private: false,
    updated: 20,
    away: false,
    rev: 1,
  });
  p1.send({ id: 30, t: "draft_watch", room: "Ticket:71", kind: "followup", draft_id: "d-remote-ho", on: true });
  p2.send({ id: 31, t: "draft_request", room: "Ticket:71", kind: "followup", draft_id: "d-remote-ho" });
  const watchesBeforeRemoteHandoff = ws.sent.filter((m) => m.t === "draft_watch" && m.draft_id === "d-remote-ho" && m.on === true).length;
  // Bob accepts handoff on the server (server unwatches srv-edge and pushes draft + draft_info to srv-edge).
  ws.serverSays({
    t: "draft",
    room: "Ticket:71",
    kind: "followup",
    draft_id: "d-remote-ho",
    draft: { writer: { conn: "srv-edge", id: 7, name: "Alice", since: 21 }, html: "<p>handed off</p>", private: false, updated: 21, rev: 2 },
  });
  ws.serverSays({
    t: "draft_info",
    room: "Ticket:71",
    kind: "followup",
    draft_id: "d-remote-ho",
    writer: { conn: "srv-edge", id: 7, name: "Alice", since: 21 },
    private: false,
    updated: 21,
    away: false,
    rev: 2,
  });
  const watchesAfterRemoteHandoff = ws.sent.filter((m) => m.t === "draft_watch" && m.draft_id === "d-remote-ho" && m.on === true).length;
  assert.equal(
    watchesAfterRemoteHandoff,
    watchesBeforeRemoteHandoff + 1,
    "remote handoff to p2 must re-register upstream draft_watch(on:true) once when sibling p1 is still watching",
  );
  p1.close();
  p2.close();
});

test("SharedHub preserves confirmed lock owner across failed in-flight force takeover, overlapping force takeovers, remote unlock races, and orphaned owner leave", () => {
  FakeUpstream.all = [];
  const hub = new SharedHub((u) => new FakeUpstream(u));
  const p1 = makePort(hub);
  const p2 = makePort(hub);
  const p3 = makePort(hub);
  p1.open();
  const ws = FakeUpstream.all[0]!;
  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-lk", ping_interval: 30, lock_ttl: 30 });
  p2.open();
  p3.open();

  p1.send({ id: 1, t: "sub", room: "Ticket:80" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "subscribed", room: "Ticket:80" });
  p2.send({ id: 2, t: "sub", room: "Ticket:80" });
  p3.send({ id: 3, t: "sub", room: "Ticket:80" });

  // Track p1's EditorState (dirty fields!) to verify an in-flight failed force takeover never latches `lost`.
  const p1Editor = new EditorState();
  p1Editor.conn = `srv-lk:${p1.id}`;

  // 1. p1 acquires and confirms the fields lock, then starts editing (dirty = true).
  p1.send({ id: 10, t: "lock", room: "Ticket:80", scope: "fields", force: false });
  const p1LockWireId = ws.sent.at(-1)!.id!;
  ws.serverSays({
    id: p1LockWireId,
    t: "lock",
    room: "Ticket:80",
    scope: "fields",
    holder: { conn: "srv-lk", id: 7, name: "Alice", since: 100 },
  });
  const p1InitialLock = p1.messages.at(-1) as { holder: Holder | null };
  assert.equal(p1InitialLock.holder?.conn, `srv-lk:${p1.id}`);
  p1Editor.onLock(p1InitialLock.holder, p1Editor.conn);
  p1Editor.dirty = true;
  assert.equal(p1Editor.mine(), true);

  // 2. p2 sends an in-flight lock(force: true).
  p2.send({ id: 20, t: "lock", room: "Ticket:80", scope: "fields", force: true });
  const p2ForceWireId = ws.sent.at(-1)!.id!;

  // 3. While p2's force takeover is in flight:
  //    - p1 renews with lock(force: false)
  //    - p3 tries lock(force: false)
  //    - late tab p4 joins and receives replayRoomState
  //    All three must see the server-confirmed owner (p1), never unconfirmed p2!
  p1.send({ id: 11, t: "lock", room: "Ticket:80", scope: "fields", force: false });
  const p1RenewReply = p1.messages.at(-1) as { id?: number; t?: string; holder: Holder | null };
  assert.equal(p1RenewReply.t, "lock");
  assert.equal(p1RenewReply.id, 11);
  p1Editor.onLock(p1RenewReply.holder, p1Editor.conn);

  p3.send({ id: 30, t: "lock", room: "Ticket:80", scope: "fields", force: false });
  const p3Reply = p3.messages.at(-1) as { id?: number; t?: string; holder: Holder | null };
  assert.equal(p3Reply.holder?.conn, `srv-lk:${p1.id}`, "sibling must see confirmed owner p1 while p2 force takeover is in flight");

  const p4 = makePort(hub);
  p4.open();
  p4.send({ id: 40, t: "sub", room: "Ticket:80" });
  const p4ReplayLock = p4.messages.find((m) => m.t === "lock" && m.scope === "fields") as { holder: Holder | null } | undefined;
  assert.equal(p4ReplayLock?.holder?.conn, `srv-lk:${p1.id}`, "late-joining tab must see confirmed owner p1");
  p4.close();

  // 4. Now p2's force takeover FAILS upstream (e.g. forbidden / rate_limited).
  ws.serverSays({ id: p2ForceWireId, t: "error", code: "forbidden", message: "cannot take over" });
  assert.equal(p1Editor.lost, false, "failed force takeover must never permanently latch p1 EditorState.lost");
  const p1LatestLock = [...p1.messages].reverse().find((m) => m.t === "lock" && m.scope === "fields") as { holder: Holder | null };
  assert.equal(p1LatestLock.holder?.conn, `srv-lk:${p1.id}`, "p1 must still see itself as lock holder after p2 force takeover fails");

  // 5. Overlapping force takeovers (p2 then p3 both fail): rollback must restore confirmed owner p1, NOT already-failed p2!
  p2.send({ id: 21, t: "lock", room: "Ticket:80", scope: "fields", force: true });
  const overlapP2 = ws.sent.at(-1)!.id!;
  p3.send({ id: 31, t: "lock", room: "Ticket:80", scope: "fields", force: true });
  const overlapP3 = ws.sent.at(-1)!.id!;
  ws.serverSays({ id: overlapP2, t: "error", code: "internal", message: "transient" });
  ws.serverSays({ id: overlapP3, t: "error", code: "internal", message: "transient" });
  // p1 must still be recognized as localLockOwner and able to unlock upstream.
  const unlocksBefore = ws.sent.filter((m) => m.t === "unlock").length;
  p1.send({ id: 12, t: "unlock", room: "Ticket:80", scope: "fields" });
  assert.equal(ws.sent.filter((m) => m.t === "unlock").length, unlocksBefore + 1, "p1 must remain owner and unlock upstream after overlapping failed force takeovers");
  ws.serverSays({ t: "lock", room: "Ticket:80", scope: "fields", holder: null });

  // 6. When a force takeover SUCCEEDS, confirmed owner transfers to p2 and broadcasts srv-lk:p2 to all tabs.
  p1.send({ id: 13, t: "lock", room: "Ticket:80", scope: "fields", force: false });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "lock", room: "Ticket:80", scope: "fields", holder: { conn: "srv-lk", id: 7, name: "Alice", since: 110 } });
  p2.send({ id: 22, t: "lock", room: "Ticket:80", scope: "fields", force: true });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "lock", room: "Ticket:80", scope: "fields", holder: { conn: "srv-lk", id: 7, name: "Alice", since: 111 } });
  assert.equal((p1.messages.at(-1) as { holder: Holder | null }).holder?.conn, `srv-lk:${p2.id}`, "confirmed force takeover updates p1 to p2");
  assert.equal((p2.messages.at(-1) as { holder: Holder | null }).holder?.conn, `srv-lk:${p2.id}`, "confirmed force takeover updates p2 to p2");

  // 7. Remote unlock race: remote Bob holds lock, p1 sends force lock, Bob unlocks (holder: null) in flight,
  //    then server confirms p1's lock -> p1 MUST see srv-lk:p1 (not srv-lk:other) and be able to unlock!
  ws.serverSays({ t: "lock", room: "Ticket:80", scope: "fields", holder: { conn: "bob-1", id: 8, name: "Bob", since: 120 } });
  p1.send({ id: 14, t: "lock", room: "Ticket:80", scope: "fields", force: true });
  const raceWireId = ws.sent.at(-1)!.id!;
  ws.serverSays({ t: "lock", room: "Ticket:80", scope: "fields", holder: null });
  ws.serverSays({ id: raceWireId, t: "lock", room: "Ticket:80", scope: "fields", holder: { conn: "srv-lk", id: 7, name: "Alice", since: 121 } });
  assert.equal(
    (p1.messages.at(-1) as { holder: Holder | null }).holder?.conn,
    `srv-lk:${p1.id}`,
    "lock reply after transient remote unlock must restore p1 ownership instead of virtualizing as srv-lk:other",
  );

  // 8. Confirmed owner p1 closes while p2's force takeover is in flight, and p2 then fails upstream ->
  //    SharedHub must unlock the orphaned upstream lock so it is not stranded until TTL expiry.
  p2.send({ id: 23, t: "lock", room: "Ticket:80", scope: "fields", force: true });
  const orphanForceId = ws.sent.at(-1)!.id!;
  const unlocksBeforeLeave = ws.sent.filter((m) => m.t === "unlock").length;
  p1.close();
  assert.equal(ws.sent.filter((m) => m.t === "unlock").length, unlocksBeforeLeave, "departing p1 must not race an unlock ahead of in-flight p2 force takeover");
  ws.serverSays({ id: orphanForceId, t: "error", code: "forbidden", message: "denied" });
  assert.equal(
    ws.sent.filter((m) => m.t === "unlock").length,
    unlocksBeforeLeave + 1,
    "failed force takeover after confirmed owner left must release orphaned server lock upstream",
  );

  p2.close();
  p3.close();
});

test("SharedHub reconciles localLockOwner when a racing sibling non-force lock settles behind confirmed owner", () => {
  FakeUpstream.all = [];
  const hub = new SharedHub((u) => new FakeUpstream(u));
  const p1 = makePort(hub);
  const p2 = makePort(hub);
  p1.open();
  const ws = FakeUpstream.all[0]!;
  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-rec1", ping_interval: 30, lock_ttl: 30 });
  p2.open();

  p1.send({ id: 1, t: "sub", room: "Ticket:81" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "subscribed", room: "Ticket:81" });
  p2.send({ id: 2, t: "sub", room: "Ticket:81" });

  // Remote Bob holds lock -> p1 sends force:true -> Bob unlocks (holder:null) -> p2 sends force:false
  // -> server confirms p1 (and treats p2 as renewal if forwarded). p1 MUST remain able to renew AND unlock upstream!
  ws.serverSays({ t: "lock", room: "Ticket:81", scope: "fields", holder: { conn: "bob-1", id: 8, name: "Bob", since: 10 } });
  p1.send({ id: 10, t: "lock", room: "Ticket:81", scope: "fields", force: true });
  const p1ForceWire = ws.sent.at(-1)!.id!;
  ws.serverSays({ t: "lock", room: "Ticket:81", scope: "fields", holder: null });
  const locksBeforeP2 = ws.sent.filter((m) => m.t === "lock").length;
  p2.send({ id: 20, t: "lock", room: "Ticket:81", scope: "fields", force: false });
  const p2Wire = ws.sent.filter((m) => m.t === "lock").length > locksBeforeP2 ? ws.sent.at(-1)!.id! : undefined;

  ws.serverSays({ id: p1ForceWire, t: "lock", room: "Ticket:81", scope: "fields", holder: { conn: "srv-rec1", id: 7, name: "Alice", since: 11 } });
  if (p2Wire !== undefined) {
    ws.serverSays({ id: p2Wire, t: "lock", room: "Ticket:81", scope: "fields", holder: { conn: "srv-rec1", id: 7, name: "Alice", since: 11 } });
  }

  const locksBeforeRenew = ws.sent.filter((m) => m.t === "lock").length;
  p1.send({ id: 11, t: "lock", room: "Ticket:81", scope: "fields", force: false });
  assert.equal(ws.sent.filter((m) => m.t === "lock").length, locksBeforeRenew + 1, "confirmed owner p1 must renew upstream after sibling lock race");
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "lock", room: "Ticket:81", scope: "fields", holder: { conn: "srv-rec1", id: 7, name: "Alice", since: 11 } });

  const unlocksBeforeP1 = ws.sent.filter((m) => m.t === "unlock").length;
  p1.send({ id: 12, t: "unlock", room: "Ticket:81", scope: "fields" });
  assert.equal(ws.sent.filter((m) => m.t === "unlock").length, unlocksBeforeP1 + 1, "confirmed owner p1 must unlock upstream after sibling lock race");

  p1.close();
  p2.close();
});

test("SharedHub does not release confirmed owner lock when an unconfirmed force claimant unlocks or closes", () => {
  FakeUpstream.all = [];
  const hub = new SharedHub((u) => new FakeUpstream(u));
  const p1 = makePort(hub);
  const p2 = makePort(hub);
  const p3 = makePort(hub);
  p1.open();
  const ws = FakeUpstream.all[0]!;
  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-rec2", ping_interval: 30, lock_ttl: 30 });
  p2.open();
  p3.open();

  p1.send({ id: 1, t: "sub", room: "Ticket:82" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "subscribed", room: "Ticket:82" });
  p2.send({ id: 2, t: "sub", room: "Ticket:82" });
  p3.send({ id: 3, t: "sub", room: "Ticket:82" });

  p1.send({ id: 10, t: "lock", room: "Ticket:82", scope: "fields", force: false, reason: "solution" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "lock", room: "Ticket:82", scope: "fields", holder: { conn: "srv-rec2", id: 7, name: "Alice", since: 20, reason: "solution" } });

  // 1. p2 sends force:true, then cancels with unlock before server replies.
  p2.send({ id: 21, t: "lock", room: "Ticket:82", scope: "fields", force: true });
  const cancelledForceWire = ws.sent.at(-1)!.id!;
  const unlocksBeforeCancel = ws.sent.filter((m) => m.t === "unlock").length;
  p2.send({ id: 22, t: "unlock", room: "Ticket:82", scope: "fields" });
  assert.equal(ws.sent.filter((m) => m.t === "unlock").length, unlocksBeforeCancel, "cancelling unconfirmed force takeover must NOT send unlock upstream");
  ws.serverSays({ id: cancelledForceWire, t: "lock", room: "Ticket:82", scope: "fields", holder: { conn: "srv-rec2", id: 7, name: "Alice", since: 20, reason: "solution" } });
  assert.equal((p1.messages.at(-1) as { holder: Holder | null }).holder?.conn, `srv-rec2:${p1.id}`, "cancelled force reply must keep p1 as confirmed holder");

  // 2. p3 sends force:true, then closes its tab before server replies.
  p3.send({ id: 31, t: "lock", room: "Ticket:82", scope: "fields", force: true });
  const closedForceWire = ws.sent.at(-1)!.id!;
  const unlocksBeforeClose = ws.sent.filter((m) => m.t === "unlock").length;
  p3.close();
  assert.equal(ws.sent.filter((m) => m.t === "unlock").length, unlocksBeforeClose, "closing unconfirmed force claimant must NOT send unlock upstream");
  ws.serverSays({ id: closedForceWire, t: "lock", room: "Ticket:82", scope: "fields", holder: { conn: "srv-rec2", id: 7, name: "Alice", since: 20, reason: "solution" } });
  assert.equal((p1.messages.at(-1) as { holder: Holder | null }).holder?.conn, `srv-rec2:${p1.id}`, "closed force claimant reply must keep p1 as confirmed holder");

  // p1 can still renew and unlock upstream cleanly.
  const locksBeforeRenew = ws.sent.filter((m) => m.t === "lock").length;
  p1.send({ id: 11, t: "lock", room: "Ticket:82", scope: "fields", force: false, reason: "solution" });
  assert.equal(ws.sent.filter((m) => m.t === "lock").length, locksBeforeRenew + 1, "p1 must still renew upstream after cancelled/closed force claimants");

  p1.close();
  p2.close();
});

test("SharedHub never virtualizes unconfirmed force claimants after confirmed owner leaves", () => {
  FakeUpstream.all = [];
  const hub = new SharedHub((u) => new FakeUpstream(u));
  const p1 = makePort(hub);
  const p2 = makePort(hub);
  p1.open();
  const ws = FakeUpstream.all[0]!;
  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-rec3", ping_interval: 30, lock_ttl: 30 });
  p2.open();

  p1.send({ id: 1, t: "sub", room: "Ticket:83" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "subscribed", room: "Ticket:83" });
  p2.send({ id: 2, t: "sub", room: "Ticket:83" });

  // Departing confirmed owner while p2's force:true is in flight: late joiner p3 must NOT see unconfirmed p2 before server confirms.
  p1.send({ id: 10, t: "lock", room: "Ticket:83", scope: "fields", force: false });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "lock", room: "Ticket:83", scope: "fields", holder: { conn: "srv-rec3", id: 7, name: "Alice", since: 30 } });
  p2.send({ id: 20, t: "lock", room: "Ticket:83", scope: "fields", force: true });
  const p2ForceWire = ws.sent.at(-1)!.id!;
  p1.send({ id: 11, t: "unsub", room: "Ticket:83" });
  const p3 = makePort(hub);
  p3.open();
  p3.send({ id: 30, t: "sub", room: "Ticket:83" });
  const p3Replay = p3.messages.find((m) => m.t === "lock" && m.scope === "fields") as { holder: Holder | null } | undefined;
  assert.notEqual(p3Replay?.holder?.conn, `srv-rec3:${p2.id}`, "late joiner must not see unconfirmed force claimant p2 before server confirms");
  ws.serverSays({ id: p2ForceWire, t: "lock", room: "Ticket:83", scope: "fields", holder: { conn: "srv-rec3", id: 7, name: "Alice", since: 31 } });
  assert.equal((p3.messages.at(-1) as { holder: Holder | null }).holder?.conn, `srv-rec3:${p2.id}`, "once server confirms p2, p3 sees p2");

  p1.close();
  p2.close();
  p3.close();
});

test("SharedHub requires room membership for lock ownership when port unsubscribes while still attached to another room", () => {
  FakeUpstream.all = [];
  const hub = new SharedHub((u) => new FakeUpstream(u));
  const p1 = makePort(hub);
  const p2 = makePort(hub);
  p1.open();
  const ws = FakeUpstream.all[0]!;
  ws.serverSays({ t: "hello", user: { id: 7, name: "Alice" }, conn: "srv-rec4", ping_interval: 30, lock_ttl: 30 });
  p2.open();

  p1.send({ id: 1, t: "sub", room: "Ticket:84" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "subscribed", room: "Ticket:84" });
  p2.send({ id: 2, t: "sub", room: "Ticket:84" });
  p2.send({ id: 3, t: "sub", room: "Ticket:85" });
  ws.serverSays({ id: ws.sent.at(-1)!.id, t: "subscribed", room: "Ticket:85" });

  // p2 requests lock on Ticket:84, then unsubscribes from Ticket:84 while staying subscribed to Ticket:85.
  p2.send({ id: 20, t: "lock", room: "Ticket:84", scope: "fields", force: false });
  const staleP2LockWire = ws.sent.at(-1)!.id!;
  const unlocksBeforeUnsub = ws.sent.filter((m) => m.t === "unlock" && m.room === "Ticket:84").length;
  p2.send({ id: 21, t: "unsub", room: "Ticket:84" });
  assert.equal(ws.sent.filter((m) => m.t === "unlock" && m.room === "Ticket:84").length, unlocksBeforeUnsub + 1, "unsubscribing sole claimant sends unlock upstream");
  const unlockWire = ws.sent.at(-1)!.id!;

  // Stale lock reply arrives before unlock reply: p2 is still in ports (on Ticket:85) but left Ticket:84!
  ws.serverSays({ id: staleP2LockWire, t: "lock", room: "Ticket:84", scope: "fields", holder: { conn: "srv-rec4", id: 7, name: "Alice", since: 40 } });
  assert.notEqual(
    (p1.messages.at(-1) as { holder: Holder | null }).holder?.conn,
    `srv-rec4:${p2.id}`,
    "port that unsubscribed from Ticket:84 must never become holder while still attached to Ticket:85",
  );
  // p1 must NOT be blocked by departed p2 on Ticket:84.
  const locksBeforeP1 = ws.sent.filter((m) => m.t === "lock" && m.room === "Ticket:84").length;
  p1.send({ id: 10, t: "lock", room: "Ticket:84", scope: "fields", force: false });
  assert.equal(ws.sent.filter((m) => m.t === "lock" && m.room === "Ticket:84").length, locksBeforeP1 + 1, "p1 must be allowed to request lock upstream after p2 left Ticket:84");
  const p1LockWire = ws.sent.at(-1)!.id!;
  ws.serverSays({ id: unlockWire, t: "lock", room: "Ticket:84", scope: "fields", holder: null });
  ws.serverSays({ id: p1LockWire, t: "lock", room: "Ticket:84", scope: "fields", holder: { conn: "srv-rec4", id: 7, name: "Alice", since: 41 } });
  assert.equal((p1.messages.at(-1) as { holder: Holder | null }).holder?.conn, `srv-rec4:${p1.id}`, "p1 acquires lock cleanly");

  p1.close();
  p2.close();
});
