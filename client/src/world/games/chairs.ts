import { drawInt, mulberry32 } from "./rng.ts";
import { distance, GAME_DURATION_CAP_MS, validEvent, secondsUntil, type Game, type GameEvent, type GameHud, type GameSetup, type Outgoing, type PlayerPos } from "./types.ts";

/** A player sits on a free chair within this distance (metres). */
export const SEAT_RADIUS_M = 0.8;
/** Once the music stops, players have this long to sit. */
export const SEAT_WINDOW_MS = 6_000;
export const MUSIC_MIN_MS = 8_000;
export const MUSIC_MAX_MS = 15_000;

/**
 * Musical chairs, one round, `n - 1` chairs (`setup.chairs`). Draws, in order: the music
 * length (8–15 s), then one draw kept to pick the loser among several players left
 * standing. After the music, reaching a free chair (or pressing E on it) sends
 * `seat [chairIndex]`; the first `seat` per chair this client applies wins it, the
 * referee's order being the verdict. `SEAT_WINDOW_MS` later, the one standing loses.
 */
export class ChairsGame implements Game {
  readonly id = "chairs" as const;
  readonly musicStopMs: number;
  readonly endMs: number;
  private readonly chairs: PlayerPos[];
  private readonly tieBreak: number;
  /** Chair index → user id. */
  private readonly seats = new Map<number, number>();
  private loser: number | null = null;

  private readonly setup: GameSetup;

  constructor(setup: GameSetup) {
    this.setup = setup;
    const r = mulberry32(setup.seed);
    this.musicStopMs = setup.startsAtMs + drawInt(r, MUSIC_MIN_MS, MUSIC_MAX_MS);
    this.tieBreak = r();
    this.endMs = Math.min(this.musicStopMs + SEAT_WINDOW_MS, setup.startsAtMs + GAME_DURATION_CAP_MS);
    this.chairs = (setup.chairs ?? []).slice(0, Math.max(0, setup.players.length - 1));
  }

  seatOf(id: number): number | null {
    for (const [chair, who] of this.seats) if (who === id) return chair;
    return null;
  }

  input(_kind: "action", nowMs: number, self: PlayerPos): Outgoing | null {
    return this.trySeat(nowMs, self);
  }

  receive(ev: GameEvent, nowMs: number): void {
    // Accepted from the start (a peer's clock may run a little ahead) until the window ends.
    if (!validEvent(ev, this.setup, "seat", 1) || this.loser !== null || nowMs >= this.endMs) return;
    this.sit(ev.from, ev.a[0] as number);
  }

  tick(nowMs: number, positions: Map<number, PlayerPos>): Outgoing[] {
    const out: Outgoing[] = [];
    const self = positions.get(this.setup.selfId);
    if (self) {
      const seat = this.trySeat(nowMs, self);
      if (seat) out.push(seat);
    }
    if (this.loser === null && nowMs >= this.endMs) {
      const standing = this.setup.players.filter((id) => this.seatOf(id) === null);
      // With every chair taken exactly one stands; otherwise the seed's draw picks.
      const pool = standing.length > 0 ? standing : this.setup.players;
      this.loser = pool[Math.floor(this.tieBreak * pool.length)] ?? null;
    }
    return out;
  }

  outcome(): number | null {
    return this.loser;
  }

  hud(nowMs: number): GameHud {
    const music = nowMs < this.musicStopMs;
    const seated = this.seatOf(this.setup.selfId) !== null;
    return {
      title: "Musical chairs",
      detail: music ? "The music plays… walk around the chairs" : seated ? "Seated!" : "The music stopped: sit down!",
      // The music length is hidden; the seating window is shown.
      secondsLeft: nowMs < this.setup.startsAtMs ? secondsUntil(nowMs, this.setup.startsAtMs) : music ? null : secondsUntil(nowMs, this.endMs),
    };
  }

  private trySeat(nowMs: number, self: PlayerPos): Outgoing | null {
    if (this.loser !== null || nowMs < this.musicStopMs || nowMs >= this.endMs || this.seatOf(this.setup.selfId) !== null) return null;
    let best: number | null = null;
    let bestD = SEAT_RADIUS_M;
    for (const [i, c] of this.chairs.entries()) {
      const d = distance(self, c);
      if (!this.seats.has(i) && d <= bestD) {
        best = i;
        bestD = d;
      }
    }
    if (best === null) return null;
    this.sit(this.setup.selfId, best);
    return { k: "seat", a: [best] };
  }

  private sit(who: number, chair: number): void {
    const count = Math.max(0, this.setup.players.length - 1);
    if (chair < 0 || chair >= count || this.seats.has(chair) || this.seatOf(who) !== null) return;
    this.seats.set(chair, who);
  }
}
