import { backoff, jitter } from "./backoff.ts";
import { DiagnosticsTracker } from "./diagnostics.ts";
import { CLOSE_REVOKED, type ClientMsg, type Holder, type LockScope, parse, type PresenceUser, type ServerMsg, type ServerMsgOf, VERSION } from "./protocol.ts";

export type State = "idle" | "connecting" | "open" | "waiting" | "revoked" | "stopped";

type Handler = (msg: ServerMsg) => void;

export interface ClientOptions {
  url: string;
  /** Injected in tests. */
  WebSocket?: typeof WebSocket;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (h: unknown) => void;
  random?: () => number;
  debug?: (...args: unknown[]) => void;
  /**
   * Asks GLPI to recompute the grant of this session on `room` (ajax/grant.php), after
   * the server announced that rights on the item may have changed.
   */
  regrant?: (room: string) => Promise<unknown>;
  /** Clock (tests). */
  now?: () => number;
  /**
   * A GLPI request (ajax/session.php): GLPI issues a new token if Valkey lost ours (restart
   * without persistence). Resolves `true` when the GLPI session is alive for this tab's
   * identity/profile, `"retry"` when GLPI was transiently unreachable (network error, 5xx,
   * 429), `false` when definitively logged out/rejected, or `"revoked"` when the session
   * permanently switched identity/profile (must never retry).
   * `startedAt` is the client clock timestamp captured before any jitter delay.
   */
  refreshSession?: (startedAt?: number) => Promise<boolean | "revoked" | "retry">;
  /** Upper bound (ms) of the random delay before calling `regrant` (default 3 000). */
  regrantJitterMs?: number;
  /** Upper bound (ms) of the random delay before calling `refreshSession` (default 3 000). */
  refreshJitterMs?: number;
  /** Optional diagnostics tracker (one is created automatically if omitted). */
  diagnostics?: DiagnosticsTracker;
  /** Send periodic protocol pings using `hello.ping_interval` to measure live RTT (default false). */
  heartbeat?: boolean;
  /**
   * Expected GLPI user ID for this page (from `<meta name="glpi-realtime-user">`).
   * If any `hello` reports a different user ID (account switch / impersonation in another tab),
   * the client revokes itself immediately rather than mixing sessions or scopes.
   */
  expectedUserId?: number | null;
}

/** Connections refused in a row (401: token unknown) before asking GLPI for a new one. */
const REFUSED_BEFORE_REFRESH = 2;
/** At most one session refresh per this long (a real revocation must not loop). */
const REFRESH_INTERVAL_MS = 30_000;
/** Default spread (ms) before `ajax/grant.php` on `regrant` (well under the 30 s server timeout). */
export const REGRANT_JITTER_MS = 3_000;
/** Default spread (ms) before `ajax/session.php` on session refresh. */
export const REFRESH_JITTER_MS = 3_000;
/** Valid WHATWG private close code sent when the missed-pong watchdog closes a dead socket. */
export const CLOSE_HEARTBEAT_TIMEOUT = 4008;

/**
 * One WebSocket per tab, shared by every feature. Rooms are remembered and
 * re-subscribed after each reconnection; the server re-checks grants every time.
 *
 * A room the server refuses after having accepted it is first granted again by GLPI (its
 * grant may have been lost with Valkey's data); refused again (rights lost), it is
 * forgotten and reported as `unsubscribed` with `reason: "forbidden"`.
 *
 * Valkey lost the session (restart without persistence): the server closes the socket as
 * revoked, or refuses it (401). GLPI is asked for a new token, then the tab reconnects;
 * if the GLPI session has ended, the tab stays disconnected.
 */
export class RealtimeClient {
  private _state: State = "idle";
  private readonly stateListeners = new Set<(s: State) => void>();
  /** Connection state; listeners (onState) hear each change. */
  get state(): State {
    return this._state;
  }
  set state(s: State) {
    if (s === this._state) return;
    this._state = s;
    for (const l of this.stateListeners) {
      try {
        l(s);
      } catch (e) {
        this.o.debug?.("realtime: state listener failed", e);
      }
    }
  }
  /** Whether the last attempt failed (reconnecting after a loss, not the first connection). */
  get retrying(): boolean {
    return this.attempt > 0;
  }
  onState(cb: (s: State) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }
  user: { id: number; name: string } | null = null;
  /** Id of the current connection (from `hello`). */
  conn: string | null = null;
  /** Lifetime of a fields lock on the server, seconds (from `hello`). */
  lockTtl = 30;

