// Skyline / viewshed ray casting.
//
// From the observer, `rays` rays are cast at equal true-north azimuth steps. Each ray marches
// outward with a step that grows with distance (step = max(cell0, alpha * d)) and samples the
// terrain level whose cell size matches the step. Earth curvature with atmospheric refraction
// lowers distant terrain by d² (1 - k) / 2R.
//
// A sample is *visible* when its elevation angle exceeds every angle before it on the ray. The
// visible samples, in order, have strictly increasing angles; sample i covers the panorama band
// (angle[i-1], angle[i]] and the ground interval [d - step/2, d + step/2] on the map. That single
// list per ray drives the panorama, the map overlay and peak occlusion.

export interface Sampler {
  sample(level: number, x: number, y: number): number;
}

export interface CastParams {
  /** observer TM2 position (m) */
  x: number;
  y: number;
  /** observer eye height above ground (m) */
  eye: number;
  /** grid convergence at observer (rad): trueAz = gridAz + convergence */
  convergence: number;
  rays: number;
  maxRange: number;
  /** base cell size (level 0) in metres */
  cell0: number;
  levels: number;
  /** step growth factor: step = max(cell0, alpha * d) */
  alpha: number;
  /** finest level allowed (a coarse preview uses > 0) */
  minLevel: number;
  /** refraction coefficient */
  k: number;
  /**
   * Optional sector (true azimuths, rad): ray j points at az0 + span * j / rays. Default: the
   * full circle from north. A narrow dense sector gives pixel-level detail when zoomed in.
   */
  az0?: number;
  span?: number;
}

const TAU = 2 * Math.PI;

/** True azimuth of ray j. */
export function rayAz(p: Pick<CastParams, "rays" | "az0" | "span">, j: number): number {
  return (p.az0 ?? 0) + ((p.span ?? TAU) * j) / p.rays;
}

/** Ray of result r nearest to true azimuth az, or -1 when az is outside r's sector. */
export function rayOf(r: CastResult, az: number): number {
  const p = r.params;
  const span = p.span ?? TAU;
  if (span >= TAU - 1e-9) return rayIndex(az - (p.az0 ?? 0), r.rays);
  const u = ((((az - (p.az0 ?? 0)) % TAU) + TAU) % TAU) / span;
  const j = Math.round(u * r.rays);
  return j >= 0 && j < r.rays ? j : -1;
}

export const EARTH_R = 6371000;
/** Highest terrain anywhere in the data (玉山 + margin): used to stop rays early. */
export const H_MAX = 3960;

export const DEFAULT_CAST: Omit<CastParams, "x" | "y" | "eye" | "convergence" | "cell0" | "levels"> = {
  rays: 3600,
  maxRange: 300000,
  alpha: 0.0025,
  minLevel: 0,
  k: 0.13,
};

export interface CastResult {
  rays: number;
  /** absolute observer eye elevation (m) */
  h0: number;
  ground: number;
  /** ray j covers samples offsets[j] .. offsets[j+1]-1 */
  offsets: Uint32Array;
  /** distance (m) of each visible sample */
  dist: Float32Array;
  /** elevation angle (rad) of each visible sample, increasing within a ray */
  angle: Float32Array;
  /** terrain height (m) at each visible sample */
  elev: Float32Array;
  /** terrain gradient (dz/dx, dz/dy) in the TM grid frame at each visible sample */
  gx: Float32Array;
  gy: Float32Array;
  /** land cover per visible sample, 3 bytes each: main class, second class, share of the second
   *  (WorldCover codes, see terrain/landcover.ts coverOf); absent without land-cover tiles */
  cover?: Uint8Array;
  /** final (skyline) angle per ray (rad) */
  horizon: Float32Array;
  /** distance at which each ray stopped */
  end: Float32Array;
  /** parameters needed to interpret the result */
  params: CastParams;
  samples: number;
}

/** Terrain level whose cell size best matches a step (geometric rounding). */
export function levelFor(step: number, p: Pick<CastParams, "cell0" | "levels" | "minLevel">): number {
  const l = Math.floor(Math.log2(step / p.cell0) + 0.5);
  return Math.min(p.levels - 1, Math.max(p.minLevel, l));
}

export function stepAt(d: number, p: Pick<CastParams, "cell0" | "alpha">): number {
  return Math.max(p.cell0, p.alpha * d);
}

/** Largest distance at which `level` is still the finest level used (for tile loading). */
export function levelReach(level: number, p: CastParams): number {
  if (level >= p.levels - 1) return p.maxRange;
  // level(step) = level  <=>  step < cell0 * 2^(level + 0.5)
  const step = p.cell0 * 2 ** (level + 0.5);
  return Math.min(p.maxRange, step / p.alpha);
}

export function curvatureCoef(k: number): number {
  return (1 - k) / (2 * EARTH_R);
}

