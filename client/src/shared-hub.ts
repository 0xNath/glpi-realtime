import { type ClientMsg, parse, type ServerMsg, type ServerMsgOf, VERSION } from "./protocol.ts";

/**
 * Pure WebSocket multiplexer shared across browser tabs inside a `SharedWorker`.
 *
 * Keeps ONE upstream WebSocket per browser profile while giving every connected tab
 * (`MessagePort`) an isolated virtual connection ID (`${realConn}:${portId}`) so that
 * locks, drafts, and handoffs between two tabs of the same browser work identically to
 * separate connections.
 *
 * Also deduplicates room subscriptions (`sub`/`unsub` refcounting), `watch` room sets
 * (union), `activity` state (OR across tabs), and server `regrant` requests (sent to one
 * tab instead of N).
 */

export const MAX_WATCHED_ROOMS = 200;

export interface PortLike {
  postMessage(msg: unknown): void;
}

export interface UpstreamSocket {
  send(data: string): void;
  close(code?: number): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
}

export type UpstreamSocketFactory = (url: string) => UpstreamSocket;

export type PortToWorker =
  | { type: "open"; url: string }
  | { type: "send"; text: string }
  | { type: "close"; code?: number };

export type WorkerToPort =
  | { type: "ready" }
  | { type: "message"; text: string }
  | { type: "close"; code: number };

interface PortState {
  readonly id: string;
  readonly port: PortLike;
  readonly rooms: Set<string>;
  watched: string[];
  active: boolean;
  /** Room `sub` requests currently awaiting server `subscribed` reply. */
  readonly waitingSubs: Map<string, number | undefined>;
}

interface PendingWireReq {
  readonly portId: string;
  readonly clientId: number | undefined;
  readonly room?: string;
  readonly kind?: string;
}

type LockKey = string; // `${room}:${scope}`
type DraftKey = string; // `${room}:${kind}:${draft_id}`

function lockKey(room: string, scope: string): LockKey {
  return `${room}:${scope}`;
}

function draftKey(room: string, kind: string, draftId?: string): DraftKey {
  return `${room}:${kind}:${draftId || "default"}`;
}

export class SharedHub {
  private readonly openSocket: UpstreamSocketFactory;
  private readonly ports = new Map<string, PortState>();
  private nextPortNum = 1;
  private nextWireId = 1;

  private ws: UpstreamSocket | null = null;
  private hello: ServerMsgOf<"hello"> | null = null;
  private lastSentActive = true;
  private lastSentWatchKey = "";

  private readonly joinedRooms = new Set<string>();
  private readonly roomPorts = new Map<string, Set<string>>();
  private readonly pendingWire = new Map<number, PendingWireReq>();
  private readonly presenceCache = new Map<string, ServerMsgOf<"presence">>();
  private readonly lockCache = new Map<LockKey, ServerMsgOf<"lock">>();
  private readonly localLockOwner = new Map<LockKey, string>();
  private readonly draftInfos = new Map<DraftKey, ServerMsgOf<"draft_info">>();
  private readonly localDraftOwner = new Map<DraftKey, string>();
  private readonly regrantPending = new Set<string>();

  constructor(openSocket: UpstreamSocketFactory) {
    this.openSocket = openSocket;
  }

  /** Registers a new tab port and returns its unique port ID. */
  attach(port: PortLike): string {
    const id = `p${this.nextPortNum++}`;
    this.ports.set(id, { id, port, rooms: new Set(), watched: [], active: true, waitingSubs: new Map() });
    this.post(id, { type: "ready" });
    return id;
  }

  /** Detaches a closed or dead tab port and cleans up its subscriptions, locks, and drafts. */
  detach(portId: string): void {
    const p = this.ports.get(portId);
    if (!p) return;
    this.ports.delete(portId);

    for (const room of p.rooms) {
      this.leaveRoomForPort(portId, room);
    }
    this.releasePortDrafts(portId);
    this.syncWatch();
    this.syncActivity();

    if (this.ports.size === 0 && this.ws) {
      const ws = this.ws;
      this.resetUpstream();
      try {
        ws.close(1000);
      } catch {
        /* ignore */
      }
    }
  }