  /** Connection health & RTT diagnostics (zero-secret, read-only snapshot). */
  readonly diagnostics: DiagnosticsTracker;

  private ws: WebSocket | null = null;
  private attempt = 0;
  private timer: unknown = null;
  /** Pending recovery jitter timers (regrant, session refresh), cleared on stop(). */
  private readonly timers = new Set<unknown>();
  private pingTimer: unknown = null;
  private pingIntervalMs = 0;
  /** Consecutive unanswered heartbeat pings before declaring the socket dead. */
  private missedPings = 0;
  /** In-flight `ping` message timestamps: id → sentAt (ms). */
  private readonly pendingPings = new Map<number, number>();
  private nextId = 1;
  /** Tab activity; the server assumes `true` on each new connection. */
  private active = true;
  private readonly rooms = new Set<string>();
  /** Items whose presence a list page follows (`watch`), re-sent after reconnection. */
  private watched: string[] = [];
  /** Last `lock` state per `${room}:${scope}`, for late-mounted features (FieldsEditor, LiveTimeline). */
  private readonly locks = new Map<string, Holder | null>();
  /** Last `presence` list per subscribed room, for late-mounted features (FieldsEditor). */
  private readonly presences = new Map<string, PresenceUser[]>();
  private readonly joined = new Set<string>();
  /** Rooms accepted at least once: a later refusal means the rights were lost. */
  private readonly accepted = new Set<string>();
  /** `sub` requests waiting for their reply: id → room. */
  private readonly pendingSubs = new Map<number, string>();
  /** Subscriptions refused as temporarily unavailable (Valkey down) in a row, per room. */
  private readonly subFailures = new Map<string, number>();
  /** Rooms whose grant was successfully recomputed by GLPI (a second refusal: lost). */
  private readonly regranted = new Set<string>();
  /** Transient `regrant()` failures in a row, per room (backed off before declaring lost). */
  private readonly regrantRetries = new Map<string, number>();
  /** Sockets closed in a row before their `hello` (refused handshakes). */
  private refused = 0;
  /** A connection was greeted before: the next one follows a loss. */
  private greetedBefore = false;
  /**
   * Reconnected after a loss: what was published meanwhile never reached this tab. Told
   * as `resync` (as when the server lost messages) once every room is joined again.
   */
  private missed = false;
  private lastRefresh = -Infinity;
  /** Monotonic generation invalidating in-flight session refreshes across stop(). */
  private refreshGen = 0;
  /** Pinned GLPI user ID for this tab (from `expectedUserId` or first `hello`). */
  private pinnedUserId: number | null;
  private readonly handlers = new Map<string, Set<Handler>>();
  private readonly o: Required<Omit<ClientOptions, "debug" | "regrant" | "refreshSession" | "now" | "diagnostics" | "heartbeat" | "expectedUserId">> &
    Pick<ClientOptions, "debug" | "regrant" | "refreshSession"> & { now: () => number; heartbeat: boolean };

  constructor(opts: ClientOptions) {
    this.diagnostics = opts.diagnostics ?? new DiagnosticsTracker();
    this.pinnedUserId = typeof opts.expectedUserId === "number" && opts.expectedUserId > 0 ? opts.expectedUserId : null;
    this.o = {
      WebSocket: globalThis.WebSocket,
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (h) => globalThis.clearTimeout(h as number),
      random: Math.random,
      now: () => Date.now(),
      regrantJitterMs: REGRANT_JITTER_MS,
      refreshJitterMs: REFRESH_JITTER_MS,
      heartbeat: false,
      ...opts,
    };
  }

  start(): void {
    if (this.state === "idle" || this.state === "stopped") this.connect();
  }

  stop(): void {
    this.refreshGen++;
    this.state = "stopped";
    this.resetConnectionState(true);
    this.ws?.close(1000);
    this.ws = null;
    this.diagnostics.setState("closed");
  }

  /** Clears per-connection runtime state consistently across stop, revocation, close, and fresh hello. */
  private resetConnectionState(clearTimers = false): void {
    if (clearTimers) {
      if (this.timer !== null) this.o.clearTimeout(this.timer);
      this.timer = null;
      for (const h of this.timers) this.o.clearTimeout(h);
      this.timers.clear();
    }
    this.clearPingTimer();
    this.missedPings = 0;
    this.pendingPings.clear();
    this.joined.clear();
    this.pendingSubs.clear();
    this.subFailures.clear();
    this.regranted.clear();
    this.regrantRetries.clear();
    this.locks.clear();
    this.presences.clear();
    this.diagnostics.clearRooms();
  }

