import { drawInt, drawOf, mulberry32 } from "./rng.ts";
import { distance, GAME_DURATION_CAP_MS, validEvent, secondsUntil, type Game, type GameEvent, type GameHud, type GameSetup, type Outgoing, type PlayerPos } from "./types.ts";

/** The holder passes the potato to a player within this distance (metres). */
export const TAG_RADIUS_M = 1.5;
/** After a pass, the previous holder cannot be tagged back for this long. */
export const IMMUNITY_MS = 1_000;
export const FUSE_MIN_MS = 20_000;
export const FUSE_MAX_MS = 40_000;

/**
 * Hot potato. Draws, in order: the first holder (`players[floor(r() * n)]`), then the fuse
 * (20–40 s). The holder presses E near a player → `tag [targetIndex]`, the target's index
 * in `players` (GLPI ids are unbounded, frame integers are not). Only the holder in
 * this client's view may tag, and not the previous holder within `IMMUNITY_MS` (no
 * tag-back): conflicting tags are settled by each client's own order of arrival, the
 * referee's being the verdict. The holder when the fuse ends loses.
 */
export class PotatoGame implements Game {
  readonly id = "potato" as const;
  readonly fuseEndMs: number;
  holder: number;
  private previous: number | null = null;
  private passedAtMs = Number.NEGATIVE_INFINITY;
  private loser: number | null = null;
  private readonly positions = new Map<number, PlayerPos>();

  private readonly setup: GameSetup;

  constructor(setup: GameSetup) {
    this.setup = setup;
    const r = mulberry32(setup.seed);
    this.holder = drawOf(r, setup.players);
    this.fuseEndMs = setup.startsAtMs + drawInt(r, FUSE_MIN_MS, FUSE_MAX_MS);
  }

  input(_kind: "action", nowMs: number, self: PlayerPos): Outgoing | null {
    if (!this.playing(nowMs) || this.holder !== this.setup.selfId) return null;
    let best: number | null = null;
    let bestD = TAG_RADIUS_M;
    for (const id of this.setup.players) {
      const p = this.positions.get(id);
      if (id === this.setup.selfId || !p || this.immune(id, nowMs)) continue;
      const d = distance(self, p);
      if (d <= bestD) {
        best = id;
        bestD = d;
      }
    }
    if (best === null) return null;
    this.pass(best, nowMs);
    return { k: "tag", a: [this.setup.players.indexOf(best)] };
  }

  receive(ev: GameEvent, nowMs: number): void {
    if (!validEvent(ev, this.setup, "tag", 1) || !this.playing(nowMs)) return;
    const target = this.setup.players[ev.a[0] as number];
    if (target === undefined || ev.from !== this.holder || target === ev.from || this.immune(target, nowMs)) return;
    this.pass(target, nowMs);
  }

  tick(nowMs: number, positions: Map<number, PlayerPos>): Outgoing[] {
    for (const [id, p] of positions) this.positions.set(id, p);
    if (this.loser === null && (nowMs >= this.fuseEndMs || nowMs >= this.setup.startsAtMs + GAME_DURATION_CAP_MS)) {
      this.loser = this.holder;
    }
    return [];
  }

  outcome(): number | null {
    return this.loser;
  }

  hud(nowMs: number): GameHud {
    const self = this.holder === this.setup.selfId;
    return {
      title: "Hot potato",
      detail: self ? "You hold the overdue ticket: touch a colleague and press E" : `Holder: ${this.holder}`,
      // The fuse is hidden: no countdown.
      secondsLeft: nowMs < this.setup.startsAtMs ? secondsUntil(nowMs, this.setup.startsAtMs) : null,
    };
  }

  private playing(nowMs: number): boolean {
    return this.loser === null && nowMs >= this.setup.startsAtMs && nowMs < this.fuseEndMs;
  }

  private immune(id: number, nowMs: number): boolean {
    return id === this.previous && nowMs < this.passedAtMs + IMMUNITY_MS;
  }

  private pass(target: number, nowMs: number): void {
    this.previous = this.holder;
    this.holder = target;
    this.passedAtMs = nowMs;
  }
}
