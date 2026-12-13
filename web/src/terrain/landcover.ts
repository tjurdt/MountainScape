// Land-cover tiles (ESA WorldCover 2021) on the terrain tile grid, produced by
// scripts/build_landcover.py: one uint8 class code per cell, gzip'd.

import type { CastResult } from "../view/raycast";
import { levelFor, rayAz, stepAt } from "../view/raycast";
import { warpNoise } from "../view/shade";
import { existingTiles, TileKey } from "./tiles";

/** Class codes in the tiles (0: no data — the renderer estimates cover from terrain there). */
export const WC = {
  none: 0,
  tree: 1,
  shrub: 2,
  grass: 3,
  crop: 4,
  built: 5,
  bare: 6,
  snow: 7,
  water: 8,
  wetland: 9,
  mangrove: 10,
  moss: 11,
} as const;

export interface CoverManifest {
  version: number;
  x0: number;
  ytop: number;
  cell0: number;
  tile: number;
  levels: number;
  classes: string[];
  /** level -> tile row -> tile columns that exist */
  tiles: Record<string, Record<string, number[]>>;
  attribution: string[];
}

const isGzip = (b: Uint8Array) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

export async function decodeCover(m: CoverManifest, data: Uint8Array): Promise<Uint8Array> {
  let raw = data;
  if (isGzip(data)) {
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"));
    raw = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  if (raw.length !== m.tile * m.tile) throw new Error(`cover tile ${raw.length} bytes, expected ${m.tile * m.tile}`);
  return raw;
}

const numKey = (level: number, col: number, row: number) => (level * 4096 + row) * 4096 + col;

export class CoverStore {
  readonly m: CoverManifest;
  readonly have: Set<TileKey>;
  private tiles = new Map<number, Uint8Array>();
  private cell: number[];

  constructor(m: CoverManifest) {
    this.m = m;
    this.have = existingTiles(m as never);
    this.cell = Array.from({ length: m.levels }, (_, k) => m.cell0 * 2 ** k);
  }

  exists(level: number, col: number, row: number): boolean {
    return this.have.has(`${level}/${col}_${row}`);
  }

  has(level: number, col: number, row: number): boolean {
    return this.tiles.has(numKey(level, col, row));
  }

  put(level: number, col: number, row: number, codes: Uint8Array): void {
    this.tiles.set(numKey(level, col, row), codes);
  }

  /** The loaded tile, if any. */
  tile(level: number, col: number, row: number): Uint8Array | undefined {
    return this.tiles.get(numKey(level, col, row));
  }

  /** Class of the cell containing TM (x, y) on the finest loaded level >= `level`; 0 if none. */
  at(level: number, x: number, y: number): number {
    const T = this.m.tile;
    for (let l = level; l < this.m.levels; l++) {
      const cs = this.cell[l];
      const i = Math.floor((x - this.m.x0) / cs);
      const j = Math.floor((this.m.ytop - y) / cs);
      if (i < 0 || j < 0) return 0;
      const tc = Math.floor(i / T);
      const tr = Math.floor(j / T);
      const t = this.tiles.get(numKey(l, tc, tr));
      if (t) return t[(j - tr * T) * T + (i - tc * T)];
      // a tile that does not exist has no cover (sea); only a missing *load* falls through
      if (!this.exists(l, tc, tr)) return 0;
    }
    return 0;
  }
}

/**
 * Land cover of every visible sample of a cast, at the level the sample was taken on, packed as
 * 3 bytes per sample: [main class, second class, share of the second class 0–255].
 *
 * The lookup position is warped by up to about one cell, so that class boundaries read as
 * organic edges instead of the grid's square cells, and the two classes come from bilinear
 * weights of the 4 surrounding cells, so colours cross a boundary over one cell instead of
 * stepping from sample to sample.
 */
export function coverOf(r: CastResult, store: CoverStore): Uint8Array {
  const p = r.params;
  const m = store.m;
  const out = new Uint8Array(r.dist.length * 3);
  const cls = [0, 0, 0, 0];
  const wt = [0, 0, 0, 0];
  for (let j = 0; j < r.rays; j++) {
    const g = rayAz(p, j) - p.convergence;
    const sx = Math.sin(g);
    const sy = Math.cos(g);
    for (let i = r.offsets[j]; i < r.offsets[j + 1]; i++) {
      const d = r.dist[i];
      const level = levelFor(stepAt(d, p), p);
      const cs = m.cell0 * 2 ** level;
      const x = p.x + d * sx;
      const y = p.y + d * sy;
      const u = x / (cs * 1.7);
      const v = y / (cs * 1.7);
      const X = x + warpNoise(u, v) * 0.9 * cs;
      const Y = y + warpNoise(u + 0.37, v + 0.61) * 0.9 * cs;
      // the 4 cell centres around (X, Y) and their bilinear weights
      const fx = (X - m.x0) / cs - 0.5;
      const fy = (m.ytop - Y) / cs - 0.5;
      const ci = Math.floor(fx);
      const cj = Math.floor(fy);
      const ax = fx - ci;
      const ay = fy - cj;
      // fast path: all 4 cells in one loaded tile
      const T = m.tile;
      const tc = Math.floor(ci / T);
      const tr = Math.floor(cj / T);
      const li = ci - tc * T;
      const lj = cj - tr * T;
      const tl = ci >= 0 && cj >= 0 && li < T - 1 && lj < T - 1 ? store.tile(level, tc, tr) : undefined;
      let n = 0;
      for (let k = 0; k < 4; k++) {
        const di = k & 1;
        const dj = k >> 1;
        const w = (di ? ax : 1 - ax) * (dj ? ay : 1 - ay);
        const c = tl ? tl[(lj + dj) * T + li + di] : store.at(level, m.x0 + (ci + di + 0.5) * cs, m.ytop - (cj + dj + 0.5) * cs);
        let q = 0;
        while (q < n && cls[q] !== c) q++;
        if (q === n) {
          cls[n] = c;
          wt[n++] = 0;
        }
        wt[q] += w;
      }
      let a = 0;
      for (let q = 1; q < n; q++) if (wt[q] > wt[a]) a = q;
      let b = -1;
      for (let q = 0; q < n; q++) if (q !== a && (b < 0 || wt[q] > wt[b])) b = q;
      const o = i * 3;
      out[o] = cls[a];
      if (b >= 0 && wt[b] > 0.004) {
        out[o + 1] = cls[b];
        // renormalise over the two: the share runs 0 (pure main) .. 0.5 (on the boundary)
        out[o + 2] = Math.round((wt[b] / (wt[a] + wt[b])) * 255);
      } else out[o + 1] = cls[a];
    }
  }
  return out;
}
