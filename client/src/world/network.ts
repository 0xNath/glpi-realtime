import { parse, VERSION, type PresenceUser, type ServerMsg, type WorldEmote, type WorldGameKind } from "../protocol.ts";
import { hue, initials } from "../presence.ts";
import { clampCoord, EYE_HEIGHT } from "./layout.ts";
import type { PeerRenderState } from "./types.ts";

export type WorldNetStatus = "connecting" | "live" | "solo";

export const WORLD_ROOM = "World:0";
/** Minimum interval between outbound `world_move` frames (~15 Hz, well under server's 20 Hz cap). */
export const MOVE_SEND_INTERVAL_MS = 66;
/** Periodic heartbeat while stationary so newly joined peers discover our avatar promptly. */
export const MOVE_KEEPALIVE_MS = 3_500;
/** Duration an emote bubble stays visible above a technician's head. */
export const EMOTE_DURATION_MS = 3_600;
/** Server coordinate caps (`server/src/ws/run.rs` / `protocol.rs`). */
const SERVER_MAX_XZ = 64;
const SERVER_MAX_Y = 16;

interface PeerTrack extends PeerRenderState {
  targetX: number;
  targetY: number;
  targetZ: number;
  targetYaw: number;
  lastUpdateMs: number;
}

export interface WorldNetOptions {
  url: string;
  selfUserId: number;
  WebSocket?: typeof WebSocket;
  now?: () => number;
  onStatus?: (status: WorldNetStatus, count: number) => void;
  onPeerJoin?: (name: string) => void;
  onGame?: (ev: WorldGameEvent) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * The server lets a connection's `world_game` frames through a token bucket (burst 3, one
 * token per 100 ms) and drops the excess; one frame per 105 ms always stays under it.
 */
export const GAME_SEND_INTERVAL_MS = 105;
/** A peer counts as present for the Tribunal while its `world_peer` is this fresh. */
export const PRESENT_WINDOW_MS = 5_000;

export interface WorldGameEvent {
  fromUserId: number;
  m: string;
  k: WorldGameKind;
  a: number[];
}

interface GameFrame {
  m: string;
  k: WorldGameKind;
  a: number[];
}

/** Game frames remembered for an error reply; older ones are forgotten (the server answers at once). */
const GAME_IN_FLIGHT_MAX = 64;

const SAFE_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

