/**
 * mulberry32: a small 32-bit seeded generator. Every client of a match builds it from the
 * seed GLPI drew and consumes it in the order each game documents, so all agree.
 * Never change the algorithm: clients of two versions would play different games.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Integer in [lo, hi] from one draw. */
export function drawInt(r: () => number, lo: number, hi: number): number {
  return lo + Math.floor(r() * (hi - lo + 1));
}

/** One element of a non-empty list from one draw. */
export function drawOf<T>(r: () => number, list: readonly T[]): T {
  return list[Math.min(list.length - 1, Math.floor(r() * list.length))] as T;
}
