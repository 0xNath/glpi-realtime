import { glpiHeaders } from "../http.ts";

export const TRIBUNAL_GAMES = ["potato", "chairs", "phone", "roulette"] as const;
export type TribunalGame = (typeof TRIBUNAL_GAMES)[number];

export interface TribunalPlayer {
  id: number;
  name: string;
}

export interface TribunalTicket {
  id: number;
  /** Null when the viewer may not read the ticket (classified). */
  name: string | null;
  /** Time to resolve, unix seconds; null when the viewer may not read the ticket. */
  ttr: number | null;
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
  /** GLPI's clock when it answered, unix ms (compare server times against it, not the browser's). */
  now_ms?: number;
}

export interface AcceptReply {
  ok: boolean;
  outcome?: "assigned" | "open_only" | "no_jurisdiction" | "acquitted";
  url?: string;
}

export const POLL_IN_ROOM_MS = 1_000;
/** Outside the room only the dunce caps are needed; a hidden tab outside it does not poll. */
export const POLL_ELSEWHERE_MS = 15_000;

export interface TribunalOptions {
  rootDoc: string;
  fetch?: typeof fetch;
  now?: () => number;
  onState: (s: TribunalState) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Whether the page is hidden (default: `document.hidden`). */
  isHidden?: () => boolean;
}

const isInt = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);
const isPlayer = (v: unknown): boolean => !!v && typeof v === "object" && isInt((v as TribunalPlayer).id) && typeof (v as TribunalPlayer).name === "string";

/** Light shape check so a malformed body can never reach the renderer. */
function validState(b: unknown): b is TribunalState {
  if (!b || typeof b !== "object") return false;
  const s = b as Record<string, unknown>;
  if (typeof s.available !== "boolean") return false;
  if (!s.available) return true;
  if (s.lobby !== undefined && !(Array.isArray(s.lobby) && s.lobby.every(isPlayer))) return false;
  if (s.caps !== undefined && !(Array.isArray(s.caps) && s.caps.every(isInt))) return false;
  if (s.starts_in_ms != null && !isInt(s.starts_in_ms)) return false;
  if (s.now_ms !== undefined && !isInt(s.now_ms)) return false;
  const m = s.match as Record<string, unknown> | null | undefined;
  if (m != null) {
    if (typeof m !== "object" || typeof m.id !== "string" || !(TRIBUNAL_GAMES as readonly unknown[]).includes(m.game)) return false;
    if (!isInt(m.seed) || !isInt(m.referee) || !isInt(m.starts_at)) return false;
    if (!Array.isArray(m.players) || !m.players.every(isPlayer)) return false;
    if (!m.group || !isInt((m.group as { id: unknown }).id)) return false;
  }
  const v = s.verdict as { loser?: unknown } | null | undefined;
  if (v != null && !isInt(v.loser)) return false;
  return true;
}

/** `join`/`leave`/`verdict` reject on a non-OK reply or network failure; `accept` never rejects. */
export class TribunalClient {
  private readonly url: string;
  private readonly fetchFn: typeof fetch;
  private readonly onState: (s: TribunalState) => void;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly now: () => number;
  private readonly isHidden: () => boolean;
  private last: TribunalState = { available: false };
  private timer: unknown = null;
  private running = false;
  private gen = 0;
  private inside = false;
  private lobby = false;
  /** GLPI's clock minus the browser's, ms. */
  private offsetMs = 0;

  constructor(opts: TribunalOptions) {
    this.url = `${opts.rootDoc.replace(/\/+$/, "")}/plugins/realtime/ajax/tribunal.php`;
    this.fetchFn = opts.fetch ?? ((...a) => fetch(...a));
    this.onState = opts.onState;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.now = opts.now ?? (() => Date.now());
    this.isHidden = opts.isHidden ?? (() => typeof document !== "undefined" && document.hidden === true);
  }

  /** GLPI's clock (unix ms), from the last state's `now_ms` and the request's round trip. */
  serverNow(): number {
    return this.now() + this.offsetMs;
  }

  /**
   * Starts polling: every second while inside the room (or in a match), every 15 s
   * elsewhere (for the caps), not at all while the page is hidden outside the room.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.gen++;
    void this.tick(this.gen);
  }

  stop(): void {
    this.running = false;
    this.gen++;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  /** Entering the room polls at once (the slow timer could be 15 s away). */
  setInside(inside: boolean): void {
    const entering = inside && !this.inside;
    this.inside = inside;
    if (entering && this.running) {
      if (this.timer !== null) this.clearTimer(this.timer);
      this.timer = null;
      this.gen++;
      void this.tick(this.gen);
    }
  }

  /** In the lobby, the state request lets GLPI start a match (`lobby=1`); never otherwise. */
  setLobby(lobby: boolean): void {
    this.lobby = lobby;
  }

  private async tick(gen: number): Promise<void> {
    this.timer = null;
    if (this.inside || !this.isHidden()) await this.poll();
    if (this.running && gen === this.gen) {
      this.timer = this.setTimer(() => void this.tick(gen), this.inside ? POLL_IN_ROOM_MS : POLL_ELSEWHERE_MS);
    }
  }

  /** Fetches the state; on any failure keeps (and returns) the last known one. */
  async poll(): Promise<TribunalState> {
    const gen = this.gen;
    try {
      const sentAt = this.now();
      const r = await this.fetchFn(`${this.url}?action=state${this.lobby ? "&lobby=1" : ""}`, { credentials: "same-origin", headers: glpiHeaders() });
      if (!r.ok) return this.last;
      const body = (await r.json()) as TribunalState | null;
      if (gen !== this.gen || !validState(body)) return this.last;
      // GLPI answered somewhere in the round trip: assume its middle.
      if (body.available && body.now_ms !== undefined) this.offsetMs = body.now_ms - (sentAt + this.now()) / 2;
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
