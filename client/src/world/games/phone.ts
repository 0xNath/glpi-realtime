import { drawInt, mulberry32 } from "./rng.ts";
import { clampInt, GAME_DURATION_CAP_MS, validEvent, secondsUntil, type Game, type GameEvent, type GameHud, type GameSetup, type Outgoing, type PlayerPos } from "./types.ts";

export const ROUNDS = 3;
export const RING_DELAY_MIN_MS = 3_000;
export const RING_DELAY_MAX_MS = 8_000;
/** Reaction counted for a round not answered; also how long a ring lasts. */
export const MISSING_ANSWER_MS = 3_000;
/** Added once per round to a player who pressed E before the ring. */
export const EARLY_PENALTY_MS = 2_000;
/** Answers sent at the end of the last ring may arrive this much later. */
export const ANSWER_GRACE_MS = 1_000;

/**
 * The phone rings. Draws, in order: the three ring delays (3–8 s each, a ring lasts
 * `MISSING_ANSWER_MS` before the next delay starts), then one draw for ties. Pressing E
 * sends `answer [round, ms since ring]`, negative before the ring (penalty, once per
 * round, then the player may still answer). Reaction times are measured by each sender,
 * so every client sums the same numbers. The largest total loses.
 */
export class PhoneGame implements Game {
  readonly id = "phone" as const;
  readonly ringAtMs: number[] = [];
  readonly endMs: number;
  private readonly tieBreak: number;
  private readonly answers = new Map<number, (number | null)[]>();
  private readonly early = new Map<number, boolean[]>();
  private loser: number | null = null;

  private readonly setup: GameSetup;

  constructor(setup: GameSetup) {
    this.setup = setup;
    const r = mulberry32(setup.seed);
    let at = setup.startsAtMs;
    for (let i = 0; i < ROUNDS; i++) {
      at += drawInt(r, RING_DELAY_MIN_MS, RING_DELAY_MAX_MS);
      this.ringAtMs.push(at);
      at += MISSING_ANSWER_MS;
    }
    this.tieBreak = r();
    this.endMs = Math.min(at + ANSWER_GRACE_MS, setup.startsAtMs + GAME_DURATION_CAP_MS);
    for (const id of setup.players) {
      this.answers.set(id, Array<number | null>(ROUNDS).fill(null));
      this.early.set(id, Array<boolean>(ROUNDS).fill(false));
    }
  }

  /** Each player's total so far, unanswered rounds counted as missing. */
  totals(): Map<number, number> {
    const out = new Map<number, number>();
    for (const id of this.setup.players) {
      const answers = this.answers.get(id) ?? [];
      const early = this.early.get(id) ?? [];
      let sum = 0;
      for (let i = 0; i < ROUNDS; i++) sum += (answers[i] ?? MISSING_ANSWER_MS) + (early[i] ? EARLY_PENALTY_MS : 0);
      out.set(id, sum);
    }
    return out;
  }

  input(_kind: "action", nowMs: number, _self: PlayerPos): Outgoing | null {
    if (this.loser !== null || nowMs < this.setup.startsAtMs) return null;
    const round = this.ringAtMs.findIndex((ring) => nowMs < ring + MISSING_ANSWER_MS);
    if (round < 0) return null;
    const ms = clampInt(nowMs - (this.ringAtMs[round] as number));
    return this.record(this.setup.selfId, round, ms) ? { k: "answer", a: [round, ms] } : null;
  }

  receive(ev: GameEvent, nowMs: number): void {
    if (!validEvent(ev, this.setup, "answer", 2) || this.loser !== null || nowMs >= this.endMs) return;
    this.record(ev.from, ev.a[0] as number, ev.a[1] as number);
  }

  tick(nowMs: number, _positions: Map<number, PlayerPos>): Outgoing[] {
    if (this.loser === null && nowMs >= this.endMs) {
      const totals = this.totals();
      const worst = Math.max(...totals.values());
      const tied = this.setup.players.filter((id) => totals.get(id) === worst);
      this.loser = tied[Math.floor(this.tieBreak * tied.length)] ?? null;
    }
    return [];
  }

  outcome(): number | null {
    return this.loser;
  }

  hud(nowMs: number): GameHud {
    if (nowMs < this.setup.startsAtMs) return { title: "The phone rings", detail: "Get ready", secondsLeft: secondsUntil(nowMs, this.setup.startsAtMs) };
    const round = this.ringAtMs.findIndex((ring) => nowMs < ring + MISSING_ANSWER_MS);
    if (round < 0) return { title: "The phone rings", detail: "Counting the times…", secondsLeft: null };
    const ringing = nowMs >= (this.ringAtMs[round] as number);
    return {
      title: "The phone rings",
      detail: `Round ${round + 1}/${ROUNDS}: ${ringing ? "RING! Press E" : "wait for the ring…"}`,
      secondsLeft: null,
    };
  }

  /** Applies an answer (ms ≥ 0) or an early press (ms < 0); false when it changes nothing. */
  private record(id: number, round: number, ms: number): boolean {
    const answers = this.answers.get(id);
    const early = this.early.get(id);
    if (!answers || !early || round < 0 || round >= ROUNDS || answers[round] !== null) return false;
    if (ms < 0) {
      if (early[round]) return false;
      early[round] = true;
      return true;
    }
    answers[round] = Math.min(ms, MISSING_ANSWER_MS);
    return true;
  }
}