  /** Message type ("hello", "subscribed", "error", ...) or "*" for all. */
  on<K extends ServerMsg["t"]>(type: K, h: (msg: ServerMsgOf<K>) => void): () => void;
  on(type: "*", h: Handler): () => void;
  on(type: string, h: Handler): () => void;
  on(type: string, h: (msg: never) => void): () => void {
    let set = this.handlers.get(type);
    if (!set) this.handlers.set(type, (set = new Set()));
    set.add(h as Handler);
    return () => set.delete(h as Handler);
  }

  subscribe(room: string): void {
    if (this.rooms.has(room)) return;
    this.rooms.add(room);
    if (this.state === "open") this.sub(room);
  }

  unsubscribe(room: string): void {
    if (!this.rooms.delete(room)) return;
    this.joined.delete(room);
    this.accepted.delete(room);
    this.regranted.delete(room);
    this.regrantRetries.delete(room);
    this.locks.delete(`${room}:fields`);
    this.locks.delete(`${room}:solution`);
    this.presences.delete(room);
    this.diagnostics.leaveRoom(room);
    if (this.state === "open") this.send({ t: "unsub", room });
  }

  setActive(active: boolean): void {
    if (active === this.active) return;
    this.active = active;
    if (this.state === "open") this.send({ t: "activity", active });
  }

  /** Takes or renews a lock of a joined room (fields: editor.ts, solution: timeline.ts). */
  lock(room: string, force = false, scope: LockScope = "fields", reason?: "solution" | "pending"): number | null {
    if (this.state === "open" && this.joined.has(room)) {
      return this.send({ t: "lock", room, ...(force ? { force } : {}), ...(scope !== "fields" ? { scope } : {}), ...(reason ? { reason } : {}) });
    }
    return null;
  }

  unlock(room: string, scope: LockScope = "fields"): void {
    if (this.state === "open" && this.joined.has(room)) this.send({ t: "unlock", room, ...(scope !== "fields" ? { scope } : {}) });
  }

  /** What this tab writes in the room's timeline (null: nothing). */
  compose(room: string, kind: string | null): void {
    if (this.state === "open" && this.joined.has(room)) this.send({ t: "compose", room, kind });
  }

  /** Follows the presence of list rows without being in them (replaces the set). */
  watch(rooms: string[]): void {
    this.watched = rooms;
    if (this.state === "open") this.send({ t: "watch", rooms });
  }

  isWatched(room: string): boolean {
    return this.watched.includes(room);
  }

  lockOf(room: string, scope: LockScope = "fields"): Holder | null {
    return this.locks.get(`${room}:${scope}`) ?? null;
  }

  presenceOf(room: string): PresenceUser[] | null {
    return this.presences.get(room) ?? null;
  }

  /** Items this tab follows (subscribed, joined or not). */
  followed(): string[] {
    return [...this.rooms];
  }

  isJoined(room: string): boolean {
    return this.joined.has(room);
  }

  /** Sends a protocol ping on the open socket to measure RTT. */
  ping(): number | null {
    if (this.state !== "open" || !this.ws) return null;
    return this.send({ t: "ping" });
  }

  /** Sends a message on the open socket; returns its id (replies and errors echo it). */
  send(msg: ClientMsg): number {
    const id = this.nextId++;
    const ws = this.ws;
    if (this.state !== "open" || !ws) return id;
    const readyState = (ws as { readyState?: number }).readyState;
    if (typeof readyState === "number" && readyState !== 1) return id;
    try {
      ws.send(JSON.stringify({ v: VERSION, id, ...msg }));
    } catch (e) {
      this.o.debug?.("realtime: send failed", e);
      return id;
    }
    this.diagnostics.recordMessageOut();
    if (msg.t === "ping") {
      if (this.pendingPings.size >= 20) {
        const oldest = this.pendingPings.keys().next().value;
        if (oldest !== undefined) this.pendingPings.delete(oldest);
      }
      this.pendingPings.set(id, this.o.now());
    }
    return id;
  }