  /** Handles one control/data message from a tab port. */
  fromPort(portId: string, raw: unknown): void {
    const p = this.ports.get(portId);
    if (!p || !raw || typeof raw !== "object") return;
    const msg = raw as Partial<PortToWorker>;
    if (msg.type === "open" && typeof msg.url === "string" && msg.url) {
      this.handleOpen(p, msg.url);
      return;
    }
    if (msg.type === "close") {
      this.detach(portId);
      return;
    }
    if (msg.type === "send" && typeof msg.text === "string") {
      this.handleClientSend(p, msg.text);
    }
  }

  /** Visible in tests. */
  get portCount(): number {
    return this.ports.size;
  }

  /** Visible in tests. */
  get isUpstreamOpen(): boolean {
    return this.ws !== null && this.hello !== null;
  }

  private handleOpen(p: PortState, url: string): void {
    if (this.ws && this.hello) {
      // Upstream already greeted: send virtualized hello immediately (zero handshake wait).
      this.sendMsgToPort(p.id, this.virtualize(this.hello, p.id));
      return;
    }
    if (this.ws) {
      // Upstream handshake already in progress: wait for its `hello` broadcast.
      return;
    }
    let ws: UpstreamSocket;
    try {
      ws = this.openSocket(url);
    } catch {
      this.post(p.id, { type: "close", code: 1006 });
      return;
    }
    this.ws = ws;
    ws.onmessage = (ev) => this.handleUpstreamMessage(ws, ev.data);
    ws.onclose = (ev) => this.handleUpstreamClose(ws, ev.code);
  }

  private handleClientSend(p: PortState, text: string): void {
    if (!this.ws) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const wire = parsed as ClientMsg & { v?: number; id?: number };
    const clientId = typeof wire.id === "number" ? wire.id : undefined;

    switch (wire.t) {
      case "sub": {
        const room = wire.room;
        p.rooms.add(room);
        let set = this.roomPorts.get(room);
        if (!set) {
          set = new Set();
          this.roomPorts.set(room, set);
        }
        set.add(p.id);
        if (this.joinedRooms.has(room) && !this.regrantPending.has(room)) {
          // Room already subscribed upstream: replay subscribed + cached state locally.
          this.sendMsgToPort(p.id, { v: VERSION, ...(clientId !== undefined ? { id: clientId } : {}), t: "subscribed", room });
          this.replayRoomState(p.id, room);
          return;
        }
        p.waitingSubs.set(room, clientId);
        if (this.regrantPending.has(room) || set.size === 1) {
          this.regrantPending.delete(room);
          this.sendUpstream(wire, { portId: p.id, clientId, room, kind: "sub" });
        }
        return;
      }
      case "unsub": {
        this.leaveRoomForPort(p.id, wire.room);
        return;
      }
      case "watch": {
        p.watched = Array.isArray(wire.rooms) ? wire.rooms.filter((r): r is string => typeof r === "string") : [];
        this.syncWatch();
        // Replay cached presence for watched rooms already known by the worker.
        for (const room of p.watched) {
          const cached = this.presenceCache.get(room);
          if (cached) this.sendMsgToPort(p.id, cached);
        }
        return;
      }
      case "activity": {
        p.active = Boolean(wire.active);
        this.syncActivity();
        return;
      }
      case "lock": {
        const scope = wire.scope ?? "fields";
        const key = lockKey(wire.room, scope);
        const currentOwner = this.localLockOwner.get(key);
        if (currentOwner && currentOwner !== p.id && !wire.force) {
          // Another tab in this browser already holds the lock: report its virtual holder.
          const cached = this.lockCache.get(key);
          if (cached) {
            this.sendMsgToPort(p.id, { ...this.virtualize(cached, p.id), ...(clientId !== undefined ? { id: clientId } : {}) });
            return;
          }
        }
        this.localLockOwner.set(key, p.id);
        this.sendUpstream(wire, { portId: p.id, clientId, room: wire.room, kind: "lock" });
        return;
      }
      case "unlock": {
        const scope = wire.scope ?? "fields";
        const key = lockKey(wire.room, scope);
        if (this.localLockOwner.get(key) !== p.id) return;
        this.localLockOwner.delete(key);
        this.sendUpstream(wire, { portId: p.id, clientId, room: wire.room });
        return;
      }
      case "draft":
      case "draft_patch":
      case "draft_take": {
        const key = draftKey(wire.room, wire.kind, wire.draft_id);
        this.localDraftOwner.set(key, p.id);
        this.sendUpstream(wire, { portId: p.id, clientId, room: wire.room });
        return;
      }
      case "draft_end": {
        const key = draftKey(wire.room, wire.kind, wire.draft_id);
        if (this.localDraftOwner.get(key) === p.id) this.localDraftOwner.delete(key);
        this.sendUpstream(wire, { portId: p.id, clientId, room: wire.room });
        return;
      }
      case "draft_request": {
        const key = draftKey(wire.room, wire.kind, wire.draft_id);
        const owner = this.localDraftOwner.get(key);
        if (owner && owner !== p.id && this.hello) {
          // Intra-browser draft handoff request: notify the sibling writer tab directly.
          this.sendMsgToPort(owner, {
            v: VERSION,
            t: "draft_request",
            room: wire.room,
            kind: wire.kind,
            draft_id: wire.draft_id ?? "default",
            by: { id: this.hello.user.id, name: this.hello.user.name, conn: `${this.hello.conn}:${p.id}` },
          });
          return;
        }
        this.sendUpstream(wire, { portId: p.id, clientId, room: wire.room });
        return;
      }
      case "draft_handoff": {
        const prefix = this.hello ? `${this.hello.conn}:` : "";
        if (prefix && typeof wire.to_conn === "string" && wire.to_conn.startsWith(prefix)) {
          const targetPortId = wire.to_conn.slice(prefix.length);
          const key = draftKey(wire.room, wire.kind, wire.draft_id);
          if (this.ports.has(targetPortId)) {
            this.localDraftOwner.set(key, targetPortId);
            const info = this.draftInfos.get(key);
            if (info) {
              for (const pid of this.roomPorts.get(wire.room) ?? []) {
                this.sendMsgToPort(pid, this.virtualize(info, pid));
              }
            }
          }
          return;
        }
        this.sendUpstream(wire, { portId: p.id, clientId, room: wire.room });
        return;
      }
      case "compose":
      case "draft_watch":
      case "draft_image_put":
      case "draft_image_get":
      case "ping": {
        this.sendUpstream(wire, { portId: p.id, clientId });
        return;
      }
    }
  }

