/**
 * The referee is the lowest player id still present (seen in `world_peer` recently). When
 * the first referee leaves, the next lowest takes over; GLPI accepts its verdict when the
 * earlier ones are listed `absent`. Null when no player is present.
 */
export function currentReferee(players: number[], present: number[]): number | null {
  const here = new Set(present);
  let best: number | null = null;
  for (const id of players) if (here.has(id) && (best === null || id < best)) best = id;
  return best;
}
