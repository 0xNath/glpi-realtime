import { glpiHeaders } from "../http.ts";

export type TribunalGame = "potato" | "chairs" | "phone" | "roulette";

export interface TribunalPlayer {
  id: number;
  name: string;
}

export interface TribunalTicket {
  id: number;
  /** Null when the viewer may not read the ticket (classified). */
  name: string | null;
  /** Time to resolve, unix seconds. */
  ttr: number;
  url: string;
}

export interface TribunalMatch {
  id: string;
  game: TribunalGame;
  seed: number;
  players: TribunalPlayer[];
  referee: number;
  group: { id: number; name: string };
  /** Unix ms. */
  starts_at: number;
  ticket: TribunalTicket | null;
}

export interface TribunalState {
  available: boolean;
  assign_enabled?: boolean;
  lobby?: TribunalPlayer[];
  starts_in_ms?: number | null;
  match?: TribunalMatch | null;
  verdict?: { loser: number } | null;
  accepted?: boolean;
  caps?: number[];
}

export interface AcceptReply {
  ok: boolean;
  outcome?: "assigned" | "open_only" | "no_jurisdiction" | "acquitted";
  url?: string;
}

export const POLL_IN_ROOM_MS = 1_000;
export const POLL_ELSEWHERE_MS = 3_000;

export interface TribunalOptions {
  rootDoc: string;
  fetch?: typeof fetch;
  now?: () => number;
  onState: (s: TribunalState) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class TribunalClient {
  private readonly url: string;
  private readonly fetchFn: typeof fetch;
  private readonly onState: (s: TribunalState) => void;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private last: TribunalState = { available: false };
  private timer: unknown = null;
  private running = false;
  private inside = false;

  constructor(opts: TribunalOptions) {
    this.url = `${opts.rootDoc.replace(/\/+$/, "")}/plugins/realtime/ajax/tribunal.php`;
    this.fetchFn = opts.fetch ?? ((...a) => fetch(...a));
    this.onState = opts.onState;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /** Starts polling: every second while inside the room, every 3 s elsewhere (for the caps). */
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.tick();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  setInside(inside: boolean): void {
    this.inside = inside;
  }

  private async tick(): Promise<void> {
    this.timer = null;
    await this.poll();
    if (this.running && this.timer === null) {
      this.timer = this.setTimer(() => void this.tick(), this.inside ? POLL_IN_ROOM_MS : POLL_ELSEWHERE_MS);
    }
  }

  /** Fetches the state; on any failure keeps (and returns) the last known one. */
  async poll(): Promise<TribunalState> {
    try {
      const r = await this.fetchFn(`${this.url}?action=state`, { credentials: "same-origin", headers: glpiHeaders() });
      if (!r.ok) return this.last;
      const body = (await r.json()) as TribunalState | null;
      if (!body || typeof body !== "object" || typeof body.available !== "boolean") return this.last;
      this.last = body;
      this.onState(body);
    } catch {
      /* keep the last state */
    }
    return this.last;
  }

  async join(): Promise<void> {
    await this.post({ action: "join" });
  }

  async leave(): Promise<void> {
    await this.post({ action: "leave" });
  }

  async verdict(matchId: string, loser: number, absent: number[]): Promise<void> {
    await this.post({ action: "verdict", match: matchId, loser, absent });
  }

  async accept(matchId: string): Promise<AcceptReply> {
    try {
      const body = (await this.post({ action: "accept", match: matchId })) as AcceptReply | null;
      return body && typeof body.ok === "boolean" ? body : { ok: false };
    } catch {
      return { ok: false };
    }
  }

  private async post(payload: Record<string, unknown>): Promise<unknown> {
    const r = await this.fetchFn(this.url, {
      method: "POST",
      credentials: "same-origin",
      headers: glpiHeaders(undefined, true),
      body: JSON.stringify(payload),
    });
    if (!r.ok) throw new Error(`tribunal ${r.status}`);
    return r.json();
  }
}