  private handleUpstreamMessage(ws: UpstreamSocket, raw: unknown): void {
    if (ws !== this.ws) return;
    const msg = parse(raw);
    if (!msg) return;

    const pending = msg.id !== undefined ? this.pendingWire.get(msg.id) : undefined;
    if (msg.id !== undefined) this.pendingWire.delete(msg.id);

    switch (msg.t) {
      case "hello": {
        this.hello = msg;
        this.joinedRooms.clear();
        this.presenceCache.clear();
        this.lockCache.clear();
        this.localLockOwner.clear();
        this.draftInfos.clear();
        this.localDraftOwner.clear();
        this.regrantPending.clear();
        this.lastSentActive = true;
        this.lastSentWatchKey = "";
        for (const p of this.ports.values()) {
          p.rooms.clear();
          p.waitingSubs.clear();
          this.sendMsgToPort(p.id, this.virtualize(msg, p.id));
        }
        this.roomPorts.clear();
        return;
      }
      case "subscribed": {
        this.joinedRooms.add(msg.room);
        this.regrantPending.delete(msg.room);
        for (const pid of this.roomPorts.get(msg.room) ?? []) {
          const port = this.ports.get(pid);
          if (!port) continue;
          const cid = port.waitingSubs.has(msg.room) ? port.waitingSubs.get(msg.room) : pending?.portId === pid ? pending.clientId : undefined;
          port.waitingSubs.delete(msg.room);
          this.sendMsgToPort(pid, { ...msg, ...(cid !== undefined ? { id: cid } : {}) });
        }
        return;
      }
      case "unsubscribed": {
        if (msg.reason === "forbidden") {
          this.joinedRooms.delete(msg.room);
          this.clearRoomCaches(msg.room);
        }
        for (const pid of this.roomPorts.get(msg.room) ?? []) {
          const port = this.ports.get(pid);
          if (port && msg.reason === "forbidden") port.rooms.delete(msg.room);
          this.sendMsgToPort(pid, msg);
        }
        if (msg.reason === "forbidden") this.roomPorts.delete(msg.room);
        return;
      }
      case "presence": {
        this.presenceCache.set(msg.room, msg);
        const delivered = new Set<string>();
        for (const pid of this.roomPorts.get(msg.room) ?? []) {
          delivered.add(pid);
          this.sendMsgToPort(pid, msg);
        }
        for (const p of this.ports.values()) {
          if (!delivered.has(p.id) && p.watched.includes(msg.room)) {
            this.sendMsgToPort(p.id, msg);
          }
        }
        return;
      }
      case "lock": {
        const key = lockKey(msg.room, msg.scope);
        this.lockCache.set(key, msg);
        if (!msg.holder || (this.hello && msg.holder.conn !== this.hello.conn)) {
          this.localLockOwner.delete(key);
        }
        for (const pid of this.roomPorts.get(msg.room) ?? []) {
          const out = this.virtualize(msg, pid);
          const base: ServerMsgOf<"lock"> = { v: out.v, t: "lock", room: out.room, scope: out.scope, holder: out.holder };
          if (pending?.portId === pid && pending.clientId !== undefined) base.id = pending.clientId;
          this.sendMsgToPort(pid, base);
        }
        return;
      }
      case "draft_info": {
        const key = draftKey(msg.room, msg.kind, msg.draft_id);
        if (msg.writer) {
          this.draftInfos.set(key, msg);
          if (this.hello && msg.writer.conn !== this.hello.conn) {
            this.localDraftOwner.delete(key);
          }
        } else {
          this.draftInfos.delete(key);
          this.localDraftOwner.delete(key);
        }
        for (const pid of this.roomPorts.get(msg.room) ?? []) {
          this.sendMsgToPort(pid, this.virtualize(msg, pid));
        }
        return;
      }
      case "draft": {
        if (pending) {
          const out = this.virtualize(msg, pending.portId);
          this.sendMsgToPort(pending.portId, { ...out, ...(pending.clientId !== undefined ? { id: pending.clientId } : {}) });
        } else {
          for (const pid of this.roomPorts.get(msg.room) ?? []) {
            this.sendMsgToPort(pid, this.virtualize(msg, pid));
          }
        }
        return;
      }
      case "draft_request": {
        const key = draftKey(msg.room, msg.kind, msg.draft_id);
        const owner = this.localDraftOwner.get(key);
        if (owner && this.ports.has(owner)) {
          this.sendMsgToPort(owner, this.virtualize(msg, owner));
        } else {
          for (const pid of this.roomPorts.get(msg.room) ?? []) {
            this.sendMsgToPort(pid, this.virtualize(msg, pid));
          }
        }
        return;
      }
      case "draft_image":
      case "draft_image_ok":
      case "pong": {
        if (pending) {
          this.sendMsgToPort(pending.portId, { ...msg, ...(pending.clientId !== undefined ? { id: pending.clientId } : {}) });
        }
        return;
      }
      case "error": {
        if (pending) {
          this.sendMsgToPort(pending.portId, { ...msg, ...(pending.clientId !== undefined ? { id: pending.clientId } : {}) });
          if (pending.kind === "sub" && pending.room) {
            // Propagate subscription errors to any other ports waiting on the same room.
            for (const pid of this.roomPorts.get(pending.room) ?? []) {
              if (pid === pending.portId) continue;
              const port = this.ports.get(pid);
              if (port?.waitingSubs.has(pending.room)) {
                const cid = port.waitingSubs.get(pending.room);
                port.waitingSubs.delete(pending.room);
                this.sendMsgToPort(pid, { ...msg, ...(cid !== undefined ? { id: cid } : {}) });
              }
            }
          }
        } else {
          for (const pid of this.ports.keys()) this.sendMsgToPort(pid, msg);
        }
        return;
      }
      case "regrant": {
        // Deduplicate ajax/grant.php: ask ONLY ONE subscribed tab to refresh the grant.
        const subs = this.roomPorts.get(msg.room);
        if (!subs || subs.size === 0) return;
        this.regrantPending.add(msg.room);
        const first = subs.values().next().value;
        if (first) this.sendMsgToPort(first, msg);
        return;
      }
      case "event": {
        for (const pid of this.roomPorts.get(msg.room) ?? []) {
          this.sendMsgToPort(pid, msg);
        }
        return;
      }
      case "changed": {
        const delivered = new Set<string>();
        for (const pid of this.roomPorts.get(msg.room) ?? []) {
          delivered.add(pid);
          this.sendMsgToPort(pid, msg);
        }
        for (const p of this.ports.values()) {
          if (!delivered.has(p.id) && p.watched.includes(msg.room)) {
            this.sendMsgToPort(p.id, msg);
          }
        }
        return;
      }
      case "watching": {
        const active = new Set(msg.rooms);
        for (const p of this.ports.values()) {
          if (p.watched.length === 0) continue;
          const rooms = p.watched.filter((r) => active.has(r));
          this.sendMsgToPort(p.id, { v: VERSION, t: "watching", rooms });
        }
        return;
      }
      case "notification":
      case "resync":
      case "bye": {
        // Broadcast to every tab.
        for (const pid of this.ports.keys()) this.sendMsgToPort(pid, msg);
        return;
      }
    }
  }