  private clearPingTimer(): void {
    if (this.pingTimer !== null) {
      this.o.clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private schedulePing(): void {
    this.clearPingTimer();
    if (!this.o.heartbeat || this.pingIntervalMs <= 0) return;
    const ws = this.ws;
    this.pingTimer = this.o.setTimeout(() => {
      this.pingTimer = null;
      if (!ws || ws !== this.ws || this.state !== "open") return;
      if (this.pendingPings.size > 0) {
        this.missedPings++;
        if (this.missedPings >= 2) {
          // Notify onClose FIRST so a synchronous native/worker onclose callback cannot
          // feed 1000 instead of 1006, then close with a WHATWG-valid private code (4008).
          this.onClose(ws, 1006);
          try {
            ws.close(CLOSE_HEARTBEAT_TIMEOUT);
          } catch {
            /* ignore */
          }
          return;
        }
      }
      this.ping();
      this.schedulePing();
    }, this.pingIntervalMs);
  }

  private sub(room: string): void {
    this.pendingSubs.set(this.send({ t: "sub", room }), room);
  }

  /**
   * The server could not read the grant (Valkey unavailable): asked again with the
   * reconnection's backoff, on this socket, while the room is still wanted.
   */
  private retrySub(room: string): void {
    const n = this.subFailures.get(room) ?? 0;
    this.subFailures.set(room, n + 1);
    const ws = this.ws;
    this.o.setTimeout(() => {
      if (ws === this.ws && this.state === "open" && this.rooms.has(room) && !this.joined.has(room)) this.sub(room);
    }, backoff(n, this.o.random));
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let fired = false;
      let handle: unknown = null;
      const done = () => {
        if (fired) return;
        fired = true;
        if (handle !== null) this.timers.delete(handle);
        resolve();
      };
      handle = this.o.setTimeout(done, ms);
      if (!fired) this.timers.add(handle);
    });
  }

  /** The server withholds events until GLPI rewrote our grant and we subscribe again. */
  private async regrant(room: string, ws: WebSocket): Promise<void> {
    let ok = true;
    if (this.o.regrant) {
      const wait = jitter(this.o.regrantJitterMs, this.o.random);
      if (wait > 0) {
        await this.delay(wait);
        if (ws !== this.ws || this.state !== "open" || !this.rooms.has(room)) return;
      }
      try {
        const res = await this.o.regrant(room);
        if (res === false) ok = false;
      } catch (e) {
        ok = false;
        this.o.debug?.("realtime: regrant failed", e);
      }
    }
    if (ws !== this.ws || this.state !== "open" || !this.rooms.has(room)) return;
    if (ok) {
      this.regranted.add(room); // refused once more after GLPI answered: the rights are gone
      this.regrantRetries.delete(room);
      this.sub(room);
      return;
    }
    // Transient GLPI failure (5xx / network): retry ajax/grant.php with backoff instead of
    // sending a doomed `sub` that would evict the room (and sibling tabs under SharedHub).
    const retries = (this.regrantRetries.get(room) ?? 0) + 1;
    this.regrantRetries.set(room, retries);
    if (retries <= 2) {
      void this.delay(backoff(retries - 1, this.o.random)).then(() => {
        if (ws === this.ws && this.state === "open" && this.rooms.has(room)) {
          void this.regrant(room, ws);
        }
      });
      return;
    }
    // Retries exhausted: let the server decide (subscribed if grant survived, else forbidden).
    this.regranted.add(room);
    this.regrantRetries.delete(room);
    this.sub(room);
  }

  private lost(room: string): void {
    const known = this.accepted.has(room);
    this.rooms.delete(room);
    this.joined.delete(room);
    this.accepted.delete(room);
    this.regranted.delete(room);
    this.regrantRetries.delete(room);
    this.locks.delete(`${room}:fields`);
    this.locks.delete(`${room}:solution`);
    this.presences.delete(room);
    this.diagnostics.leaveRoom(room);
    if (known) this.emit({ v: VERSION, t: "unsubscribed", room, reason: "forbidden" });
    this.resyncIfRejoined();
  }

  /** After a reconnection, once every room is joined again: `resync` (see `missed`). */
  private resyncIfRejoined(): void {
    if (!this.missed || this.state !== "open") return;
    for (const room of this.rooms) if (!this.joined.has(room)) return;
    this.missed = false;
    this.emit({ v: VERSION, t: "resync" });
  }

  private connect(): void {
    this.timer = null;
    this.diagnostics.recordConnectAttempt(this.attempt > 0 || this.greetedBefore);
    this.state = "connecting";
    let ws: WebSocket;
    try {
      ws = new this.o.WebSocket(this.o.url);
    } catch (e) {
      this.o.debug?.("realtime: cannot open", e);
      return this.retry();
    }
    this.ws = ws;
    ws.onmessage = (ev) => this.onMessage(ws, ev.data);
    ws.onclose = (ev) => this.onClose(ws, ev.code);
    // onerror is always followed by onclose.
  }

