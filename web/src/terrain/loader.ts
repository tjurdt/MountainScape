import type { CastParams } from "../view/raycast";
import { levelReach } from "../view/raycast";
import { CoverStore, decodeCover } from "./landcover";
import { decodeTile, Manifest, TerrainStore, TileKey, tilesInDisk } from "./tiles";

export type TileFetcher = (level: number, col: number, row: number) => Promise<Uint8Array>;

export interface TileRef {
  key: TileKey;
  level: number;
  col: number;
  row: number;
}

/** Tiles needed for a cast, coarse levels first. Levels below p.minLevel are not requested. */
export function tilesNeeded(m: Manifest, have: Set<TileKey>, p: CastParams): TileRef[] {
  const out: TileRef[] = [];
  for (let level = m.levels - 1; level >= p.minLevel; level--) {
    const reach = levelReach(level, p) + m.cell0 * 2 ** level * 2;
    for (const t of tilesInDisk(m, have, level, p.x, p.y, reach)) out.push({ ...t, level });
  }
  // The observer's ground height is always sampled at level 0 (see cast()).
  if (p.minLevel > 0) {
    for (const t of tilesInDisk(m, have, 0, p.x, p.y, m.cell0 * 2)) out.push({ ...t, level: 0 });
  }
  return out;
}

/** Fetch + decode the land-cover tiles matching terrain tiles `refs` (same grid), where they exist. */
export async function ensureCover(store: CoverStore, refs: TileRef[], fetchTile: TileFetcher, concurrency = 6): Promise<void> {
  const todo = refs.filter((t) => store.exists(t.level, t.col, t.row) && !store.has(t.level, t.col, t.row));
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const t = todo[next++];
      try {
        store.put(t.level, t.col, t.row, await decodeCover(store.m, await fetchTile(t.level, t.col, t.row)));
      } catch (e) {
        // cover is decoration: without it the renderer estimates from terrain
        console.warn(String(e));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
}

/** Fetch + decode the missing tiles into the store with bounded concurrency. */
export async function ensureTiles(
  store: TerrainStore,
  refs: TileRef[],
  fetchTile: TileFetcher,
  onProgress?: (done: number, total: number) => void,
  concurrency = 8,
): Promise<void> {
  const todo = refs.filter((t) => !store.has(t.level, t.col, t.row));
  let next = 0;
  let done = 0;
  onProgress?.(0, todo.length);
  const worker = async () => {
    while (next < todo.length) {
      const t = todo[next++];
      const bytes = await fetchTile(t.level, t.col, t.row);
      store.put(t.level, t.col, t.row, await decodeTile(store.m, bytes));
      onProgress?.(++done, todo.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
}