  private handleUpstreamClose(ws: UpstreamSocket, code: number): void {
    if (ws !== this.ws) return;
    this.resetUpstream();
    for (const pid of Array.from(this.ports.keys())) {
      this.post(pid, { type: "close", code });
    }
  }

  private resetUpstream(): void {
    this.ws = null;
    this.hello = null;
    this.joinedRooms.clear();
    this.pendingWire.clear();
    this.presenceCache.clear();
    this.lockCache.clear();
    this.localLockOwner.clear();
    this.draftInfos.clear();
    this.localDraftOwner.clear();
    this.regrantPending.clear();
    this.lastSentActive = true;
    this.lastSentWatchKey = "";
  }

  private leaveRoomForPort(portId: string, room: string): void {
    const p = this.ports.get(portId);
    p?.rooms.delete(room);
    p?.waitingSubs.delete(room);

    // Release any lock owned by this port in `room`.
    for (const scope of ["fields", "solution"] as const) {
      const key = lockKey(room, scope);
      if (this.localLockOwner.get(key) === portId) {
        this.localLockOwner.delete(key);
        if (this.ws && this.joinedRooms.has(room)) {
          this.sendUpstream({ t: "unlock", room, ...(scope !== "fields" ? { scope } : {}) }, { portId, clientId: undefined, room });
        }
      }
    }

    const set = this.roomPorts.get(room);
    if (!set) return;
    set.delete(portId);
    if (set.size === 0) {
      this.roomPorts.delete(room);
      this.regrantPending.delete(room);
      if (this.joinedRooms.delete(room) && this.ws) {
        this.sendUpstream({ t: "unsub", room }, { portId, clientId: undefined, room });
      }
      this.clearRoomCaches(room);
    }
  }