  private onMessage(ws: WebSocket, data: unknown): void {
    if (ws !== this.ws || this.state === "stopped") return;
    const msg = parse(data);
    if (!msg) return;
    this.diagnostics.recordMessageIn();
    switch (msg.t) {
      case "hello":
        if (this.pinnedUserId !== null && msg.user.id !== this.pinnedUserId) {
          this.ws = null;
          this.resetConnectionState(true);
          this.state = "revoked";
          this.diagnostics.setState("closed");
          try {
            ws.close(1000);
          } catch {
            /* ignore */
          }
          return;
        }
        if (this.pinnedUserId === null) this.pinnedUserId = msg.user.id;
        this.attempt = 0;
        this.refused = 0;
        this.state = "open"; // listeners see it no longer retrying
        this.user = msg.user;
        this.conn = msg.conn;
        if (msg.lock_ttl) this.lockTtl = msg.lock_ttl;
        this.resetConnectionState(false);
        this.diagnostics.setState("open");
        if (this.o.heartbeat && msg.ping_interval > 0) {
          this.pingIntervalMs = Math.max(5_000, msg.ping_interval * 1000);
          this.schedulePing();
        }
        if (this.greetedBefore) this.missed = true;
        this.greetedBefore = true;
        // Before subscribing, so that our presence entries carry the right state.
        if (!this.active) this.send({ t: "activity", active: false });
        for (const room of this.rooms) this.sub(room);
        if (this.watched.length) this.send({ t: "watch", rooms: this.watched });
        break;
      case "pong": {
        this.missedPings = 0;
        let sentAt: number | undefined;
        if (msg.id !== undefined && this.pendingPings.has(msg.id)) {
          sentAt = this.pendingPings.get(msg.id);
          // Prune this ping and any older dropped pings so one lost ping never halves the watchdog threshold.
          for (const id of Array.from(this.pendingPings.keys())) {
            if (id <= msg.id) this.pendingPings.delete(id);
          }
        } else if (this.pendingPings.size > 0) {
          const first = this.pendingPings.entries().next().value;
          if (first) {
            this.pendingPings.delete(first[0]);
            sentAt = first[1];
          }
        }
        if (sentAt !== undefined) {
          const rtt = this.o.now() - sentAt;
          if (rtt >= 0) this.diagnostics.recordRtt(rtt);
        }
        if (this.state === "open" && this.subFailures.size === 0) {
          this.diagnostics.setState("open");
        }
        break;
      }
      case "subscribed":
        if (msg.id !== undefined) this.pendingSubs.delete(msg.id);
        this.regranted.delete(msg.room);
        this.regrantRetries.delete(msg.room);
        this.subFailures.delete(msg.room);
        if (this.rooms.has(msg.room)) {
          this.joined.add(msg.room);
          this.accepted.add(msg.room);
          this.diagnostics.joinRoom(msg.room);
        }
        if (this.state === "open" && this.subFailures.size === 0) {
          this.diagnostics.setState("open");
        }
        break;
      case "unsubscribed":
        if (msg.reason === "forbidden") {
          this.lost(msg.room);
          return; // emitted by lost()
        }
        this.joined.delete(msg.room);
        this.diagnostics.leaveRoom(msg.room);
        break;
      case "resync":
        if (this.state === "open") this.diagnostics.setState("degraded");
        break;
      case "lock":
        if (this.rooms.has(msg.room)) this.locks.set(`${msg.room}:${msg.scope}`, msg.holder);
        break;
      case "presence":
        if (this.rooms.has(msg.room)) this.presences.set(msg.room, msg.users);
        break;
      case "regrant":
        if (this.ws && this.rooms.has(msg.room)) void this.regrant(msg.room, this.ws);
        break;
      case "error": {
        this.o.debug?.("realtime:", msg.code, msg.message);
        this.diagnostics.recordError(msg.code);
        if (this.state === "open" && (msg.code === "internal" || msg.code === "rate_limited")) {
          this.diagnostics.setState("degraded");
        }
        const room = msg.id !== undefined ? this.pendingSubs.get(msg.id) : undefined;
        if (room !== undefined) {
          this.pendingSubs.delete(msg.id!);
          if (msg.code === "forbidden") {
            this.joined.delete(room);
            // Accepted before: GLPI grants it again (lost with Valkey's data?), once.
            if (this.accepted.has(room) && !this.regranted.has(room) && this.o.regrant && this.ws) {
              void this.regrant(room, this.ws);
            } else {
              this.lost(room);
            }
          } else if (msg.code === "internal") {
            this.retrySub(room);
          }
        }
        break;
      }
    }
    this.emit(msg);
    if (msg.t === "hello" || msg.t === "subscribed") this.resyncIfRejoined();
  }

