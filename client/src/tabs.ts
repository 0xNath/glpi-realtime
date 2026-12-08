import type { InboxList } from "./inbox.ts";
import type { SoundKind } from "./sound.ts";

/**
 * Cross-tab coordination for one browser origin (same profile, zero server state).
 *
 * Elects a single leader tab (the most recently opened or focused tab) so that:
 * - only the leader fetches `ajax/inbox.php` on live pushes and broadcasts the list to followers;
 * - only the leader shows the tab title `(N)` badge, favicon dot, and desktop notifications;
 * - only one tab plays the notification chime (with fallback to a follower whose AudioContext
 *   is already unlocked when the newest tab was opened in the background without a click).
 */

export const TAB_CHANNEL = "glpi-rt-tabs";
export const LEADER_KEY = "glpi-rt-leader";
export const CHIME_CLAIM_KEY = "glpi-rt-chime-last";
export const LEADER_HEARTBEAT_MS = 5_000;
export const LEADER_TTL_MS = 15_000;
export const CHIME_COOLDOWN_MS = 2_000;

export interface InboxBroadcast {
  list: InboxList;
  withRead: boolean;
  full: boolean;
}

export interface TimelineBroadcast {
  room: string;
  url: string;
  html: string;
  fetchedAt?: number;
}

interface LeaderRecord {
  id: string;
  openedAt: number;
  focusedAt: number;
  ts: number;
}

type ChannelMessage =
  | { type: "claim"; id: string; openedAt: number; focusedAt: number; ts: number; explicit: boolean }
  | { type: "bye"; id: string }
  | { type: "inbox"; from: string; list: InboxList; withRead: boolean; full: boolean; scope?: string }
  | { type: "timeline"; from: string; room: string; url: string; html: string; fetchedAt?: number; scope?: string }
  | { type: "ring"; from: string; kind: SoundKind };

interface ChannelLike {
  postMessage(msg: unknown): void;
  addEventListener(type: "message", fn: (e: { data: unknown }) => void): void;
  removeEventListener(type: "message", fn: (e: { data: unknown }) => void): void;
  close(): void;
}

export interface TabCoordinatorOptions {
  win?: Window;
  doc?: Document;
  now?: () => number;
  /** Injected in tests to simulate multiple tabs sharing a BroadcastChannel. */
  createChannel?: (name: string) => ChannelLike | null;
  heartbeatMs?: number;
  ttlMs?: number;
  /** Optional user/interface scope isolating inbox & timeline broadcasts across logins/profiles. */
  scope?: string | null;
  /** When true, inbox/timeline broadcasts are neither sent nor accepted until `setScope()` is set. */
  requireScope?: boolean;
}

function compareRank(a: Pick<LeaderRecord, "focusedAt" | "openedAt" | "id">, b: Pick<LeaderRecord, "focusedAt" | "openedAt" | "id">): number {
  if (a.focusedAt !== b.focusedAt) return a.focusedAt - b.focusedAt;
  if (a.openedAt !== b.openedAt) return a.openedAt - b.openedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function parseRecord(raw: string | null | undefined): LeaderRecord | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Partial<LeaderRecord>;
    if (
      typeof o.id === "string" &&
      o.id !== "" &&
      typeof o.openedAt === "number" &&
      typeof o.focusedAt === "number" &&
      typeof o.ts === "number"
    ) {
      return { id: o.id, openedAt: o.openedAt, focusedAt: o.focusedAt, ts: o.ts };
    }
  } catch {
    /* malformed storage */
  }
  return null;
}

function defaultChannel(win: Window, name: string): ChannelLike | null {
  const BC = (win as unknown as { BroadcastChannel?: new (n: string) => ChannelLike }).BroadcastChannel;
  if (typeof BC !== "function") return null;
  try {
    const ch = new BC(name);
    // In Node.js test environments, an unclosed BroadcastChannel keeps the event loop alive.
    (ch as { unref?: () => void }).unref?.();
    return ch;
  } catch {
    return null;
  }
}

export class TabCoordinator {
  readonly id: string;
  private readonly win: Window | null;
  private readonly doc: Document | null;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly requireScope: boolean;
  private scope: string | null;
  private readonly channel: ChannelLike | null;
  private readonly openedAt: number;
  private focusedAt: number;
  private leader = true;
  private destroyed = false;
  private readonly leaderListeners = new Set<(leader: boolean) => void>();
  private readonly inboxListeners = new Set<(msg: InboxBroadcast) => void>();
  private readonly timelineListeners = new Set<(msg: TimelineBroadcast) => void>();
  private readonly ringListeners = new Set<(kind: SoundKind) => void>();
  private readonly heartbeatTimer: ReturnType<typeof setInterval> | null;
  private readonly onMessageBound: (e: { data: unknown }) => void;
  private readonly onFocusBound: () => void;
  private readonly onVisibilityBound: () => void;
  private readonly onPageHideBound: () => void;
  private readonly onStorageBound: (e: StorageEvent) => void;