  private releasePortDrafts(portId: string): void {
    for (const [key, owner] of Array.from(this.localDraftOwner.entries())) {
      if (owner !== portId) continue;
      // Mark the draft as away so sibling tabs on the same ticket can take it over cleanly.
      this.localDraftOwner.set(key, "away");
      const info = this.draftInfos.get(key);
      if (info) {
        const updated: ServerMsgOf<"draft_info"> = { ...info, away: true };
        this.draftInfos.set(key, updated);
        for (const pid of this.roomPorts.get(info.room) ?? []) {
          this.sendMsgToPort(pid, this.virtualize(updated, pid));
        }
      }
    }
  }

  private clearRoomCaches(room: string): void {
    this.presenceCache.delete(room);
    this.lockCache.delete(lockKey(room, "fields"));
    this.lockCache.delete(lockKey(room, "solution"));
    this.localLockOwner.delete(lockKey(room, "fields"));
    this.localLockOwner.delete(lockKey(room, "solution"));
    for (const key of Array.from(this.draftInfos.keys())) {
      if (key.startsWith(`${room}:`)) {
        this.draftInfos.delete(key);
        this.localDraftOwner.delete(key);
      }
    }
  }

  private replayRoomState(portId: string, room: string): void {
    const pres = this.presenceCache.get(room);
    if (pres) this.sendMsgToPort(portId, pres);
    for (const scope of ["fields", "solution"] as const) {
      const lk = this.lockCache.get(lockKey(room, scope));
      if (lk) this.sendMsgToPort(portId, this.virtualize(lk, portId));
    }
    for (const [key, info] of this.draftInfos.entries()) {
      if (key.startsWith(`${room}:`)) {
        this.sendMsgToPort(portId, this.virtualize(info, portId));
      }
    }
  }

