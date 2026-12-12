// Cast shadows: for every visible sample, march from the ground point towards the sun and check
// whether terrain rises above the sun ray. The result is a soft 0–255 "lit" factor; the soft edge
// stands in for the sun's 0.5° disc and the DEM's limited resolution.

import { CastResult, curvatureCoef, H_MAX, levelFor, rayAz, stepAt } from "./raycast";

export interface BestSampler {
  /** height on the finest loaded level >= level */
  sampleBest(level: number, x: number, y: number): number;
}

/** Angular width (tan) of the shadow edge. */
const PENUMBRA = 0.012;
/** Ignore the first part of the march: bilinear terrain shadows itself at grazing sun. */
const BIAS = 0.004;
const MAX_MARCH = 120000;
/** Bound grid cell (m) and the margin added for peaks between its sample points. */
const BCELL = 2000;
const BMARGIN = 350;

/**
 * Upper bound on terrain height ahead of a point, looking towards the sun: a coarse grid aligned
 * with the sun direction (u towards the sun, v across) holding, per cell, the highest terrain in
 * that cell or any cell further towards the sun. A march can stop as soon as even that bound
 * cannot reach the sun ray.
 */
class AheadBound {
  readonly nu: number;
  readonly nv: number;
  readonly u0: number;
  readonly v0: number;
  readonly max: Float32Array;
  constructor(
    terrain: BestSampler,
    readonly cx: number,
    readonly cy: number,
    readonly ux: number,
    readonly uy: number,
    reach: number,
    level: number,
  ) {
    this.u0 = -reach;
    this.v0 = -reach;
    this.nu = Math.ceil((2 * reach + MAX_MARCH) / BCELL);
    this.nv = Math.ceil((2 * reach) / BCELL);
    const cell = new Float32Array(this.nu * this.nv);
    const k = 4; // samples per cell side
    for (let iv = 0; iv < this.nv; iv++) {
      for (let iu = 0; iu < this.nu; iu++) {
        let m = -1e9;
        for (let a = 0; a < k; a++) {
          for (let b = 0; b < k; b++) {
            const u = this.u0 + (iu + (a + 0.5) / k) * BCELL;
            const v = this.v0 + (iv + (b + 0.5) / k) * BCELL;
            const h = terrain.sampleBest(level, cx + u * ux + v * uy, cy + u * uy - v * ux);
            if (h > m) m = h;
          }
        }
        cell[iv * this.nu + iu] = m + BMARGIN;
      }
    }
    // widen across v by one cell (bilinear footprints, rays near cell edges), then suffix max along u
    this.max = new Float32Array(this.nu * this.nv);
    for (let iv = 0; iv < this.nv; iv++) {
      let run = -1e9;
      for (let iu = this.nu - 1; iu >= 0; iu--) {
        let m = cell[iv * this.nu + iu];
        if (iv > 0) m = Math.max(m, cell[(iv - 1) * this.nu + iu]);
        if (iv < this.nv - 1) m = Math.max(m, cell[(iv + 1) * this.nu + iu]);
        run = Math.max(run, m);
        this.max[iv * this.nu + iu] = run;
      }
    }
  }
  /** Row offset for a point (or -1 outside the grid). */
  row(x: number, y: number): number {
    const v = (x - this.cx) * this.uy - (y - this.cy) * this.ux;
    const iv = Math.floor((v - this.v0) / BCELL);
    return iv < 0 || iv >= this.nv ? -1 : iv * this.nu;
  }
  /** Bound for points at least as far towards the sun as u. */
  at(row: number, u: number): number {
    const iu = Math.floor((u - this.u0) / BCELL);
    return iu < 0 ? this.max[row] : iu >= this.nu ? -1e9 : this.max[row + iu];
  }
}

/**
 * @param sunAz true azimuth of the sun (rad)
 * @param sunEl apparent sun elevation (rad); below the horizon everything is unlit
 */