  constructor(opts: TabCoordinatorOptions = {}) {
    this.win = opts.win ?? (typeof window !== "undefined" ? window : null);
    this.doc = opts.doc ?? this.win?.document ?? (typeof document !== "undefined" ? document : null);
    this.now = opts.now ?? (() => Date.now());
    this.ttlMs = opts.ttlMs ?? LEADER_TTL_MS;
    this.requireScope = opts.requireScope === true;
    this.scope = opts.scope ?? null;
    const t = this.now();
    this.openedAt = t;
    this.focusedAt = t;
    this.id = `${t.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

    const factory = opts.createChannel ?? ((n: string) => (this.win ? defaultChannel(this.win, n) : null));
    this.channel = factory(TAB_CHANNEL);

    this.onMessageBound = (e) => this.handleMessage(e.data);
    this.onFocusBound = () => this.claim(true);
    this.onVisibilityBound = () => {
      if (this.doc?.visibilityState === "visible") this.claim(true);
    };
    this.onPageHideBound = () => this.destroy();
    this.onStorageBound = (e) => {
      if (e.key !== LEADER_KEY) return;
      const rec = parseRecord(e.newValue);
      if (!rec) {
        if (!this.leader) this.claim(false);
        return;
      }
      if (rec.id !== this.id) this.setLeader(false);
    };

    this.channel?.addEventListener("message", this.onMessageBound);
    this.win?.addEventListener("focus", this.onFocusBound);
    this.win?.addEventListener("pagehide", this.onPageHideBound);
    this.win?.addEventListener("storage", this.onStorageBound);
    this.doc?.addEventListener("visibilitychange", this.onVisibilityBound);

    // Newly opened tab claims leadership so title/sound follow the latest opened tab.
    this.claim(true);

    const hb = opts.heartbeatMs ?? LEADER_HEARTBEAT_MS;
    if (hb > 0) {
      this.heartbeatTimer = setInterval(() => this.tick(), hb);
      (this.heartbeatTimer as { unref?: () => void }).unref?.();
    } else {
      this.heartbeatTimer = null;
    }
  }

  /** Whether this tab currently holds leadership for this browser origin. */
  isLeader(): boolean {
    return this.leader;
  }

  /** Whether cross-tab BroadcastChannel messaging is available in this browser. */
  hasChannel(): boolean {
    return this.channel !== null;
  }

  onLeaderChange(cb: (leader: boolean) => void): () => void {
    this.leaderListeners.add(cb);
    return () => this.leaderListeners.delete(cb);
  }

  onInbox(cb: (msg: InboxBroadcast) => void): () => void {
    this.inboxListeners.add(cb);
    return () => this.inboxListeners.delete(cb);
  }

  onTimeline(cb: (msg: TimelineBroadcast) => void): () => void {
    this.timelineListeners.add(cb);
    return () => this.timelineListeners.delete(cb);
  }

  onRingRequest(cb: (kind: SoundKind) => void): () => void {
    this.ringListeners.add(cb);
    return () => this.ringListeners.delete(cb);
  }

  /** Updates the user/interface broadcast scope (e.g. `u42:central`). */
  setScope(scope: string | null): void {
    this.scope = scope;
  }

  /** Shares a freshly fetched inbox list with sibling tabs so they do not refetch. */
  broadcastInbox(list: InboxList, meta: { withRead: boolean; full: boolean }): void {
    if (this.destroyed || !this.channel) return;
    if (this.requireScope && this.scope === null) return;
    try {
      this.channel.postMessage({
        type: "inbox",
        from: this.id,
        list,
        withRead: meta.withRead,
        full: meta.full,
        ...(this.scope !== null ? { scope: this.scope } : {}),
      } satisfies ChannelMessage);
    } catch {
      /* channel closed or data uncloneable */
    }
  }

  /** Shares a freshly fetched GLPI timeline HTML fragment with sibling tabs on the same room. */
  broadcastTimeline(room: string, url: string, html: string, fetchedAt?: number): void {
    if (this.destroyed || !this.channel) return;
    if (this.requireScope && this.scope === null) return;
    try {
      this.channel.postMessage({
        type: "timeline",
        from: this.id,
        room,
        url,
        html,
        ...(fetchedAt !== undefined ? { fetchedAt } : {}),
        ...(this.scope !== null ? { scope: this.scope } : {}),
      } satisfies ChannelMessage);
    } catch {
      /* channel closed or data uncloneable */
    }
  }

  /** Asks a sibling tab with an unlocked AudioContext to play a chime once. */
  requestRing(kind: SoundKind): void {
    if (this.destroyed || !this.channel) return;
    try {
      this.channel.postMessage({ type: "ring", from: this.id, kind } satisfies ChannelMessage);
    } catch {
      /* channel closed */
    }
  }

  /**
   * Cross-tab chime cooldown gate (2 s across all tabs of this browser origin).
   * Returns true if this tab claimed the slot and should play the chime.
   */
  claimChime(cooldownMs = CHIME_COOLDOWN_MS): boolean {
    const t = this.now();
    try {
      const storage = this.win?.localStorage;
      if (!storage) return true;
      const last = Number(storage.getItem(CHIME_CLAIM_KEY) ?? "0");
      if (Number.isFinite(last) && t - last < cooldownMs) return false;
      storage.setItem(CHIME_CLAIM_KEY, String(t));
      return true;
    } catch {
      return true;
    }
  }

  /** Explicitly claims leadership (called on open, focus, or failover). */
  claim(explicit: boolean): void {
    if (this.destroyed) return;
    const t = this.now();
    if (explicit) this.focusedAt = t;
    const rec: LeaderRecord = { id: this.id, openedAt: this.openedAt, focusedAt: this.focusedAt, ts: t };
    if (!explicit) {
      const existing = this.readLeader();
      if (existing && existing.id !== this.id && t - existing.ts < this.ttlMs && compareRank(existing, rec) > 0) {
        this.setLeader(false);
        return;
      }
    }
    this.writeLeader(rec);
    this.setLeader(true);
    try {
      this.channel?.postMessage({ type: "claim", ...rec, explicit } satisfies ChannelMessage);
    } catch {
      /* channel closed */
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
    this.channel?.removeEventListener("message", this.onMessageBound);
    this.win?.removeEventListener("focus", this.onFocusBound);
    this.win?.removeEventListener("pagehide", this.onPageHideBound);
    this.win?.removeEventListener("storage", this.onStorageBound);
    this.doc?.removeEventListener("visibilitychange", this.onVisibilityBound);
    if (this.leader) {
      const current = this.readLeader();
      if (current?.id === this.id) this.clearLeader();
      try {
        this.channel?.postMessage({ type: "bye", id: this.id } satisfies ChannelMessage);
      } catch {
        /* ignore */
      }
    }
    try {
      this.channel?.close();
    } catch {
      /* ignore */
    }
  }

  private tick(): void {
    if (this.destroyed) return;
    const t = this.now();
    const current = this.readLeader();
    if (this.leader) {
      if (current && current.id !== this.id && t - current.ts < this.ttlMs) {
        this.setLeader(false);
        return;
      }
      this.writeLeader({ id: this.id, openedAt: this.openedAt, focusedAt: this.focusedAt, ts: t });
    } else if (!current || t - current.ts >= this.ttlMs) {
      this.claim(false);
    }
  }

  private handleMessage(raw: unknown): void {
    if (this.destroyed || !raw || typeof raw !== "object") return;
    const msg = raw as Partial<ChannelMessage>;
    if (msg.type === "claim" && typeof msg.id === "string" && msg.id !== this.id) {
      if (typeof msg.openedAt !== "number" || typeof msg.focusedAt !== "number") return;
      const incoming = { id: msg.id, openedAt: msg.openedAt, focusedAt: msg.focusedAt };
      const mine = { id: this.id, openedAt: this.openedAt, focusedAt: this.focusedAt };
      if (msg.explicit || compareRank(incoming, mine) >= 0) {
        this.setLeader(false);
      } else if (this.leader) {
        // Reassert leadership over a lower-ranked failover candidate.
        this.claim(false);
      }
      return;
    }
    if (msg.type === "bye" && typeof msg.id === "string" && msg.id !== this.id) {
      if (!this.leader) this.claim(false);
      return;
    }
    if (msg.type === "inbox" && msg.from !== this.id && msg.list && typeof msg.withRead === "boolean" && typeof msg.full === "boolean") {
      if (this.requireScope && this.scope === null) return;
      const incomingScope = typeof msg.scope === "string" ? msg.scope : null;
      if (incomingScope !== this.scope) return;
      for (const cb of this.inboxListeners) cb({ list: msg.list, withRead: msg.withRead, full: msg.full });
      return;
    }
    if (msg.type === "timeline" && msg.from !== this.id && typeof msg.room === "string" && typeof msg.url === "string" && typeof msg.html === "string") {
      if (this.requireScope && this.scope === null) return;
      const incomingScope = typeof msg.scope === "string" ? msg.scope : null;
      if (incomingScope !== this.scope) return;
      const payload: TimelineBroadcast = {
        room: msg.room,
        url: msg.url,
        html: msg.html,
        ...(typeof msg.fetchedAt === "number" && Number.isFinite(msg.fetchedAt) ? { fetchedAt: msg.fetchedAt } : {}),
      };
      for (const cb of this.timelineListeners) cb(payload);
      return;
    }
    if (msg.type === "ring" && msg.from !== this.id && (msg.kind === "default" || msg.kind === "mention" || msg.kind === "urgent")) {
      for (const cb of this.ringListeners) cb(msg.kind);
    }
  }

  private setLeader(next: boolean): void {
    if (this.leader === next) return;
    this.leader = next;
    for (const cb of this.leaderListeners) cb(next);
  }

  private readLeader(): LeaderRecord | null {
    try {
      return parseRecord(this.win?.localStorage?.getItem(LEADER_KEY));
    } catch {
      return null;
    }
  }

  private writeLeader(rec: LeaderRecord): void {
    try {
      this.win?.localStorage?.setItem(LEADER_KEY, JSON.stringify(rec));
    } catch {
      /* storage unavailable */
    }
  }

  private clearLeader(): void {
    try {
      this.win?.localStorage?.removeItem(LEADER_KEY);
    } catch {
      /* storage unavailable */
    }
  }
}