  private syncWatch(): void {
    if (!this.ws || !this.hello) return;
    const union = new Set<string>();
    for (const p of this.ports.values()) {
      for (const r of p.watched) {
        union.add(r);
        if (union.size >= MAX_WATCHED_ROOMS) break;
      }
      if (union.size >= MAX_WATCHED_ROOMS) break;
    }
    const rooms = Array.from(union).sort();
    const key = rooms.join(",");
    if (key === this.lastSentWatchKey) return;
    this.lastSentWatchKey = key;
    this.sendUpstream({ t: "watch", rooms }, { portId: "", clientId: undefined });
  }

  private syncActivity(): void {
    if (!this.ws || !this.hello) return;
    let anyActive = false;
    for (const p of this.ports.values()) {
      if (p.active) {
        anyActive = true;
        break;
      }
    }
    if (anyActive === this.lastSentActive) return;
    this.lastSentActive = anyActive;
    this.sendUpstream({ t: "activity", active: anyActive }, { portId: "", clientId: undefined });
  }

  private virtualize<T extends ServerMsg>(msg: T, portId: string): T {
    const realConn = this.hello?.conn;
    if (!realConn) return msg;
    if (msg.t === "hello") {
      return { ...msg, conn: `${realConn}:${portId}` };
    }
    if (msg.t === "lock" && msg.holder && msg.holder.conn === realConn) {
      const owner = this.localLockOwner.get(lockKey(msg.room, msg.scope)) ?? "other";
      return { ...msg, holder: { ...msg.holder, conn: `${realConn}:${owner}` } };
    }
    if (msg.t === "draft_info" && msg.writer && msg.writer.conn === realConn) {
      const owner = this.localDraftOwner.get(draftKey(msg.room, msg.kind, msg.draft_id)) ?? "away";
      return { ...msg, writer: { ...msg.writer, conn: `${realConn}:${owner}` } };
    }
    if (msg.t === "draft" && msg.draft?.writer && msg.draft.writer.conn === realConn) {
      const owner = this.localDraftOwner.get(draftKey(msg.room, msg.kind, msg.draft_id)) ?? "away";
      return { ...msg, draft: { ...msg.draft, writer: { ...msg.draft.writer, conn: `${realConn}:${owner}` } } };
    }
    return msg;
  }

  private sendUpstream(msg: ClientMsg, req: PendingWireReq): void {
    if (!this.ws) return;
    const wireId = this.nextWireId++;
    if (req.portId) {
      // Bound pending map in case the server never replies to fire-and-forget messages.
      if (this.pendingWire.size >= 512) {
        const oldest = this.pendingWire.keys().next().value;
        if (oldest !== undefined) this.pendingWire.delete(oldest);
      }
      this.pendingWire.set(wireId, req);
    }
    this.ws.send(JSON.stringify({ v: VERSION, id: wireId, ...msg }));
  }

  private sendMsgToPort(portId: string, msg: ServerMsg): void {
    this.post(portId, { type: "message", text: JSON.stringify(msg) });
  }

  private post(portId: string, payload: WorkerToPort): void {
    const p = this.ports.get(portId);
    if (!p) return;
    try {
      p.port.postMessage(payload);
    } catch {
      this.detach(portId);
    }
  }
}
