// Terrain tile pyramid produced by scripts/build_tiles.py. See that file for the encoding.

export interface Manifest {
  version: number;
  crs: string;
  x0: number;
  ytop: number;
  cell0: number;
  tile: number;
  levels: number;
  quant: number;
  offset: number;
  /** level -> tile row -> tile columns that exist (missing tiles are sea). */
  tiles: Record<string, Record<string, number[]>>;
  attribution: string[];
}

export type TileKey = string; // `${level}/${col}_${row}`

export const tileKey = (level: number, col: number, row: number): TileKey => `${level}/${col}_${row}`;

export function cellSize(m: Manifest, level: number): number {
  return m.cell0 * 2 ** level;
}

export function tileSpan(m: Manifest, level: number): number {
  return cellSize(m, level) * m.tile;
}

/** Set of existing tile keys, for O(1) lookup. */
export function existingTiles(m: Manifest): Set<TileKey> {
  const s = new Set<TileKey>();
  for (const [lv, rows] of Object.entries(m.tiles)) {
    for (const [row, cols] of Object.entries(rows)) {
      for (const c of cols) s.add(`${lv}/${c}_${row}`);
    }
  }
  return s;
}

/** Tiles of `level` that intersect the disk (cx, cy, radius) and exist. */
export function tilesInDisk(
  m: Manifest,
  have: Set<TileKey>,
  level: number,
  cx: number,
  cy: number,
  radius: number,
): { key: TileKey; col: number; row: number }[] {
  const span = tileSpan(m, level);
  const c0 = Math.floor((cx - radius - m.x0) / span);
  const c1 = Math.floor((cx + radius - m.x0) / span);
  const r0 = Math.floor((m.ytop - (cy + radius)) / span);
  const r1 = Math.floor((m.ytop - (cy - radius)) / span);
  const out = [];
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const key = tileKey(level, c, r);
      if (!have.has(key)) continue;
      // nearest point of the tile rectangle to the centre
      const tx0 = m.x0 + c * span;
      const ty1 = m.ytop - r * span;
      const nx = Math.max(tx0, Math.min(cx, tx0 + span));
      const ny = Math.max(ty1 - span, Math.min(cy, ty1));
      if (Math.hypot(nx - cx, ny - cy) <= radius) out.push({ key, col: c, row: r });
    }
  }
  return out;
}

const isGzip = (b: Uint8Array) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Decode one tile payload into heights (metres, sea = 0), row-major, north row first.
 * Accepts the gzip'd file or an already-inflated payload (some dev servers send
 * Content-Encoding: gzip for .gz files, and fetch then inflates transparently).
 */
export async function decodeTile(m: Manifest, data: Uint8Array): Promise<Float32Array> {
  const raw = isGzip(data) ? await gunzip(data) : data;
  return decodePayload(m, raw);
}

export function decodePayload(m: Manifest, raw: Uint8Array): Float32Array {
  const T = m.tile;
  const N = T * T;
  if (raw.length !== 2 * N) throw new Error(`tile payload ${raw.length} bytes, expected ${2 * N}`);
  const code = new Int32Array(N);
  const out = new Float32Array(N);
  const q = m.quant;
  const off = m.offset;
  for (let r = 0; r < T; r++) {
    const base = r * T;
    for (let c = 0; c < T; c++) {
      const i = base + c;
      const res = (raw[i] << 8) | raw[N + i];
      let p: number;
      if (r && c) p = code[i - 1] + code[i - T] - code[i - T - 1];
      else if (c) p = code[i - 1];
      else if (r) p = code[i - T];
      else p = 0;
      const v = (res + p) & 0xffff;
      code[i] = v;
      out[i] = v === 0 ? 0 : v * q - off;
    }
  }
  return out;
}

const numKey = (level: number, col: number, row: number) => (level * 4096 + row) * 4096 + col;

/** Loaded tiles of all levels plus bilinear sampling. Missing tiles read as sea (0 m). */
export class TerrainStore {
  readonly m: Manifest;
  private tiles = new Map<number, Float32Array>();
  private cell: number[];
  // one-entry cache: consecutive samples along a ray almost always hit the same tile
  private lastId = -1;
  private lastTile: Float32Array | undefined;

  constructor(m: Manifest) {
    this.m = m;
    this.cell = Array.from({ length: m.levels }, (_, k) => cellSize(m, k));
  }

  has(level: number, col: number, row: number): boolean {
    return this.tiles.has(numKey(level, col, row));
  }

  put(level: number, col: number, row: number, heights: Float32Array): void {
    this.tiles.set(numKey(level, col, row), heights);
    this.lastId = -1;
  }

  get size(): number {
    return this.tiles.size;
  }

  private tile(level: number, col: number, row: number): Float32Array | undefined {
    if (col < 0 || row < 0) return undefined;
    const id = numKey(level, col, row);
    if (id !== this.lastId) {
      this.lastId = id;
      this.lastTile = this.tiles.get(id);
    }
    return this.lastTile;
  }

  /** Height of one cell at integer cell coordinates (column i from x0, row j from ytop). */
  private cellAt(level: number, i: number, j: number): number {
    const T = this.m.tile;
    const tc = Math.floor(i / T);
    const tr = Math.floor(j / T);
    const t = this.tile(level, tc, tr);
    if (!t) return 0;
    return t[(j - tr * T) * T + (i - tc * T)];
  }

  /**
   * Bilinear height on the finest loaded level >= `level` (tiles further from the observer than
   * a cast needed are only loaded at coarse levels). Reads 0 when no level has the point.
   */
  sampleBest(level: number, x: number, y: number): number {
    const T = this.m.tile;
    for (let l = level; l < this.m.levels; l++) {
      const cs = this.cell[l];
      const tc = Math.floor(((x - this.m.x0) / cs - 0.5) / T);
      const tr = Math.floor(((this.m.ytop - y) / cs - 0.5) / T);
      if (this.tile(l, tc, tr)) return this.sample(l, x, y);
    }
    return 0;
  }

  /** Bilinear height at TM2 (x, y) on `level`. Cell values sit at cell centres. */
  sample(level: number, x: number, y: number): number {
    const cs = this.cell[level];
    const fx = (x - this.m.x0) / cs - 0.5;
    const fy = (this.m.ytop - y) / cs - 0.5;
    const i = Math.floor(fx);
    const j = Math.floor(fy);
    const ax = fx - i;
    const ay = fy - j;
    const T = this.m.tile;
    const tc = Math.floor(i / T);
    const tr = Math.floor(j / T);
    const li = i - tc * T;
    const lj = j - tr * T;
    let h00: number, h10: number, h01: number, h11: number;
    if (li < T - 1 && lj < T - 1) {
      // fast path: all four cells in the same tile
      const t = this.tile(level, tc, tr);
      if (!t) return 0;
      const k = lj * T + li;
      h00 = t[k];
      h10 = t[k + 1];
      h01 = t[k + T];
      h11 = t[k + T + 1];
    } else {
      h00 = this.cellAt(level, i, j);
      h10 = this.cellAt(level, i + 1, j);
      h01 = this.cellAt(level, i, j + 1);
      h11 = this.cellAt(level, i + 1, j + 1);
    }
    return (h00 * (1 - ax) + h10 * ax) * (1 - ay) + (h01 * (1 - ax) + h11 * ax) * ay;
  }
}