export function computeShadows(terrain: BestSampler, r: CastResult, sunAz: number, sunEl: number): Uint8Array {
  const n = r.dist.length;
  const lit = new Uint8Array(n);
  if (sunEl <= -0.01) return lit;
  const p = r.params;
  const c = curvatureCoef(p.k);
  const ga = sunAz - p.convergence; // grid azimuth of the sun
  const ux = Math.sin(ga);
  const uy = Math.cos(ga);
  const tanE = Math.tan(sunEl);
  const N = r.rays;
  let reach = 0;
  for (const e of r.end) reach = Math.max(reach, e);
  const bound = new AheadBound(terrain, p.x, p.y, ux, uy, reach + BCELL, Math.min(4, p.levels - 1));

  const lmax = p.levels - 1;
  /** Soft sunlight factor (0–255) for a ground point. */
  const march = (x0: number, y0: number, h: number, d: number): number => {
    // start at the finest level loaded around this point (what the cast itself used there)
    let lvl = levelFor(stepAt(d, p), p);
    const cell = p.cell0 * 2 ** lvl;
    // the march step (max(cell, 0.06 s)) reaches the next level's cell size at this distance
    let nextS = lvl < lmax ? (cell * Math.SQRT2) / 0.06 : Infinity;
    let s = cell * 1.5;
    let worst = -Infinity; // max over the march of (terrain slope angle - sun slope), as tan
    const row = bound.row(x0, y0);
    const u0 = (x0 - p.x) * ux + (y0 - p.y) * uy;
    while (s < MAX_MARCH) {
      // Nothing ahead can rise above the sun ray any more.
      const top = row >= 0 ? bound.at(row, u0 + s) : H_MAX;
      if ((top - h) / s < tanE - PENUMBRA) break;
      while (s > nextS) {
        lvl++;
        nextS = lvl < lmax ? nextS * 2 : Infinity;
      }
      const ht = terrain.sampleBest(lvl, x0 + ux * s, y0 + uy * s);
      const ex = (ht - s * s * c - h) / s - tanE - BIAS;
      if (ex > worst) {
        worst = ex;
        if (worst > PENUMBRA) return 0; // fully shadowed
      }
      s += s * 0.06 > cell ? s * 0.06 : cell;
    }
    const f = 0.5 - worst / (2 * PENUMBRA);
    return f >= 1 ? 255 : f <= 0 ? 0 : Math.round(f * 255);
  };

  // Shadows are coherent along a ray: march exactly at every K-th sample, and fill the samples in
  // between only when both ends agree on full sun or full shadow and lie on the same stretch of
  // ground; anywhere near a shadow edge every sample is marched.
  const K = 4;
  const rayPass = (j: number) => {
    const az = rayAz(p, j) - p.convergence;
    const sx = Math.sin(az);
    const sy = Math.cos(az);
    const o0 = r.offsets[j];
    const o1 = r.offsets[j + 1];
    const at = (i: number) => {
      const d = r.dist[i];
      lit[i] = march(p.x + d * sx, p.y + d * sy, r.elev[i], d);
    };
    if (o1 <= o0) return;
    for (let i = o0; i < o1; i += K) at(i);
    if ((o1 - 1 - o0) % K !== 0) at(o1 - 1);
    for (let a = o0; a < o1 - 1; a += K) {
      const b = Math.min(a + K, o1 - 1);
      const la = lit[a];
      const same = la === lit[b] && (la === 0 || la === 255);
      const contiguous = r.dist[b] - r.dist[a] <= (b - a) * stepAt(r.dist[a], p) * 1.6;
      for (let i = a + 1; i < b; i++) {
        if (same && contiguous) lit[i] = la;
        else at(i);
      }
    }
  };

  // Likewise across rays: even rays are computed, odd rays copy full sun / full shadow from the
  // nearest sample at the same distance on both neighbours when those agree.
  for (let j = 0; j < N; j += 2) rayPass(j);
  const near = (j: number, d: number): number => {
    let lo = r.offsets[j];
    let hi = r.offsets[j + 1] - 1;
    if (hi < lo) return -1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (r.dist[mid] < d) lo = mid + 1;
      else hi = mid;
    }
    let best = lo;
    if (lo > r.offsets[j] && Math.abs(r.dist[lo - 1] - d) < Math.abs(r.dist[lo] - d)) best = lo - 1;
    return Math.abs(r.dist[best] - d) <= stepAt(d, p) * 1.01 ? best : -1;
  };
  const full = (p.span ?? 2 * Math.PI) >= 2 * Math.PI - 1e-9;
  for (let j = 1; j < N; j += 2) {
    const jn = j + 1 < N ? j + 1 : full ? 0 : -1;
    if (jn < 0 || jn % 2 === 1) {
      rayPass(j); // no computed right-hand neighbour (end of a sector / odd ray count)
      continue;
    }
    const az = rayAz(p, j) - p.convergence;
    const sx = Math.sin(az);
    const sy = Math.cos(az);
    for (let i = r.offsets[j]; i < r.offsets[j + 1]; i++) {
      const d = r.dist[i];
      const a = near(j - 1, d);
      const b = near(jn, d);
      if (a >= 0 && b >= 0 && lit[a] === lit[b] && (lit[a] === 0 || lit[a] === 255)) lit[i] = lit[a];
      else lit[i] = march(p.x + d * sx, p.y + d * sy, r.elev[i], d);
    }
  }
  return lit;
}