  private onClose(ws: WebSocket, code: number): void {
    if (ws !== this.ws) return; // a previous socket
    const greeted = this.state === "open";
    this.ws = null;
    this.resetConnectionState(false);
    if (this.state === "stopped") return;
    if (code === CLOSE_REVOKED) {
      // GLPI session ended or changed, or Valkey lost it: GLPI decides.
      return void this.refresh(true);
    }
    this.refused = greeted ? 0 : this.refused + 1;
    if (this.refused >= REFUSED_BEFORE_REFRESH) return void this.refresh(false);
    this.retry();
  }

  /**
   * Asks GLPI for a new token (ajax/session.php), then reconnects. Transient network/5xx/429
   * failures back off and retry rather than permanently revoking the tab; definitive GLPI
   * rejections (401/403/302, profile mismatch) or hitting the refresh cooldown after a
   * revocation mark the client `revoked`.
   */
  private async refresh(revoked: boolean, retrySince?: number): Promise<void> {
    if (this.state === "stopped") return;
    const gen = this.refreshGen;
    const transientRetry = retrySince !== undefined;
    const startedAt = this.o.now();
    const leaseSince = retrySince ?? startedAt;
    let result: boolean | "revoked" | "retry" = false;
    if (this.o.refreshSession && (transientRetry || startedAt - this.lastRefresh >= REFRESH_INTERVAL_MS)) {
      const prevRefresh = this.lastRefresh;
      this.lastRefresh = startedAt;
      this.state = "waiting";
      this.diagnostics.setState("reconnecting");
      if (!transientRetry) {
        const wait = jitter(this.o.refreshJitterMs, this.o.random);
        if (wait > 0) {
          await this.delay(wait);
          if ((this.state as State) === "stopped" || gen !== this.refreshGen) {
            if (this.lastRefresh === startedAt) this.lastRefresh = prevRefresh;
            return;
          }
        }
      }
      try {
        result = await this.o.refreshSession(leaseSince);
      } catch (e) {
        this.o.debug?.("realtime: session refresh failed", e);
        result = "retry";
      }
      if ((this.state as State) === "stopped" || gen !== this.refreshGen) {
        if (this.lastRefresh === startedAt) this.lastRefresh = prevRefresh;
        return;
      }
      if (result === "retry") {
        // Transient network/server failure: do not consume the 30 s cooldown.
        if (this.lastRefresh === startedAt) this.lastRefresh = prevRefresh;
      }
    }
    if (result === true) {
      this.refused = 0;
      this.attempt = 0;
      return this.retry();
    }
    if (result === "retry") {
      if (revoked) {
        const delay = backoff(this.attempt++, this.o.random);
        this.state = "waiting";
        this.diagnostics.setState("reconnecting");
        if (this.timer !== null) this.o.clearTimeout(this.timer);
        this.timer = this.o.setTimeout(() => {
          this.timer = null;
          if (gen !== this.refreshGen) return;
          void this.refresh(true, leaseSince);
        }, delay);
        return;
      }
      return this.retry();
    }
    if (revoked || result === "revoked") {
      this.state = "revoked"; // the next GLPI page issues a new token
      this.diagnostics.setState("closed");
      return;
    }
    this.retry();
  }

  private retry(): void {
    const delay = backoff(this.attempt++, this.o.random);
    this.state = "waiting"; // after counting the attempt: listeners see it as retrying
    this.diagnostics.setState("reconnecting");
    this.o.debug?.(`realtime: reconnecting in ${delay} ms`);
    this.timer = this.o.setTimeout(() => this.connect(), delay);
  }

  private emit(msg: ServerMsg): void {
    for (const key of [msg.t, "*"]) {
      for (const h of this.handlers.get(key) ?? []) {
        try {
          h(msg);
        } catch (e) {
          this.o.debug?.("realtime: handler failed", e);
        }
      }
    }
  }
}
