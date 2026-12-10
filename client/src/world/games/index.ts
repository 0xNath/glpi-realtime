import { ChairsGame } from "./chairs.ts";
import { PhoneGame } from "./phone.ts";
import { PotatoGame } from "./potato.ts";
import { RouletteGame } from "./roulette.ts";
import type { Game, GameId, GameSetup } from "./types.ts";

export { currentReferee } from "./referee.ts";
export { GAME_DURATION_CAP_MS, type Game, type GameEvent, type GameHud, type GameHudKey, type GameId, type GameSetup, type Outgoing, type PlayerPos } from "./types.ts";

export function createGame(id: GameId, setup: GameSetup): Game {
  switch (id) {
    case "potato":
      return new PotatoGame(setup);
    case "chairs":
      return new ChairsGame(setup);
    case "phone":
      return new PhoneGame(setup);
    case "roulette":
      return new RouletteGame(setup);
  }
}