export function cast(terrain: Sampler, p: CastParams): CastResult {
  const c = curvatureCoef(p.k);
  // Observer height always from the finest level (its tile is always loaded, see tilesNeeded),
  // so a coarse preview does not put the eye below smoothed neighbouring cells.
  const ground = terrain.sample(0, p.x, p.y);
  // Start beyond one cell of the finest level in use: closer samples are interpolation noise.
  const d0 = p.cell0 * 2 ** p.minLevel;
  const h0 = ground + p.eye;
  const N = p.rays;
  const offsets = new Uint32Array(N + 1);
  const horizon = new Float32Array(N);
  const end = new Float32Array(N);
  let cap = N * 256;
  let dist = new Float32Array(cap);
  let tanA = new Float32Array(cap);
  let elev = new Float32Array(cap);
  let gx = new Float32Array(cap);
  let gy = new Float32Array(cap);
  const grow = (a: Float32Array) => {
    const b = new Float32Array(cap);
    b.set(a);
    return b;
  };
  let n = 0;
  let samples = 0;

  for (let j = 0; j < N; j++) {
    offsets[j] = n;
    const az = rayAz(p, j) - p.convergence; // grid azimuth
    const sx = Math.sin(az);
    const sy = Math.cos(az);
    let maxT = -Infinity;
    let d = d0;
    while (d < p.maxRange) {
      const step = stepAt(d, p);
      const lvl = levelFor(step, p);
      const h = terrain.sample(lvl, p.x + d * sx, p.y + d * sy);
      const drop = d * d * c;
      const t = (h - h0 - drop) / d;
      samples++;
      if (t > maxT) {
        maxT = t;
        if (n === cap) {
          cap *= 2;
          dist = grow(dist);
          tanA = grow(tanA);
          elev = grow(elev);
          gx = grow(gx);
          gy = grow(gy);
        }
        // Surface gradient at the sampled level's own resolution (for shading / land cover).
        const X = p.x + d * sx;
        const Y = p.y + d * sy;
        const g = p.cell0 * 2 ** lvl;
        dist[n] = d;
        tanA[n] = t;
        elev[n] = h;
        gx[n] = (terrain.sample(lvl, X + g, Y) - terrain.sample(lvl, X - g, Y)) / (2 * g);
        gy[n] = (terrain.sample(lvl, X, Y + g) - terrain.sample(lvl, X, Y - g)) / (2 * g);
        n++;
      }
      // Nothing farther can rise above the current max: stop.
      if ((H_MAX - h0 - drop) / d < maxT) break;
      d += step;
    }
    end[j] = d;
    horizon[j] = Math.atan(maxT);
  }
  offsets[N] = n;
  const angle = new Float32Array(n);
  for (let i = 0; i < n; i++) angle[i] = Math.atan(tanA[i]);
  return {
    rays: N,
    h0,
    ground,
    offsets,
    dist: dist.slice(0, n),
    angle,
    elev: elev.slice(0, n),
    gx: gx.slice(0, n),
    gy: gy.slice(0, n),
    horizon,
    end,
    params: p,
    samples,
  };
}

/** Ray index nearest to a true azimuth (rad). */
export function rayIndex(az: number, rays: number): number {
  const j = Math.round((az / (2 * Math.PI)) * rays) % rays;
  return j < 0 ? j + rays : j;
}

/** Index of the last visible sample of ray j with distance < d, or -1. */
export function lastBefore(r: CastResult, j: number, d: number): number {
  let lo = r.offsets[j];
  let hi = r.offsets[j + 1] - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (r.dist[mid] < d) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** Is the ground at distance d on ray j visible? (within half a step of a visible sample) */
export function groundVisible(r: CastResult, j: number, d: number): number {
  const p = r.params;
  const i = lastBefore(r, j, d + stepAt(d, p) * 0.5 + 1e-3);
  if (i < 0) return -1;
  const di = r.dist[i];
  return Math.abs(d - di) <= stepAt(di, p) * 0.5 + 1e-3 ? i : -1;
}

/** Visible sample shown at elevation angle `a` in ray j (the first with angle >= a), or -1 = sky. */
export function sampleAtAngle(r: CastResult, j: number, a: number): number {
  let lo = r.offsets[j];
  let hi = r.offsets[j + 1] - 1;
  if (hi < lo || r.angle[hi] < a) return -1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (r.angle[mid] >= a) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export interface PeakInput {
  x: number;
  y: number;
  ele: number;
}

export interface VisiblePeak {
  index: number;
  /** true azimuth (rad, 0 = north, clockwise) */
  az: number;
  /** elevation angle (rad) */
  elev: number;
  dist: number;
  onSkyline: boolean;
}

/**
 * Peaks that are not hidden by terrain in front of them. A peak counts as visible when no visible
 * sample before it (minus a margin) on its ray, or on either neighbouring ray, rises above it by
 * more than a small tolerance — DEM smoothing and the ray's azimuth offset make exact tests noisy.
 */
export function visiblePeaks(r: CastResult, peaks: PeakInput[], minDist = 50): VisiblePeak[] {
  const p = r.params;
  const c = curvatureCoef(p.k);
  const out: VisiblePeak[] = [];
  for (let i = 0; i < peaks.length; i++) {
    const pk = peaks[i];
    const dx = pk.x - p.x;
    const dy = pk.y - p.y;
    const d = Math.hypot(dx, dy);
    if (d < minDist || d > p.maxRange) continue;
    const t = (pk.ele - r.h0 - d * d * c) / d;
    const az = (((Math.atan2(dx, dy) + p.convergence) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    const j0 = rayIndex(az, r.rays);
    const tol = Math.max(15 / d, 0.0004);
    const margin = Math.max(2 * stepAt(d, p), 60);
    let visible = false;
    let onSky = false;
    for (const dj of [0, -1, 1]) {
      const j = (j0 + dj + r.rays) % r.rays;
      const k = lastBefore(r, j, d - margin);
      const blocking = k < 0 ? -Infinity : Math.tan(r.angle[k]);
      if (blocking <= t + tol) {
        visible = true;
        if (Math.tan(r.horizon[j]) <= t + tol) onSky = true;
      }
    }
    if (visible) out.push({ index: i, az, elev: Math.atan(t), dist: d, onSkyline: onSky });
  }
  return out;
}
