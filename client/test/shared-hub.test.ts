import assert from "node:assert/strict";
import { test } from "node:test";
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
