import { mulberry32 } from "./rng.ts";
import { GAME_DURATION_CAP_MS, validEvent, secondsUntil, type Game, type GameEvent, type GameHud, type GameSetup, type Outgoing, type PlayerPos } from "./types.ts";

export const CHAMBERS = 6;
/** Each turn lasts this long; an idle player pulls automatically at its end. */
export const PULL_INTERVAL_MS = 2_000;

/**
 * SLA roulette: no skill. Draws, in order: the first shooter (`offset = floor(r() * n)`),
 * the bullet's chamber for the first round (`floor(r() * 6)`), then one more per re-spin.
 * Players pull in id order from `players[offset]`, wrapping and continuing across rounds
 * (the drawn start keeps every player at risk when n > 6); a round is one pull each. The pull on the bullet's chamber loses; if all
 * survive the round, the cylinder re-spins. The player in turn may press E to pull at
 * once (`spin [pullIndex]`); timing never changes who loses, only when.
 */
export class RouletteGame implements Game {
  readonly id = "roulette" as const;
  /** Pulls made so far (also the index of the next one). */
  pulls = 0;
  /** Spins of the cylinder so far. */
  rounds = 0;
  private readonly r: () => number;
  private readonly offset: number;
  private bullet = 0;
  private pullInRound = 0;
  private deadlineMs: number;
  private readonly capMs: number;
  private loser: number | null = null;

  private readonly setup: GameSetup;

  constructor(setup: GameSetup) {
    this.setup = setup;
    this.r = mulberry32(setup.seed);
    this.offset = Math.floor(this.r() * setup.players.length);
    this.spin();
    this.deadlineMs = setup.startsAtMs + PULL_INTERVAL_MS;
    this.capMs = setup.startsAtMs + GAME_DURATION_CAP_MS;
  }

  /** Whose turn it is. */
  shooter(): number {
    return this.setup.players[(this.offset + this.pulls) % this.setup.players.length] as number;
  }

  input(_kind: "action", nowMs: number, _self: PlayerPos): Outgoing | null {
    if (this.loser !== null || nowMs < this.setup.startsAtMs || nowMs >= this.capMs || this.shooter() !== this.setup.selfId) return null;
    const index = this.pulls;
    this.pull(nowMs);
    return { k: "spin", a: [index] };
  }

  receive(ev: GameEvent, nowMs: number): void {
    if (!validEvent(ev, this.setup, "spin", 1) || this.loser !== null || nowMs >= this.capMs) return;
    if (ev.a[0] !== this.pulls || ev.from !== this.shooter()) return;
    this.pull(nowMs);
  }

  tick(nowMs: number, _positions: Map<number, PlayerPos>): Outgoing[] {
    while (this.loser === null && this.deadlineMs <= nowMs && this.deadlineMs < this.capMs) this.pull(this.deadlineMs);
    if (this.loser === null && nowMs >= this.capMs) this.loser = this.shooter();
    return [];
  }

  outcome(): number | null {
    return this.loser;
  }

  hud(nowMs: number): GameHud {
    if (nowMs < this.setup.startsAtMs) return { title: "SLA roulette", detail: "Get ready", secondsLeft: secondsUntil(nowMs, this.setup.startsAtMs) };
    const mine = this.shooter() === this.setup.selfId;
    return {
      title: "SLA roulette",
      detail: mine ? "Your turn: press E to pull" : `Turn: ${this.shooter()}`,
      secondsLeft: this.loser === null ? secondsUntil(nowMs, this.deadlineMs) : null,
    };
  }

  private spin(): void {
    this.bullet = Math.floor(this.r() * CHAMBERS);
    this.rounds++;
    this.pullInRound = 0;
  }

  private pull(atMs: number): void {
    const shooter = this.shooter();
    const chamber = this.pullInRound;
    this.pulls++;
    this.pullInRound++;
    this.deadlineMs = atMs + PULL_INTERVAL_MS;
    if (chamber === this.bullet) this.loser = shooter;
    else if (this.pullInRound >= this.setup.players.length) this.spin();
  }
}
