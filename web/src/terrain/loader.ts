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

/**
 * Download queue shared by every tile request: bounded concurrency (GitHub Pages speaks HTTP/2,
 * so a couple of dozen parallel requests cost little), one download per tile however many casts
 * ask for it, and the highest priority first — a newer observer position before an older one,
 * the quick preview's tiles before the detailed pass's.
 */
export class TileQueue {
  private waiting = new Map<string, { prio: number; job: () => Promise<void>; done: (e?: unknown) => void }>();
  private promises = new Map<string, Promise<void>>();
  private active = 0;

  constructor(private limit = 24) {}

  load(key: string, prio: number, job: () => Promise<void>): Promise<void> {
    const w = this.waiting.get(key);
    if (w) w.prio = Math.max(w.prio, prio);
    const p = this.promises.get(key);
    if (p) return p;
    const np = new Promise<void>((res, rej) => {
      this.waiting.set(key, { prio, job, done: (e) => (e === undefined ? res() : rej(e)) });
    });
    this.promises.set(key, np);
    this.pump();
    return np;
  }

  private pump(): void {
    while (this.active < this.limit && this.waiting.size) {
      let bestKey = "";
      let best = -Infinity;
      for (const [k, w] of this.waiting) {
        if (w.prio > best) {
          best = w.prio;
          bestKey = k;
        }
      }
      const w = this.waiting.get(bestKey)!;
      this.waiting.delete(bestKey);
      this.active++;
      w.job()
        .then(
          () => w.done(),
          (e) => w.done(e ?? new Error("tile load failed")),
        )
        .finally(() => {
          this.active--;
          this.promises.delete(bestKey);
          this.pump();
        });
    }
  }
}

/** Fetch + decode the land-cover tiles matching terrain tiles `refs` (same grid), where they exist. */
export async function ensureCover(store: CoverStore, refs: TileRef[], fetchTile: TileFetcher, queue: TileQueue, prio: number): Promise<void> {
  const todo = refs.filter((t) => store.exists(t.level, t.col, t.row) && !store.has(t.level, t.col, t.row));
  await Promise.all(
    todo.map((t) =>
      queue.load(`c${t.key}`, prio, async () => {
        if (store.has(t.level, t.col, t.row)) return;
        try {
          store.put(t.level, t.col, t.row, await decodeCover(store.m, await fetchTile(t.level, t.col, t.row)));
        } catch (e) {
          // cover is decoration: without it the renderer estimates from terrain
          console.warn(String(e));
        }
      }),
    ),
  );
}

/** Fetch + decode the missing terrain tiles into the store through the shared queue. */
export async function ensureTiles(
  store: TerrainStore,
  refs: TileRef[],
  fetchTile: TileFetcher,
  onProgress?: (done: number, total: number) => void,
  queue: TileQueue = new TileQueue(),
  prio = 0,
): Promise<void> {
  const todo = refs.filter((t) => !store.has(t.level, t.col, t.row));
  let done = 0;
  onProgress?.(0, todo.length);
  await Promise.all(
    todo.map((t) =>
      queue
        .load(`t${t.key}`, prio, async () => {
          if (store.has(t.level, t.col, t.row)) return;
          const bytes = await fetchTile(t.level, t.col, t.row);
          store.put(t.level, t.col, t.row, await decodeTile(store.m, bytes));
        })
        .then(() => onProgress?.(++done, todo.length)),
    ),
  );
}
