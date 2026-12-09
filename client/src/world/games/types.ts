import type { WorldGameKind } from "../../protocol.ts";

export type GameId = "potato" | "chairs" | "phone" | "roulette";

export interface PlayerPos {
  x: number;
  z: number;
}

export interface GameSetup {
  matchId: string;
  /** GLPI user ids, sorted ascending. */
  players: number[];
  selfId: number;
  /** uint32 drawn by GLPI. */
  seed: number;
  /** Unix ms. */
  startsAtMs: number;
  /** Chair positions (metres) for `chairs`, one fewer than players; the layout's `chairPositions`. */
  chairs?: PlayerPos[];
}

export interface GameEvent {
  from: number;
  k: WorldGameKind;
  a: number[];
}

export interface Outgoing {
  k: WorldGameKind;
  /** At most 4 integers in [-1 000 000, 1 000 000]. */
  a: number[];
}

/** What the HUD says, as a key for the hub's labels (`WorldLabels.tribunal.hud`). */
export type GameHudKey =
  | "ready"
  | "potatoSelf"
  | "potatoOther"
  | "chairsMusic"
  | "chairsSit"
  | "chairsSeated"
  | "phoneWait"
  | "phoneRing"
  | "phoneCounting"
  | "rouletteSelf"
  | "rouletteOther";

export interface GameHud {
  key: GameHudKey;
  /** The user id the line names (holder, shooter). */
  who?: number;
  /** 0-based round, with the round count (phone). */
  round?: number;
  rounds?: number;
  secondsLeft: number | null;
}

/**
 * One match of a mini-game, as seen by one client. Every client runs the same game from
 * the seed; local inputs are applied here (the server never echoes them back) and peers'
 * frames through `receive`. `outcome()` is this client's view: on the referee's client
 * (`currentReferee`) it is the verdict, elsewhere a provisional display.
 */
export interface Game {
  readonly id: GameId;
  /** Local input (E key, arrival on a chair). Returns a frame to broadcast, if any. */
  input(kind: "action", nowMs: number, self: PlayerPos): Outgoing | null;
  receive(ev: GameEvent, nowMs: number): void;
  /** Advances timers; `positions` keyed by user id. Returns frames to broadcast. */
  tick(nowMs: number, positions: Map<number, PlayerPos>): Outgoing[];
  /** Loser decided by this client's view of the game, or null while playing. */
  outcome(): number | null;
  hud(nowMs: number): GameHud;
}

/** Past this, the current holder / slowest / next in turn loses, so a match always ends. */
export const GAME_DURATION_CAP_MS = 90_000;

/** Bound of the integers a frame may carry. */
export const FRAME_INT_LIMIT = 1_000_000;

export function clampInt(n: number): number {
  return Math.max(-FRAME_INT_LIMIT, Math.min(FRAME_INT_LIMIT, Math.round(n)));
}

/** A peer's frame worth looking at: from another player, `kind`, `size` integers. */
export function validEvent(ev: GameEvent, setup: GameSetup, kind: WorldGameKind, size: number): boolean {
  return (
    ev.k === kind &&
    ev.from !== setup.selfId &&
    setup.players.includes(ev.from) &&
    ev.a.length >= size &&
    ev.a.slice(0, size).every((n) => Number.isInteger(n))
  );
}

export function secondsUntil(nowMs: number, atMs: number): number {
  return Math.max(0, Math.ceil((atMs - nowMs) / 1000));
}

export function distance(a: PlayerPos, b: PlayerPos): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}