function lerpAngle(a: number, b: number, t: number): number {
  let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

function clampServerCoord(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(min, Math.min(max, v));
}

/**
 * Ephemeral real-time multiplayer transport for `"World:0"`.
 *
 * Fail-open by design: if WebSockets are unavailable, the grant is absent, or an older
 * server rejects `"World:0"` / `world_move`, degrades cleanly to `"solo"` mode without
 * interrupting exploration.
 */
export class WorldNetwork {
  private readonly url: string;
  private readonly selfUserId: number;
  private readonly WsCtor: typeof WebSocket | undefined;
  private readonly now: () => number;
  private readonly onStatus: ((status: WorldNetStatus, count: number) => void) | undefined;
  private readonly onPeerJoin: ((name: string) => void) | undefined;

  private readonly onGame: ((ev: WorldGameEvent) => void) | undefined;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly gameQueue: GameFrame[] = [];
  /** `world_game` frames sent, by request id, until the server could answer with an error. */
  private readonly gameInFlight = new Map<number, GameFrame>();
  /** The server refused `world_game` (older than this client): no game frame until a new connection. */
  private gameRefused = false;
  /** A game frame was refused as "not subscribed" (stale window): hold the queue until `subscribed`. */
  private gameHeld = false;
  private gameRequeued = 0;
  private gameTimer: unknown = null;
  private lastGameMs = -Infinity;
  private readonly lastSeenMs = new Map<number, number>();

  private ws: WebSocket | null = null;
  private selfConn: string | null = null;
  private subscribed = false;
  private moveRejected = false;
  private stopped = false;
  private status: WorldNetStatus = "solo";
  private presenceUsers: PresenceUser[] = [];
  private readonly peers = new Map<string, PeerTrack>();
  private readonly knownUserIds = new Set<number>();

  private lastSendMs = -Infinity;
  private lastSentX = NaN;
  private lastSentY = NaN;
  private lastSentZ = NaN;
  private lastSentYaw = NaN;
  private nextId = 1;
  private subReqId: number | null = null;

  constructor(opts: WorldNetOptions) {
    this.url = opts.url;
    this.selfUserId = opts.selfUserId;
    this.WsCtor = opts.WebSocket ?? (typeof globalThis.WebSocket === "function" ? globalThis.WebSocket : undefined);
    this.now = opts.now ?? (() => Date.now());
    this.onStatus = opts.onStatus;
    this.onPeerJoin = opts.onPeerJoin;
    this.onGame = opts.onGame;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /**
   * True once the server refused a `world_game` frame as unknown (a server older than this
   * client): mini-games cannot be played on this connection. Moves are unaffected.
   */
  get gameRejected(): boolean {
    return this.gameRefused;
  }

  /** User ids seen in `world_peer` within the last 5 s (this network's clock), plus self. */
  presentUserIds(nowMs: number = this.now()): number[] {
    const out = [this.selfUserId];
    for (const [id, t] of this.lastSeenMs) {
      if (id !== this.selfUserId && nowMs - t <= PRESENT_WINDOW_MS) out.push(id);
    }
    return out;
  }

  private get isLive(): boolean {
    if (this.stopped || !this.subscribed || !this.ws) return false;
    const rs = (this.ws as { readyState?: number }).readyState;
    return typeof rs !== "number" || rs === 1;
  }

  /** Queues a mini-game event; frames leave at most one per 105 ms so none is dropped. False when not live or refused. */
  sendGame(m: string, k: WorldGameKind, a: number[]): boolean {
    if (!this.isLive || this.gameRefused) return false;
    this.gameQueue.push({ m, k, a });
    this.flushGame();
    return true;
  }

  private flushGame(): void {
    this.gameTimer = null;
    if (this.gameQueue.length === 0) return;
    if (!this.isLive || this.gameHeld || this.gameRefused) return; // keep the queue; "subscribed" flushes it
    const wait = this.lastGameMs + GAME_SEND_INTERVAL_MS - this.now();
    if (wait > 0) {
      if (this.gameTimer === null) this.gameTimer = this.setTimer(() => this.flushGame(), wait);
      return;
    }
    const ev = this.gameQueue.shift()!;
    const id = this.nextId++;
    this.gameInFlight.set(id, ev);
    if (this.gameInFlight.size > GAME_IN_FLIGHT_MAX) this.gameInFlight.delete(this.gameInFlight.keys().next().value as number);
    try {
      this.ws!.send(JSON.stringify({ v: VERSION, id, t: "world_game", m: ev.m, k: ev.k, a: ev.a }));
    } catch {
      /* socket gone: onclose resets */
    }
    this.lastGameMs = this.now();
    if (this.gameQueue.length > 0) this.gameTimer = this.setTimer(() => this.flushGame(), GAME_SEND_INTERVAL_MS);
  }

  get currentStatus(): WorldNetStatus {
    return this.status;
  }

  get technicianCount(): number {
    if (this.status !== "live") return 1;
    return Math.max(1, this.presenceUsers.length, this.peers.size + 1);
  }

  connect(): void {
    this.stopped = false;
    if (!this.WsCtor || !this.url) {
      this.setStatus("solo");
      return;
    }
    this.setStatus("connecting");
    let ws: WebSocket;
    try {
      ws = new this.WsCtor(this.url);
    } catch {
      this.setStatus("solo");
      return;
    }
    this.ws = ws;
    ws.onmessage = (ev) => this.handleMessage(ws, ev.data);
    ws.onerror = () => {
      /* onclose handles fallback */
    };
    ws.onclose = () => {
      if (ws !== this.ws) return;
      this.ws = null;
      this.subscribed = false;
      this.peers.clear();
      this.presenceUsers = [];
      this.lastSeenMs.clear();
      this.setStatus("solo");
    };
  }

  dispose(): void {
    this.stopped = true;
    this.gameQueue.length = 0;
    if (this.gameTimer !== null) this.clearTimer(this.gameTimer);
    this.gameTimer = null;
    this.lastSeenMs.clear();
    const ws = this.ws;
    this.ws = null;
    this.subscribed = false;
    this.peers.clear();
    this.presenceUsers = [];
    if (ws) {
      try {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ v: VERSION, id: this.nextId++, t: "unsub", room: WORLD_ROOM }));
        }
        ws.close(1000);
      } catch {
        /* ignore */
      }
    }
  }

  /** Sends a throttled `world_move` frame when moved, emoting, or keepalive elapsed. */
  sendMove(x: number, y: number, z: number, yaw: number, emote?: WorldEmote, force = false): boolean {
    if (this.stopped || !this.subscribed || this.moveRejected || !this.ws) return false;
    const rs = (this.ws as { readyState?: number }).readyState;
    if (typeof rs === "number" && rs !== 1) return false;

    const t = this.now();
    const dt = t - this.lastSendMs;
    if (!force && !emote && dt < MOVE_SEND_INTERVAL_MS) return false;

    const cx = clampServerCoord(clampCoord(x), -SERVER_MAX_XZ, SERVER_MAX_XZ);
    const cy = clampServerCoord(y, 0, SERVER_MAX_Y);
    const cz = clampServerCoord(clampCoord(z), -SERVER_MAX_XZ, SERVER_MAX_XZ);
    const cyaw = Number.isFinite(yaw) ? yaw : 0;

    const moved =
      !Number.isFinite(this.lastSentX) ||
      Math.abs(cx - this.lastSentX) > 0.02 ||
      Math.abs(cy - this.lastSentY) > 0.02 ||
      Math.abs(cz - this.lastSentZ) > 0.02 ||
      Math.abs(cyaw - this.lastSentYaw) > 0.02;

    if (!force && !emote && !moved && dt < MOVE_KEEPALIVE_MS) return false;

    const payload: Record<string, unknown> = {
      v: VERSION,
      id: this.nextId++,
      t: "world_move",
      x: Math.round(cx * 1000) / 1000,
      y: Math.round(cy * 1000) / 1000,
      z: Math.round(cz * 1000) / 1000,
      yaw: Math.round(cyaw * 1000) / 1000,
    };
    if (emote) payload.emote = emote;

    try {
      this.ws.send(JSON.stringify(payload));
      this.lastSendMs = t;
      this.lastSentX = cx;
      this.lastSentY = cy;
      this.lastSentZ = cz;
      this.lastSentYaw = cyaw;
      return true;
    } catch {
      return false;
    }
  }

  /** Smoothly interpolates peer avatars toward their latest network targets. */
  step(dtSec: number): PeerRenderState[] {
    const t = Math.min(1, Math.max(0.05, dtSec * 12));
    const nowMs = this.now();
    const out: PeerRenderState[] = [];
    for (const [conn, p] of this.peers.entries()) {
      // Expire ghost peers if no updates arrive for 25s
      if (nowMs - p.lastUpdateMs > 25_000) {
        this.peers.delete(conn);
        continue;
      }
      const dx = p.targetX - p.x;
      const dz = p.targetZ - p.z;
      const distSq = dx * dx + dz * dz;
      p.x += dx * t;
      p.y += (p.targetY - p.y) * t;
      p.z += dz * t;
      p.yaw = lerpAngle(p.yaw, p.targetYaw, t);
      p.moving = distSq > 0.004;
      if (p.emote && p.emoteUntil <= nowMs) {
        delete p.emote;
      }
      out.push(p);
    }
    return out;
  }

  /** Snapshot of current peer tracks (useful for tests and minimap). */
  snapshotPeers(): PeerRenderState[] {
    return Array.from(this.peers.values());
  }

  private setStatus(next: WorldNetStatus): void {
    this.status = next;
    this.onStatus?.(next, this.technicianCount);
  }

  private handleMessage(ws: WebSocket, data: unknown): void {
    if (ws !== this.ws || this.stopped) return;
    const msg = parse(data);
    if (!msg) return;
    this.dispatch(msg);
  }

  private dispatch(msg: ServerMsg): void {
    switch (msg.t) {
      case "hello": {
        this.selfConn = msg.conn;
        // A new connection: the server may have been upgraded meanwhile.
        this.gameRefused = false;
        this.gameHeld = false;
        this.gameInFlight.clear();
        this.subReqId = this.nextId++;
        try {
          this.ws?.send(JSON.stringify({ v: VERSION, id: this.subReqId, t: "sub", room: WORLD_ROOM }));
        } catch {
          this.setStatus("solo");
        }
        return;
      }
      case "subscribed": {
        if (msg.room === WORLD_ROOM) {
          this.subscribed = true;
          this.moveRejected = false;
          this.gameHeld = false;
          this.setStatus("live");
          this.flushGame();
        }
        return;
      }
      case "unsubscribed": {
        if (msg.room === WORLD_ROOM) {
          this.subscribed = false;
          this.peers.clear();
          this.presenceUsers = [];
          this.setStatus("solo");
        }
        return;
      }
      case "error": {
        // Older server or missing World:0 grant -> fail open to solo exploration
        if (msg.id !== undefined && msg.id === this.subReqId) {
          this.subscribed = false;
          this.setStatus("solo");
          return;
        }
        const game = msg.id !== undefined ? this.gameInFlight.get(msg.id) : undefined;
        if (game) {
          // A game frame's error never stops moves (avatar, keepalives, presence).
          this.gameInFlight.delete(msg.id!);
          if (msg.code === "forbidden") {
            // "not subscribed" (stale window): resend it after the next `subscribed`.
            if (!this.gameHeld) this.gameRequeued = 0;
            this.gameQueue.splice(this.gameRequeued++, 0, game); // in the order they were sent
            this.gameHeld = true;
          } else if (msg.code === "bad_request" || msg.code === "unsupported_version") {
            // A server older than `world_game` (or a frame it finds invalid): no more games.
            this.gameRefused = true;
            this.gameQueue.length = 0;
          }
          return;
        }
        if (msg.code === "bad_request" || msg.code === "forbidden" || msg.code === "unsupported_version") {
          this.moveRejected = true;
          if (!this.subscribed) this.setStatus("solo");
        }
        return;
      }
      case "presence": {
        if (msg.room !== WORLD_ROOM) return;
        this.presenceUsers = msg.users;
        const presentIds = new Set(msg.users.map((u) => u.id));
        for (const [conn, p] of this.peers.entries()) {
          if (!presentIds.has(p.userId)) {
            this.peers.delete(conn);
          }
        }
        for (const u of msg.users) {
          if (u.id !== this.selfUserId && !this.knownUserIds.has(u.id)) {
            this.knownUserIds.add(u.id);
            this.onPeerJoin?.(u.name);
          }
        }
        for (const id of Array.from(this.knownUserIds)) {
          if (!presentIds.has(id)) this.knownUserIds.delete(id);
        }
        this.onStatus?.(this.status, this.technicianCount);
        return;
      }
      case "world_peer": {
        if (msg.conn === this.selfConn) return;
        this.lastSeenMs.set(msg.user.id, this.now());
        const x = clampServerCoord(msg.x, -SERVER_MAX_XZ, SERVER_MAX_XZ);
        const y = clampServerCoord(msg.y, 0, SERVER_MAX_Y) || EYE_HEIGHT;
        const z = clampServerCoord(msg.z, -SERVER_MAX_XZ, SERVER_MAX_XZ);
        const yaw = Number.isFinite(msg.yaw) ? msg.yaw : 0;
        const nowMs = this.now();
        const existing = this.peers.get(msg.conn);
        if (existing) {
          existing.targetX = x;
          existing.targetY = y;
          existing.targetZ = z;
          existing.targetYaw = yaw;
          existing.lastUpdateMs = nowMs;
          if (msg.emote) {
            existing.emote = msg.emote;
            existing.emoteUntil = nowMs + EMOTE_DURATION_MS;
          }
          return;
        }
        const av = msg.user.avatar;
        const color = av?.color && SAFE_COLOR.test(av.color) ? av.color : `hsl(${hue(msg.user.id)} 62% 48%)`;
        const fg = av?.fg && SAFE_COLOR.test(av.fg) ? av.fg : "#ffffff";
        const peer: PeerTrack = {
          conn: msg.conn,
          userId: msg.user.id,
          name: msg.user.name || `User #${msg.user.id}`,
          initials: av?.initials || initials(msg.user.name || "U"),
          color,
          fg,
          x,
          y,
          z,
          yaw,
          targetX: x,
          targetY: y,
          targetZ: z,
          targetYaw: yaw,
          moving: false,
          emoteUntil: msg.emote ? nowMs + EMOTE_DURATION_MS : 0,
          lastUpdateMs: nowMs,
        };
        if (msg.emote) peer.emote = msg.emote;
        if (av) peer.avatar = av;
        this.peers.set(msg.conn, peer);
        this.onStatus?.(this.status, this.technicianCount);
        return;
      }
      case "bye": {
        this.subscribed = false;
        this.peers.clear();
        this.setStatus("solo");
        return;
      }
      case "pong":
      case "event":
      case "regrant":
      case "watching":
      case "resync":
      case "changed":
      case "lock":
      case "notification":
      case "draft_info":
      case "draft":
      case "draft_request":
      case "draft_image_ok":
      case "draft_image":
        return;
      case "world_game_peer":
        if (msg.conn === this.selfConn) return;
        this.onGame?.({ fromUserId: msg.user.id, m: msg.m, k: msg.k, a: msg.a });
        return;
    }
  }
}
