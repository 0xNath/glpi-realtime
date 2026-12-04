import type { ErrorCode } from "./protocol.ts";

export type DiagnosticsState = "connecting" | "open" | "reconnecting" | "closed" | "degraded";

/** Default bounded ring-buffer capacity for rolling RTT samples. */
export const RTT_WINDOW_SIZE = 20;

export interface DiagnosticsSnapshot {
  readonly state: DiagnosticsState;
  readonly connectAttempts: number;
  readonly reconnectCount: number;
  readonly messagesIn: number;
  readonly messagesOut: number;
  readonly lastErrorCode: ErrorCode | null;
  readonly activeRooms: readonly string[];
  readonly lastPingRttMs: number | null;
  readonly avgRttMs: number | null;
  readonly features: readonly string[];
}

export interface DiagnosticsHandle {
  readonly snapshot: () => DiagnosticsSnapshot;
}

const SENSITIVE_KEY_PATTERN = /(token|secret|cookie|password|auth|session|draft|html|email|user|name|pii)/i;

/**
 * Returns a shallow plain-object copy with any sensitive or secret-looking keys removed.
 * Used as a defense-in-depth guard when exposing diagnostic data to `window`.
 */
export function stripSensitiveFields<T extends Record<string, unknown>>(source: T): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) continue;
    clean[key] = source[key];
  }
  return clean;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Lightweight, zero-secret in-memory connection health & RTT tracker.
 *
 * Never stores tokens, cookies, draft text, URLs with query parameters, or user PII.
 * Snapshots are deeply frozen plain JSON-serializable objects.
 */
export class DiagnosticsTracker {
  private state: DiagnosticsState = "closed";
  private connectAttempts = 0;
  private reconnectCount = 0;
  private messagesIn = 0;
  private messagesOut = 0;
  private lastErrorCode: ErrorCode | null = null;
  private readonly rooms = new Set<string>();
  private features: readonly string[] = [];

  private readonly rttCapacity: number;
  private readonly rttBuffer: number[];
  private rttWriteIndex = 0;
  private rttCount = 0;
  private lastPingRttMs: number | null = null;

  constructor(rttWindowSize = RTT_WINDOW_SIZE) {
    const capacity = Number.isFinite(rttWindowSize) ? Math.max(1, Math.floor(rttWindowSize)) : RTT_WINDOW_SIZE;
    this.rttCapacity = capacity;
    this.rttBuffer = Array.from<number>({ length: capacity }).fill(0);
  }

  setState(state: DiagnosticsState): void {
    this.state = state;
  }

  recordConnectAttempt(isReconnect = false): void {
    this.connectAttempts += 1;
    if (isReconnect) {
      this.reconnectCount += 1;
      this.state = "reconnecting";
    } else {
      this.state = "connecting";
    }
  }

  recordMessageIn(): void {
    this.messagesIn += 1;
  }

  recordMessageOut(): void {
    this.messagesOut += 1;
  }

  recordError(code: ErrorCode): void {
    this.lastErrorCode = code;
  }

  joinRoom(room: string): void {
    if (room) this.rooms.add(room);
  }

  leaveRoom(room: string): void {
    this.rooms.delete(room);
  }

  clearRooms(): void {
    this.rooms.clear();
  }

  setFeatures(features: Iterable<string>): void {
    const unique = new Set<string>();
    for (const f of features) {
      const trimmed = f.trim();
      if (trimmed) unique.add(trimmed);
    }
    this.features = Array.from(unique).sort(compareStrings);
  }

  recordRtt(rttMs: number): void {
    if (!Number.isFinite(rttMs) || rttMs < 0) return;
    this.rttBuffer[this.rttWriteIndex] = rttMs;
    this.rttWriteIndex = (this.rttWriteIndex + 1) % this.rttCapacity;
    if (this.rttCount < this.rttCapacity) {
      this.rttCount += 1;
    }
    this.lastPingRttMs = rttMs;
  }

  /** Number of RTT samples currently held in the ring buffer (at most `rttWindowSize`). */
  get sampleCount(): number {
    return this.rttCount;
  }

  private computeAvgRtt(): number | null {
    if (this.rttCount === 0) return null;
    let sum = 0;
    for (let i = 0; i < this.rttCount; i += 1) {
      sum += this.rttBuffer[i] ?? 0;
    }
    return Math.round((sum / this.rttCount) * 100) / 100;
  }

  /** Returns a frozen, plain JSON-serializable diagnostics snapshot. */
  snapshot(): DiagnosticsSnapshot {
    const activeRooms = Object.freeze(Array.from(this.rooms).sort(compareStrings));
    const features = Object.freeze([...this.features]);
    const raw: DiagnosticsSnapshot = {
      state: this.state,
      connectAttempts: this.connectAttempts,
      reconnectCount: this.reconnectCount,
      messagesIn: this.messagesIn,
      messagesOut: this.messagesOut,
      lastErrorCode: this.lastErrorCode,
      activeRooms,
      lastPingRttMs: this.lastPingRttMs,
      avgRttMs: this.computeAvgRtt(),
      features,
    };
    const clean = stripSensitiveFields(raw as unknown as Record<string, unknown>) as unknown as DiagnosticsSnapshot;
    return Object.freeze(clean);
  }

  /** Returns a frozen read-only handle suitable for `window.__glpiRealtimeDiagnostics`. */
  handle(): DiagnosticsHandle {
    return Object.freeze({
      snapshot: () => this.snapshot(),
    });
  }
}
