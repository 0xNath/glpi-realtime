import { type ClientMsg, type LockScope, parse, type ServerMsg, type ServerMsgOf, VERSION } from "./protocol.ts";

/**
 * Pure WebSocket multiplexer shared across browser tabs inside a `SharedWorker`.
 *
 * Keeps ONE upstream WebSocket per browser profile while giving every connected tab
 * (`MessagePort`) an isolated virtual connection ID (`${realConn}:${portId}`) so that
 * locks, drafts, and handoffs between two tabs of the same browser work identically to
 * separate connections.
 *
 * Also deduplicates room subscriptions (`sub`/`unsub` refcounting), `watch` room sets
 * (union), `activity` state (OR across tabs), `draft_watch` / `compose` state, and server
 * `regrant` requests (sent to one tab instead of N, with automatic failover if it closes).
 */

export const MAX_WATCHED_ROOMS = 200;
/** Interval between worker-to-port liveness pings (ms). */
export const PORT_HEARTBEAT_MS = 10_000;
/** Maximum silence from a port before it is pruned as a crashed/frozen tab (ms). */
export const PORT_STALE_MS = 30_000;
/** Close code sent by RealtimeClient when its missed-pong watchdog detects a dead socket. */
export const CLOSE_HEARTBEAT_TIMEOUT = 4008;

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
  | { type: "close"; code?: number }
  | { type: "pong"; ts: number };

export type WorkerToPort =
  | { type: "ready" }
  | { type: "message"; text: string }
  | { type: "close"; code: number }
  | { type: "ping"; ts: number };

interface PortState {
  readonly id: string;
  readonly port: PortLike;
  readonly rooms: Set<string>;
  watched: string[];
  opened: boolean;
  active: boolean;
  lastSeen: number;
  missedPings: number;
  /** Room `sub` requests currently awaiting server `subscribed` reply. */
  readonly waitingSubs: Map<string, number | undefined>;
}

interface PendingWireReq {
  readonly portId: string;
  readonly clientId: number | undefined;
  readonly room?: string | undefined;
  readonly kind?: string | undefined;
  readonly key?: string | undefined;
  readonly scope?: LockScope | undefined;
  readonly force?: boolean | undefined;
  readonly reason?: "solution" | "pending" | undefined;
  readonly prevOwner?: string | undefined;
  readonly wasWatcher?: boolean | undefined;
  cancelled?: boolean | undefined;
}

type LockKey = string; // `${room}:${scope}`
type DraftKey = string; // `${room}:${kind}:${draft_id}`

function lockKey(room: string, scope: string): LockKey {
  return `${room}:${scope}`;
}

function draftKey(room: string, kind: string, draftId?: string): DraftKey {
  return `${room}:${kind}:${draftId || "default"}`;
}

function withClientId<T extends ServerMsg>(msg: T, clientId: number | undefined): T {
  if (clientId !== undefined) return { ...msg, id: clientId };
  if (msg.id === undefined) return msg;
  const copy = { ...msg };
  delete copy.id;
  return copy;
}

function assertNever(_x: never): void {}

export class SharedHub {
  private readonly openSocket: UpstreamSocketFactory;
  private readonly now: () => number;
  private readonly ports = new Map<string, PortState>();
  private nextPortNum = 1;
  private nextWireId = 1;

  private ws: UpstreamSocket | null = null;
  private hello: ServerMsgOf<"hello"> | null = null;
  private lastUpstreamAt = 0;
  private upstreamPingIntervalMs = 0;
  private lastSentActive = true;
  private lastSentWatchKey = "";

  private readonly joinedRooms = new Set<string>();
  private readonly watchedRooms = new Set<string>();
  private readonly subInFlight = new Set<string>();
  private readonly roomPorts = new Map<string, Set<string>>();
  private readonly pendingWire = new Map<number, PendingWireReq>();
  private readonly presenceCache = new Map<string, ServerMsgOf<"presence">>();
  private readonly lockCache = new Map<LockKey, ServerMsgOf<"lock">>();
  /** Server-confirmed local owner of `lockCache` when `holder.conn === hello.conn`. */
  private readonly confirmedLockOwner = new Map<LockKey, string>();
  /** Confirmed or optimistic in-flight local lock claimant. */
  private readonly localLockOwner = new Map<LockKey, string>();
  private readonly localLockReason = new Map<LockKey, "solution" | "pending">();
  /** Sibling ports that received a synthetic in-flight lock holder and need rollback on upstream error. */
  private readonly syntheticLockPorts = new Map<LockKey, Set<string>>();
  private readonly draftInfos = new Map<DraftKey, ServerMsgOf<"draft_info">>();
  private readonly localDraftOwner = new Map<DraftKey, string>();
  private readonly pendingDraftRequesters = new Map<DraftKey, string>();
  /** One-shot remote-handoff delivery target awaiting server-pushed `ServerMsg::Draft`. */
  private readonly pendingHandoffDelivery = new Map<DraftKey, string>();
  private readonly draftWatchers = new Map<DraftKey, Set<string>>();
  private readonly roomComposers = new Map<string, Map<string, string>>();
  private readonly regrantPending = new Set<string>();
  private readonly regrantPort = new Map<string, string>();

  constructor(openSocket: UpstreamSocketFactory, now: () => number = () => Date.now()) {
    this.openSocket = openSocket;
    this.now = now;
  }

  /** Registers a new tab port and returns its unique port ID. */
  attach(port: PortLike): string {
    const id = `p${this.nextPortNum++}`;
    this.ports.set(id, {
      id,
      port,
      rooms: new Set(),
      watched: [],
      opened: false,
      active: true,
      lastSeen: this.now(),
      missedPings: 0,
      waitingSubs: new Map(),
    });
    this.post(id, { type: "ready" });
    return id;
  }

  /**
   * Prunes ports that stopped answering liveness pings (crashed/frozen tabs) and pings survivors.
   * Requires at least 2 consecutive missed pings plus `staleMs` elapsed so a single laptop
   * sleep/wake clock jump pings healthy tabs first instead of disconnecting everyone at once.
   */
  heartbeatPorts(staleMs = PORT_STALE_MS): number {
    const t = this.now();
    let pruned = 0;
    for (const [id, p] of Array.from(this.ports.entries())) {
      if (p.missedPings >= 2 && t - p.lastSeen > staleMs) {
        // Notify the port before detaching so a temporarily frozen tab automatically reconnects.
        try {
          p.port.postMessage({ type: "close", code: 1001 } satisfies WorkerToPort);
        } catch {
          /* port dead */
        }
        this.detach(id);
        pruned++;
      } else {
        p.missedPings++;
        this.post(id, { type: "ping", ts: t });
      }
    }
    return pruned;
  }

  /** Detaches a closed or dead tab port and cleans up its subscriptions, locks, and drafts. */
  detach(portId: string): void {
    const p = this.ports.get(portId);
    if (!p) return;
    this.ports.delete(portId);

    for (const room of Array.from(p.rooms)) {
      this.leaveRoomForPort(portId, room);
    }
    this.releasePortDrafts(portId);
    for (const [key, requester] of Array.from(this.pendingDraftRequesters.entries())) {
      if (requester === portId) this.pendingDraftRequesters.delete(key);
    }
    for (const [key, target] of Array.from(this.pendingHandoffDelivery.entries())) {
      if (target === portId) this.pendingHandoffDelivery.delete(key);
    }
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
    p.lastSeen = this.now();
    p.missedPings = 0;
    const msg = raw as Partial<PortToWorker>;
    if (msg.type === "pong") return;
    if (msg.type === "open" && typeof msg.url === "string" && msg.url) {
      this.handleOpen(p, msg.url);
      return;
    }
    if (msg.type === "close") {
      if (
        msg.code === CLOSE_HEARTBEAT_TIMEOUT &&
        this.ws &&
        this.hello &&
        this.upstreamPingIntervalMs > 0 &&
        this.now() - this.lastUpstreamAt >= this.upstreamPingIntervalMs
      ) {
        // A tab's missed-pong watchdog fired and the upstream socket has also been silent for
        // at least one ping interval: tear down the half-open upstream socket for all tabs.
        const dead = this.ws;
        this.handleUpstreamClose(dead, 1006);
        try {
          dead.close(1000);
        } catch {
          /* ignore */
        }
        return;
      }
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
    p.opened = true;
    if (this.ws && this.hello) {
      // Upstream already greeted: send virtualized hello immediately and sync activity (active OR).
      this.sendMsgToPort(p.id, this.virtualize(this.hello, p.id));
      this.syncActivity();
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
      this.ports.delete(p.id);
      return;
    }
    this.ws = ws;
    ws.onmessage = (ev) => this.handleUpstreamMessage(ws, ev.data);
    ws.onclose = (ev) => this.handleUpstreamClose(ws, ev.code);
  }

  private handleClientSend(p: PortState, text: string): void {
    if (!this.ws || !this.hello) return;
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
        if (this.joinedRooms.has(room) && !this.regrantPending.has(room) && !this.subInFlight.has(room)) {
          // Room already subscribed upstream: replay subscribed + cached state locally.
          this.sendMsgToPort(p.id, { v: VERSION, ...(clientId !== undefined ? { id: clientId } : {}), t: "subscribed", room });
          this.replayRoomState(p.id, room);
          return;
        }
        p.waitingSubs.set(room, clientId);
        if (this.regrantPending.has(room) && this.regrantPort.has(room) && this.regrantPort.get(room) !== p.id) {
          // Another port was chosen to refresh ajax/grant.php for this room: wait for its
          // re-sub instead of sending a premature upstream sub before the grant exists.
          return;
        }
        if (!this.subInFlight.has(room)) {
          this.subInFlight.add(room);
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
        // Replay cached presence only for rooms currently joined or actively watched upstream.
        for (const room of p.watched) {
          if (!this.joinedRooms.has(room) && !this.watchedRooms.has(room)) continue;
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
        const scope: LockScope = wire.scope ?? "fields";
        const key = lockKey(wire.room, scope);
        const currentOwner = this.localLockOwner.get(key);
        const prevReason = this.localLockReason.get(key);
        if (currentOwner && currentOwner !== p.id && !wire.force && this.isPortInRoom(wire.room, currentOwner)) {
          // Another tab in this browser already holds (or has an in-flight claim on) the lock.
          // If the server's latest lock frame already has an active holder (our tab or a remote
          // colleague while our tab's forced takeover is in flight), report that holder rather
          // than masking a remote holder behind a synthetic sibling.
          const cached = this.lockCache.get(key);
          if (cached?.holder) {
            this.sendMsgToPort(p.id, withClientId(this.virtualize(cached, p.id), clientId));
            return;
          }
          if (this.hello) {
            const reason = scope === "fields" ? prevReason : undefined;
            let synth = this.syntheticLockPorts.get(key);
            if (!synth) {
              synth = new Set();
              this.syntheticLockPorts.set(key, synth);
            }
            synth.add(p.id);
            const synthetic: ServerMsgOf<"lock"> = {
              v: VERSION,
              t: "lock",
              room: wire.room,
              scope,
              holder: {
                conn: `${this.hello.conn}:${currentOwner}`,
                id: this.hello.user.id,
                name: this.hello.user.name,
                since: Math.floor(this.now() / 1000),
                ...(reason ? { reason } : {}),
              },
            };
            this.sendMsgToPort(p.id, withClientId(synthetic, clientId));
            return;
          }
        }
        const nextReason =
          scope === "fields" && (wire.reason === "solution" || wire.reason === "pending") ? wire.reason : undefined;
        this.localLockOwner.set(key, p.id);
        if (nextReason) {
          this.localLockReason.set(key, nextReason);
        } else {
          this.localLockReason.delete(key);
        }
        this.sendUpstream(wire, {
          portId: p.id,
          clientId,
          room: wire.room,
          kind: "lock",
          key,
          scope,
          force: Boolean(wire.force),
          reason: nextReason,
        });
        return;
      }
      case "unlock": {
        const scope = wire.scope ?? "fields";
        const key = lockKey(wire.room, scope);
        this.cancelPendingLocks(key, p.id);
        const wasConfirmed = this.confirmedLockOwner.get(key) === p.id;
        const wasLocal = this.localLockOwner.get(key) === p.id;
        if (wasConfirmed) {
          this.confirmedLockOwner.delete(key);
        }
        this.reconcileLockOwner(key, wire.room, scope);
        if ((wasConfirmed || wasLocal) && !this.confirmedLockOwner.has(key) && !this.localLockOwner.has(key)) {
          this.sendUpstream(wire, { portId: p.id, clientId, room: wire.room });
        }
        return;
      }
      case "draft":
      case "draft_patch": {
        const key = draftKey(wire.room, wire.kind, wire.draft_id);
        const owner = this.localDraftOwner.get(key);
        if (owner && owner !== p.id && owner !== "away" && this.ports.has(owner)) {
          this.sendMsgToPort(
            p.id,
            withClientId({ v: VERSION, t: "error", code: "locked", message: "someone else writes it" }, clientId),
          );
          return;
        }
        const wasWatcher = this.draftWatchers.get(key)?.delete(p.id) ?? false;
        this.localDraftOwner.set(key, p.id);
        this.pendingHandoffDelivery.delete(key);
        this.sendUpstream(wire, { portId: p.id, clientId, room: wire.room, kind: wire.t, key, prevOwner: owner, wasWatcher });
        return;
      }
      case "draft_take": {
        const key = draftKey(wire.room, wire.kind, wire.draft_id);
        const prevOwner = this.localDraftOwner.get(key);
        const wasWatcher = this.draftWatchers.get(key)?.delete(p.id) ?? false;
        this.localDraftOwner.set(key, p.id);
        this.pendingHandoffDelivery.delete(key);
        this.sendUpstream(wire, { portId: p.id, clientId, room: wire.room, kind: "draft_take", key, prevOwner, wasWatcher });
        this.resyncSiblingDraftWatch(wire.room, wire.kind, wire.draft_id, key);
        return;
      }
      case "draft_end": {
        const key = draftKey(wire.room, wire.kind, wire.draft_id);
        const owner = this.localDraftOwner.get(key);
        if (owner && owner !== p.id && owner !== "away" && this.ports.has(owner)) return;
        if (owner === p.id || owner === "away") this.localDraftOwner.delete(key);
        this.pendingHandoffDelivery.delete(key);
        this.sendUpstream(wire, { portId: p.id, clientId, room: wire.room });
        return;
      }
      case "draft_request": {
        const key = draftKey(wire.room, wire.kind, wire.draft_id);
        const owner = this.localDraftOwner.get(key);
        if (owner && owner !== p.id && owner !== "away" && this.ports.has(owner) && this.hello) {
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
        this.pendingDraftRequesters.set(key, p.id);
        this.sendUpstream(wire, { portId: p.id, clientId, room: wire.room });
        return;
      }
      case "draft_handoff": {
        const key = draftKey(wire.room, wire.kind, wire.draft_id);
        const owner = this.localDraftOwner.get(key);
        if (owner && owner !== p.id && owner !== "away" && this.ports.has(owner)) return;
        this.pendingHandoffDelivery.delete(key);
        const prefix = this.hello ? `${this.hello.conn}:` : "";
        if (prefix && typeof wire.to_conn === "string" && wire.to_conn.startsWith(prefix)) {
          const targetPortId = wire.to_conn.slice(prefix.length);
          if (this.ports.has(targetPortId) && this.roomPorts.get(wire.room)?.has(targetPortId)) {
            const targetWasWatcher = this.draftWatchers.get(key)?.delete(targetPortId) ?? false;
            this.localDraftOwner.set(key, targetPortId);
            const info = this.draftInfos.get(key);
            if (info) {
              const updated: ServerMsgOf<"draft_info"> = { ...info, away: false };
              this.draftInfos.set(key, updated);
              for (const pid of this.roomPorts.get(wire.room) ?? []) {
                this.sendMsgToPort(pid, this.virtualize(updated, pid));
              }
            }
            // Fetch the authoritative draft from the server so the target tab receives `ServerMsg::Draft` and calls continueWith().
            this.sendUpstream(
              { t: "draft_take", room: wire.room, kind: wire.kind, draft_id: wire.draft_id ?? "default" },
              {
                portId: targetPortId,
                clientId: undefined,
                room: wire.room,
                kind: "draft_take",
                key,
                prevOwner: p.id,
                wasWatcher: targetWasWatcher,
              },
            );
            this.resyncSiblingDraftWatch(wire.room, wire.kind, wire.draft_id, key);
          } else {
            this.sendMsgToPort(
              p.id,
              withClientId({ v: VERSION, t: "error", code: "bad_request", message: "handoff target is gone" }, clientId),
            );
          }
          return;
        }
        if (!wire.to_conn && owner === p.id) {
          this.localDraftOwner.set(key, "away");
        }
        this.sendUpstream(wire, { portId: p.id, clientId, room: wire.room });
        return;
      }
      case "compose": {
        const room = wire.room;
        let map = this.roomComposers.get(room);
        if (!map) {
          map = new Map();
          this.roomComposers.set(room, map);
        }
        if (typeof wire.kind === "string" && wire.kind) {
          map.set(p.id, wire.kind);
          this.sendUpstream(wire, { portId: p.id, clientId, room });
        } else {
          map.delete(p.id);
          const next = map.values().next().value;
          if (next) {
            this.sendUpstream({ t: "compose", room, kind: next }, { portId: "", clientId: undefined, room });
          } else {
            this.roomComposers.delete(room);
            this.sendUpstream(wire, { portId: p.id, clientId, room });
          }
        }
        return;
      }
      case "draft_watch": {
        const key = draftKey(wire.room, wire.kind, wire.draft_id);
        let watchers = this.draftWatchers.get(key);
        if (wire.on) {
          if (!watchers) {
            watchers = new Set();
            this.draftWatchers.set(key, watchers);
          }
          watchers.add(p.id);
          this.sendUpstream(wire, { portId: p.id, clientId, room: wire.room, kind: "draft_watch", key });
        } else {
          watchers?.delete(p.id);
          if (!watchers || watchers.size === 0) {
            this.draftWatchers.delete(key);
            this.sendUpstream(wire, { portId: p.id, clientId, room: wire.room, kind: "draft_watch", key });
          }
        }
        return;
      }
      case "draft_image_put":
      case "draft_image_get":
      case "ping": {
        this.sendUpstream(wire, { portId: p.id, clientId });
        return;
      }
      case "world_move":
      case "world_game": {
        if (p.rooms.has("World:0")) {
          this.sendUpstream(wire, { portId: p.id, clientId, room: "World:0" });
        }
        return;
      }
      default:
        assertNever(wire);
    }
  }

  private handleUpstreamMessage(ws: UpstreamSocket, raw: unknown): void {
    if (ws !== this.ws) return;
    this.lastUpstreamAt = this.now();
    const msg = parse(raw);
    if (!msg) return;

    const pending = msg.id !== undefined ? this.pendingWire.get(msg.id) : undefined;
    if (msg.id !== undefined) this.pendingWire.delete(msg.id);

    switch (msg.t) {
      case "hello": {
        this.hello = msg;
        this.upstreamPingIntervalMs = msg.ping_interval > 0 ? Math.max(5_000, msg.ping_interval * 1000) : 0;
        this.clearSessionState();
        for (const p of this.ports.values()) {
          p.rooms.clear();
          p.waitingSubs.clear();
          if (p.opened) this.sendMsgToPort(p.id, this.virtualize(msg, p.id));
        }
        this.roomPorts.clear();
        return;
      }
      case "subscribed": {
        this.subInFlight.delete(msg.room);
        this.regrantPending.delete(msg.room);
        this.regrantPort.delete(msg.room);
        const subs = this.roomPorts.get(msg.room);
        if (!subs || subs.size === 0) {
          // Last tab left while `sub` was in flight: immediately unsub upstream so no ghost presence lingers.
          this.joinedRooms.delete(msg.room);
          this.clearRoomCaches(msg.room);
          this.sendUpstream({ t: "unsub", room: msg.room }, { portId: "", clientId: undefined, room: msg.room });
          return;
        }
        this.joinedRooms.add(msg.room);
        for (const pid of subs) {
          const port = this.ports.get(pid);
          if (!port) continue;
          const cid = port.waitingSubs.has(msg.room) ? port.waitingSubs.get(msg.room) : pending?.portId === pid ? pending.clientId : undefined;
          port.waitingSubs.delete(msg.room);
          this.sendMsgToPort(pid, withClientId(msg, cid));
        }
        return;
      }
      case "unsubscribed": {
        if (msg.reason === "forbidden") {
          this.subInFlight.delete(msg.room);
          this.joinedRooms.delete(msg.room);
          this.regrantPending.delete(msg.room);
          this.regrantPort.delete(msg.room);
          this.clearRoomCaches(msg.room);
        }
        for (const pid of this.roomPorts.get(msg.room) ?? []) {
          const port = this.ports.get(pid);
          if (port && msg.reason === "forbidden") {
            port.rooms.delete(msg.room);
            port.waitingSubs.delete(msg.room);
          }
          this.sendMsgToPort(pid, withClientId(msg, undefined));
        }
        if (msg.reason === "forbidden") this.roomPorts.delete(msg.room);
        return;
      }
      case "presence": {
        if (this.roomPorts.has(msg.room) || this.watchedRooms.has(msg.room)) {
          this.presenceCache.set(msg.room, msg);
        }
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
        this.lockCache.set(key, withClientId(msg, undefined));
        this.syntheticLockPorts.delete(key);
        if (!msg.holder || (this.hello && msg.holder.conn !== this.hello.conn)) {
          this.confirmedLockOwner.delete(key);
          this.reconcileLockOwner(key, msg.room, msg.scope);
        } else {
          const prevConfirmed = this.confirmedLockOwner.get(key);
          const prevConfirmedLive = this.isPortInRoom(msg.room, prevConfirmed) ? prevConfirmed : undefined;
          if (!prevConfirmedLive) this.confirmedLockOwner.delete(key);

          if (pending?.kind === "lock") {
            if (!pending.cancelled && this.isPortInRoom(msg.room, pending.portId)) {
              if (pending.force || !prevConfirmedLive || prevConfirmedLive === pending.portId) {
                this.confirmedLockOwner.set(key, pending.portId);
              }
            }
          } else if (!prevConfirmedLive) {
            const candidate = this.oldestPendingLock(key, msg.room)?.portId ?? this.localLockOwner.get(key);
            if (this.isPortInRoom(msg.room, candidate)) {
              this.confirmedLockOwner.set(key, candidate);
            }
          }
          this.reconcileLockOwner(key, msg.room, msg.scope);
          if (!pending?.cancelled) {
            this.releaseOrphanedLockIfNeeded(key, msg.room, msg.scope);
          }
        }
        for (const pid of this.roomPorts.get(msg.room) ?? []) {
          const out = this.virtualize(msg, pid);
          const cid = pending?.portId === pid ? pending.clientId : undefined;
          this.sendMsgToPort(pid, withClientId(out, cid));
        }
        return;
      }
      case "draft_info": {
        const key = draftKey(msg.room, msg.kind, msg.draft_id);
        if (msg.writer) {
          this.draftInfos.set(key, msg);
          if (this.hello && msg.writer.conn !== this.hello.conn) {
            this.localDraftOwner.delete(key);
            this.pendingHandoffDelivery.delete(key);
          } else if (this.hello && msg.writer.conn === this.hello.conn && !msg.away) {
            const cur = this.localDraftOwner.get(key);
            if (!cur || cur === "away") {
              const requester = this.pendingDraftRequesters.get(key);
              if (requester && this.ports.has(requester) && this.roomPorts.get(msg.room)?.has(requester)) {
                this.localDraftOwner.set(key, requester);
                this.pendingDraftRequesters.delete(key);
                this.pendingHandoffDelivery.set(key, requester);
                this.draftWatchers.get(key)?.delete(requester);
                this.resyncSiblingDraftWatch(msg.room, msg.kind, msg.draft_id, key);
              }
            }
          }
        } else {
          this.draftInfos.delete(key);
          this.localDraftOwner.delete(key);
          this.pendingDraftRequesters.delete(key);
          this.pendingHandoffDelivery.delete(key);
          this.draftWatchers.delete(key);
        }
        for (const pid of this.roomPorts.get(msg.room) ?? []) {
          this.sendMsgToPort(pid, this.virtualize(msg, pid));
        }
        return;
      }
      case "draft": {
        const key = draftKey(msg.room, msg.kind, msg.draft_id);
        if (msg.draft?.writer && this.hello && msg.draft.writer.conn === this.hello.conn) {
          const cur = this.localDraftOwner.get(key);
          if (!cur || cur === "away") {
            if (pending && this.ports.has(pending.portId)) {
              this.localDraftOwner.set(key, pending.portId);
              this.draftWatchers.get(key)?.delete(pending.portId);
            } else {
              const requester = this.pendingDraftRequesters.get(key);
              if (requester && this.ports.has(requester) && this.roomPorts.get(msg.room)?.has(requester)) {
                this.localDraftOwner.set(key, requester);
                this.pendingDraftRequesters.delete(key);
                this.pendingHandoffDelivery.set(key, requester);
                this.draftWatchers.get(key)?.delete(requester);
                this.resyncSiblingDraftWatch(msg.room, msg.kind, msg.draft_id, key);
              }
            }
          }
        }
        if (pending) {
          this.pendingHandoffDelivery.delete(key);
          const out = this.virtualize(msg, pending.portId);
          this.sendMsgToPort(pending.portId, withClientId(out, pending.clientId));
        } else {
          const recipients = new Set<string>();
          const owner = this.localDraftOwner.get(key);
          const handoffTarget = this.pendingHandoffDelivery.get(key);
          if (
            msg.draft?.writer?.conn === this.hello?.conn &&
            owner &&
            owner !== "away" &&
            handoffTarget === owner &&
            this.roomPorts.get(msg.room)?.has(owner)
          ) {
            this.pendingHandoffDelivery.delete(key);
            recipients.add(owner);
          }
          const watchers = this.draftWatchers.get(key);
          if (watchers && watchers.size > 0) {
            for (const pid of watchers) {
              if (pid !== owner) recipients.add(pid);
            }
          } else if (recipients.size === 0) {
            for (const pid of this.roomPorts.get(msg.room) ?? []) {
              if (pid !== owner) recipients.add(pid);
            }
          }
          for (const pid of recipients) {
            this.sendMsgToPort(pid, withClientId(this.virtualize(msg, pid), undefined));
          }
        }
        return;
      }
      case "draft_request": {
        const key = draftKey(msg.room, msg.kind, msg.draft_id);
        const owner = this.localDraftOwner.get(key);
        if (owner && owner !== "away" && this.ports.has(owner)) {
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
          this.sendMsgToPort(pending.portId, withClientId(msg, pending.clientId));
        }
        return;
      }
      case "error": {
        if (pending) {
          if (pending.kind === "lock" && pending.key && pending.room && pending.scope) {
            const prevLocal = this.localLockOwner.get(pending.key);
            this.reconcileLockOwner(pending.key, pending.room, pending.scope);
            const rolledBack = prevLocal === pending.portId && this.localLockOwner.get(pending.key) !== pending.portId;
            if (!pending.cancelled) {
              this.releaseOrphanedLockIfNeeded(pending.key, pending.room, pending.scope);
            }
            const synth = this.syntheticLockPorts.get(pending.key);
            if (synth && (rolledBack || !this.localLockOwner.has(pending.key))) {
              this.syntheticLockPorts.delete(pending.key);
              const fallback: ServerMsgOf<"lock"> = this.lockCache.get(pending.key) ?? {
                v: VERSION,
                t: "lock",
                room: pending.room,
                scope: pending.scope,
                holder: null,
              };
              const members = this.roomPorts.get(pending.room);
              for (const pid of synth) {
                if (pid !== pending.portId && members?.has(pid)) {
                  this.sendMsgToPort(pid, withClientId(this.virtualize(fallback, pid), undefined));
                }
              }
            }
          } else if (
            (pending.kind === "draft" || pending.kind === "draft_patch" || pending.kind === "draft_take") &&
            pending.key
          ) {
            if (this.localDraftOwner.get(pending.key) === pending.portId) {
              if (pending.prevOwner && (pending.prevOwner === "away" || this.ports.has(pending.prevOwner))) {
                this.localDraftOwner.set(pending.key, pending.prevOwner);
              } else {
                this.localDraftOwner.delete(pending.key);
              }
            }
            if (
              pending.wasWatcher &&
              pending.room &&
              this.localDraftOwner.get(pending.key) !== pending.portId &&
              this.roomPorts.get(pending.room)?.has(pending.portId) &&
              this.draftInfos.has(pending.key)
            ) {
              let watchers = this.draftWatchers.get(pending.key);
              if (!watchers) {
                watchers = new Set();
                this.draftWatchers.set(pending.key, watchers);
              }
              watchers.add(pending.portId);
            }
          }

          if (pending.kind === "sub" && pending.room) {
            const room = pending.room;
            this.subInFlight.delete(room);
            const notified = new Set<string>();
            const origPort = this.ports.get(pending.portId);
            origPort?.waitingSubs.delete(room);
            notified.add(pending.portId);
            this.sendMsgToPort(pending.portId, withClientId(msg, pending.clientId));
            // Propagate subscription errors to any other ports waiting on the same room.
            for (const pid of Array.from(this.roomPorts.get(room) ?? [])) {
              if (pid === pending.portId) continue;
              const port = this.ports.get(pid);
              if (port?.waitingSubs.has(room)) {
                const cid = port.waitingSubs.get(room);
                port.waitingSubs.delete(room);
                notified.add(pid);
                this.sendMsgToPort(pid, withClientId(msg, cid));
              }
            }
            if (msg.code === "forbidden") {
              const wasJoined = this.joinedRooms.delete(room);
              if (wasJoined) {
                this.regrantPending.delete(room);
                this.regrantPort.delete(room);
                this.clearRoomCaches(room);
                for (const pid of Array.from(this.roomPorts.get(room) ?? [])) {
                  const port = this.ports.get(pid);
                  port?.rooms.delete(room);
                  port?.waitingSubs.delete(room);
                  if (!notified.has(pid)) {
                    this.sendMsgToPort(pid, { v: VERSION, t: "unsubscribed", room, reason: "forbidden" });
                  }
                }
                this.roomPorts.delete(room);
              } else {
                const set = this.roomPorts.get(room);
                if (set) {
                  for (const pid of notified) {
                    set.delete(pid);
                    this.ports.get(pid)?.rooms.delete(room);
                  }
                  if (set.size === 0) this.roomPorts.delete(room);
                }
              }
            } else if (this.regrantPending.has(room)) {
              const chosen = this.regrantPort.get(room);
              const subs = this.roomPorts.get(room);
              if (subs && subs.size > 0 && (!chosen || !subs.has(chosen))) {
                const next = subs.values().next().value;
                if (next) {
                  this.regrantPort.set(room, next);
                  this.sendMsgToPort(next, { v: VERSION, t: "regrant", room });
                }
              }
            }
            return;
          }
          this.sendMsgToPort(pending.portId, withClientId(msg, pending.clientId));
        } else {
          if (msg.code === "rate_limited") {
            // An uncorrelated rate_limited error may have dropped an in-flight `sub`.
            this.subInFlight.clear();
          }
          const stripped = withClientId(msg, undefined);
          for (const pid of this.ports.keys()) this.sendMsgToPort(pid, stripped);
        }
        return;
      }
      case "regrant": {
        // Deduplicate ajax/grant.php: ask ONLY ONE subscribed tab to refresh the grant.
        const subs = this.roomPorts.get(msg.room);
        if (!subs || subs.size === 0) return;
        this.regrantPending.add(msg.room);
        const first = subs.values().next().value;
        if (first) {
          this.regrantPort.set(msg.room, first);
          this.sendMsgToPort(first, msg);
        }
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
        this.watchedRooms.clear();
        for (const r of active) this.watchedRooms.add(r);
        for (const room of Array.from(this.presenceCache.keys())) {
          if (!this.joinedRooms.has(room) && !this.roomPorts.has(room) && !active.has(room)) {
            this.presenceCache.delete(room);
          }
        }
        for (const p of this.ports.values()) {
          if (p.watched.length === 0) continue;
          const rooms = p.watched.filter((r) => active.has(r));
          this.sendMsgToPort(p.id, { v: VERSION, t: "watching", rooms });
        }
        return;
      }
      case "world_peer":
      case "world_game_peer": {
        for (const pid of this.roomPorts.get("World:0") ?? []) {
          this.sendMsgToPort(pid, msg);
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
      default:
        assertNever(msg);
    }
  }

  private handleUpstreamClose(ws: UpstreamSocket, code: number): void {
    if (ws !== this.ws) return;
    this.resetUpstream();
    for (const pid of Array.from(this.ports.keys())) {
      this.post(pid, { type: "close", code });
    }
    // Clients close their MessagePort on `close` and reconnect with a new port.
    this.ports.clear();
    this.roomPorts.clear();
    this.draftWatchers.clear();
    this.roomComposers.clear();
    this.pendingDraftRequesters.clear();
    this.pendingHandoffDelivery.clear();
  }

  private resetUpstream(): void {
    this.ws = null;
    this.hello = null;
    this.lastUpstreamAt = 0;
    this.upstreamPingIntervalMs = 0;
    this.clearSessionState();
  }

  private clearSessionState(): void {
    this.joinedRooms.clear();
    this.watchedRooms.clear();
    this.subInFlight.clear();
    this.pendingWire.clear();
    this.presenceCache.clear();
    this.lockCache.clear();
    this.confirmedLockOwner.clear();
    this.localLockOwner.clear();
    this.localLockReason.clear();
    this.syntheticLockPorts.clear();
    this.draftInfos.clear();
    this.localDraftOwner.clear();
    this.pendingDraftRequesters.clear();
    this.pendingHandoffDelivery.clear();
    this.draftWatchers.clear();
    this.roomComposers.clear();
    this.regrantPending.clear();
    this.regrantPort.clear();
    this.lastSentActive = true;
    this.lastSentWatchKey = "";
  }

  private leaveRoomForPort(portId: string, room: string): void {
    const p = this.ports.get(portId);
    p?.rooms.delete(room);
    p?.waitingSubs.delete(room);
    const set = this.roomPorts.get(room);
    set?.delete(portId);

    // Release any lock owned by this port in `room` without disturbing another live confirmed owner
    // or racing an upstream unlock ahead of another tab's in-flight forced takeover.
    for (const scope of ["fields", "solution"] as const) {
      const key = lockKey(room, scope);
      const synth = this.syntheticLockPorts.get(key);
      if (synth) {
        synth.delete(portId);
        if (synth.size === 0) this.syntheticLockPorts.delete(key);
      }
      this.cancelPendingLocks(key, portId);
      const wasConfirmed = this.confirmedLockOwner.get(key) === portId;
      const wasLocal = this.localLockOwner.get(key) === portId;
      if (wasConfirmed) {
        this.confirmedLockOwner.delete(key);
      }
      this.reconcileLockOwner(key, room, scope);
      if (
        (wasConfirmed || wasLocal) &&
        !this.confirmedLockOwner.has(key) &&
        !this.localLockOwner.has(key) &&
        this.ws &&
        this.joinedRooms.has(room)
      ) {
        this.sendUpstream({ t: "unlock", room, ...(scope !== "fields" ? { scope } : {}) }, { portId, clientId: undefined, room });
      }
    }

    if (!set) return;

    // Release any pending draft requests, handoff deliveries, and draft watches owned by this port in `room`.
    const prefix = `${room}:`;
    for (const [key, requester] of Array.from(this.pendingDraftRequesters.entries())) {
      if (key.startsWith(prefix) && requester === portId) this.pendingDraftRequesters.delete(key);
    }
    for (const [key, target] of Array.from(this.pendingHandoffDelivery.entries())) {
      if (key.startsWith(prefix) && target === portId) this.pendingHandoffDelivery.delete(key);
    }
    for (const [key, watchers] of Array.from(this.draftWatchers.entries())) {
      if (!key.startsWith(prefix) || !watchers.delete(portId)) continue;
      if (watchers.size === 0) {
        this.draftWatchers.delete(key);
        if (set.size > 0 && this.ws && this.joinedRooms.has(room)) {
          const rest = key.slice(prefix.length);
          const sep = rest.indexOf(":");
          if (sep > 0) {
            const kind = rest.slice(0, sep);
            const draftId = rest.slice(sep + 1);
            this.sendUpstream({ t: "draft_watch", room, kind, draft_id: draftId, on: false }, { portId: "", clientId: undefined, room });
          }
        }
      }
    }

    // Release compose status for this port in `room`.
    const composers = this.roomComposers.get(room);
    if (composers?.delete(portId)) {
      if (set.size > 0 && this.ws && this.joinedRooms.has(room)) {
        const next = composers.values().next().value;
        this.sendUpstream({ t: "compose", room, kind: next ?? null }, { portId: "", clientId: undefined, room });
      }
      if (composers.size === 0) this.roomComposers.delete(room);
    }

    if (set.size === 0) {
      this.roomPorts.delete(room);
      this.subInFlight.delete(room);
      this.regrantPending.delete(room);
      this.regrantPort.delete(room);
      if (this.joinedRooms.delete(room) && this.ws) {
        this.sendUpstream({ t: "unsub", room }, { portId, clientId: undefined, room });
      }
      this.clearRoomCaches(room);
    } else {
      this.releasePortDrafts(portId, room);
      if (this.regrantPending.has(room) && this.regrantPort.get(room) === portId && !this.subInFlight.has(room)) {
        // The tab chosen to refresh the grant left before replying: delegate regrant to a survivor.
        const next = set.values().next().value;
        if (next) {
          this.regrantPort.set(room, next);
          this.sendMsgToPort(next, { v: VERSION, t: "regrant", room });
        }
      }
    }
  }

  private releasePortDrafts(portId: string, onlyRoom?: string): void {
    const roomPrefix = onlyRoom ? `${onlyRoom}:` : null;
    for (const [key, owner] of Array.from(this.localDraftOwner.entries())) {
      if (owner !== portId) continue;
      if (roomPrefix && !key.startsWith(roomPrefix)) continue;
      // Mark the draft as away so sibling tabs on the same ticket can take it over cleanly.
      this.localDraftOwner.set(key, "away");
      const info = this.draftInfos.get(key);
      if (info) {
        const updated: ServerMsgOf<"draft_info"> = { ...info, away: true };
        this.draftInfos.set(key, updated);
        for (const pid of this.roomPorts.get(info.room) ?? []) {
          this.sendMsgToPort(pid, this.virtualize(updated, pid));
        }
        // If surviving tabs keep the room subscribed upstream, open handoff upstream so remote colleagues see away=true.
        if (this.ws && this.joinedRooms.has(info.room)) {
          this.sendUpstream(
            { t: "draft_handoff", room: info.room, kind: info.kind, draft_id: info.draft_id },
            { portId: "", clientId: undefined, room: info.room },
          );
          if (!this.ws) break;
        }
      }
    }
  }

  private clearRoomCaches(room: string): void {
    if (!this.watchedRooms.has(room)) this.presenceCache.delete(room);
    this.lockCache.delete(lockKey(room, "fields"));
    this.lockCache.delete(lockKey(room, "solution"));
    this.confirmedLockOwner.delete(lockKey(room, "fields"));
    this.confirmedLockOwner.delete(lockKey(room, "solution"));
    this.localLockOwner.delete(lockKey(room, "fields"));
    this.localLockOwner.delete(lockKey(room, "solution"));
    this.localLockReason.delete(lockKey(room, "fields"));
    this.localLockReason.delete(lockKey(room, "solution"));
    this.syntheticLockPorts.delete(lockKey(room, "fields"));
    this.syntheticLockPorts.delete(lockKey(room, "solution"));
    this.roomComposers.delete(room);
    const prefix = `${room}:`;
    for (const key of Array.from(this.draftInfos.keys())) {
      if (key.startsWith(prefix)) {
        this.draftInfos.delete(key);
        this.localDraftOwner.delete(key);
      }
    }
    for (const key of Array.from(this.pendingDraftRequesters.keys())) {
      if (key.startsWith(prefix)) this.pendingDraftRequesters.delete(key);
    }
    for (const key of Array.from(this.pendingHandoffDelivery.keys())) {
      if (key.startsWith(prefix)) this.pendingHandoffDelivery.delete(key);
    }
    for (const key of Array.from(this.draftWatchers.keys())) {
      if (key.startsWith(prefix)) this.draftWatchers.delete(key);
    }
  }

  /**
   * The server unwatches a connection when it takes over or receives a handoff of a draft.
   * Re-register `draft_watch(on: true)` upstream if another sibling tab in this SharedWorker
   * is still following the same draft so its live preview keeps receiving updates.
   */
  private resyncSiblingDraftWatch(room: string, kind: string, draftId: string | undefined, key: DraftKey): void {
    if ((this.draftWatchers.get(key)?.size ?? 0) === 0) return;
    this.sendUpstream(
      { t: "draft_watch", room, kind, draft_id: draftId || "default", on: true },
      { portId: "", clientId: undefined, room, kind: "draft_watch", key },
    );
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
    for (const room of Array.from(this.watchedRooms)) {
      if (!union.has(room)) {
        this.watchedRooms.delete(room);
        if (!this.joinedRooms.has(room) && !this.roomPorts.has(room)) {
          this.presenceCache.delete(room);
        }
      }
    }
    const key = rooms.join(",");
    if (key === this.lastSentWatchKey) return;
    this.lastSentWatchKey = key;
    this.sendUpstream({ t: "watch", rooms }, { portId: "", clientId: undefined });
  }

  private syncActivity(): void {
    if (!this.ws || !this.hello) return;
    let anyActive = false;
    for (const p of this.ports.values()) {
      if (p.opened && p.active) {
        anyActive = true;
        break;
      }
    }
    if (anyActive === this.lastSentActive) return;
    this.lastSentActive = anyActive;
    this.sendUpstream({ t: "activity", active: anyActive }, { portId: "", clientId: undefined });
  }

  private isPortInRoom(room: string, portId: string | undefined): portId is string {
    return Boolean(portId && this.ports.has(portId) && this.roomPorts.get(room)?.has(portId));
  }

  private latestPendingLock(key: LockKey, room: string): PendingWireReq | undefined {
    let latest: PendingWireReq | undefined;
    for (const req of this.pendingWire.values()) {
      if (req.kind === "lock" && req.key === key && !req.cancelled && this.isPortInRoom(room, req.portId)) {
        latest = req;
      }
    }
    return latest;
  }

  private oldestPendingLock(key: LockKey, room: string): PendingWireReq | undefined {
    for (const req of this.pendingWire.values()) {
      if (req.kind === "lock" && req.key === key && !req.cancelled && this.isPortInRoom(room, req.portId)) {
        return req;
      }
    }
    return undefined;
  }

  private cancelPendingLocks(key: LockKey, portId: string): void {
    for (const req of this.pendingWire.values()) {
      if (req.kind === "lock" && req.key === key && req.portId === portId) {
        req.cancelled = true;
      }
    }
  }

  /**
   * Reconciles `localLockOwner` / `localLockReason` from the authoritative live state:
   * the latest non-cancelled in-flight lock request in `pendingWire` (if any), else the
   * server-confirmed live room member in `confirmedLockOwner` (if any), else empty.
   */
  private reconcileLockOwner(key: LockKey, room: string, scope: LockScope): void {
    const confirmed = this.confirmedLockOwner.get(key);
    if (confirmed && !this.isPortInRoom(room, confirmed)) {
      this.confirmedLockOwner.delete(key);
    }
    const latest = this.latestPendingLock(key, room);
    if (latest) {
      this.localLockOwner.set(key, latest.portId);
      if (scope === "fields" && latest.reason) {
        this.localLockReason.set(key, latest.reason);
      } else {
        this.localLockReason.delete(key);
      }
      return;
    }
    const liveConfirmed = this.confirmedLockOwner.get(key);
    if (liveConfirmed) {
      this.localLockOwner.set(key, liveConfirmed);
      const cachedReason = this.lockCache.get(key)?.holder?.reason;
      if (scope === "fields" && (cachedReason === "solution" || cachedReason === "pending")) {
        this.localLockReason.set(key, cachedReason);
      } else {
        this.localLockReason.delete(key);
      }
      return;
    }
    this.localLockOwner.delete(key);
    this.localLockReason.delete(key);
  }

  /**
   * Releases an upstream lock held by our shared connection when no live room member owns
   * it and no non-cancelled lock request remains in flight (e.g. confirmed owner left while
   * a forced takeover failed).
   */
  private releaseOrphanedLockIfNeeded(key: LockKey, room: string, scope: LockScope): void {
    if (this.confirmedLockOwner.has(key) || this.latestPendingLock(key, room)) return;
    const cached = this.lockCache.get(key);
    if (cached?.holder && this.hello && cached.holder.conn === this.hello.conn && this.ws && this.joinedRooms.has(room)) {
      this.sendUpstream(
        { t: "unlock", room, ...(scope !== "fields" ? { scope } : {}) },
        { portId: "", clientId: undefined, room },
      );
    }
  }

  private virtualize<T extends ServerMsg>(msg: T, portId: string): T {
    const realConn = this.hello?.conn;
    if (!realConn) return msg;
    if (msg.t === "hello") {
      return { ...msg, conn: `${realConn}:${portId}` };
    }
    if (msg.t === "lock" && msg.holder && msg.holder.conn === realConn) {
      const key = lockKey(msg.room, msg.scope);
      const owner = this.confirmedLockOwner.get(key) ?? "other";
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
    const ws = this.ws;
    if (!ws || !this.hello) return;
    const readyState = (ws as { readyState?: number }).readyState;
    if (typeof readyState === "number" && readyState !== 1) return;
    const wireId = this.nextWireId++;
    if (req.portId) {
      // Bound pending map in case the server never replies to fire-and-forget messages.
      if (this.pendingWire.size >= 512) {
        const oldest = this.pendingWire.keys().next().value;
        if (oldest !== undefined) this.pendingWire.delete(oldest);
      }
      this.pendingWire.set(wireId, req);
    }
    try {
      ws.send(JSON.stringify({ ...msg, v: VERSION, id: wireId }));
    } catch {
      this.pendingWire.delete(wireId);
      this.handleUpstreamClose(ws, 1006);
      try {
        ws.close(1000);
      } catch {
        /* ignore */
      }
    }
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
