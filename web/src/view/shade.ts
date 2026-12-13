// Natural-colour rendering model for the panorama: land cover guessed from elevation and slope,
// sun / sky lighting, cast shadows, aerial perspective, water reflection and surface textures.
//
// There is no land-cover data behind this; the zones follow Taiwan's vegetation belts:
//   plains < ~100 m and flat     farmland / rice paddies (colour follows the two rice crops)
//   foothills                    mixed broadleaf, orchards, bamboo
//   500–1800 m                   evergreen broadleaf forest
//   1800–2600 m                  cypress / cloud forest
//   2600–3300 m                  hemlock and fir
//   > 3300 m                     Yushan cane grassland, junipers, rock
//   steep slopes                 bare rock (slate, sandstone)

import { RGB } from "./palette";
import { CastResult, levelFor, rayAz, stepAt } from "./raycast";

const DEG = Math.PI / 180;
const LIGHT_GAMMA = 0.6;
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (a: number, b: number, v: number) => {
  const t = clamp01((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

export const COVER = { forest: 0, conifer: 1, grass: 2, rock: 3, farm: 4, water: 5, urban: 6 } as const;

export interface LightSpec {
  /** true azimuth / apparent elevation of the sun (rad) */
  sunAz: number;
  sunEl: number;
  /** month 1–12, for seasonal colours */
  month: number;
  /** true: sun colours, cast shadows, sky by time of day. false: fixed soft daylight */
  realistic: boolean;
}

/** The fixed light used when the lighting mode is off: soft mid-morning sun from the south-east. */
export const STANDARD_SUN = { az: 150 * DEG, el: 40 * DEG };

// ---- noise & textures -----------------------------------------------------------------------

export function hash2(ix: number, iy: number): number {
  let h = Math.imul(ix | 0, 0x27d4eb2d) ^ Math.imul(iy | 0, 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Smooth value noise in [0, 1). */
export function vnoise(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  let fx = x - ix;
  let fy = y - iy;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy);
  const b = hash2(ix + 1, iy);
  const c = hash2(ix, iy + 1);
  const d = hash2(ix + 1, iy + 1);
  return lerp(lerp(a, b, fx), lerp(c, d, fx), fy);
}

const TS = 256; // texture size (texels), power of two
const TM = TS - 1;

/** Tree crowns: jittered discs, bright tops and dark gaps. Zero mean, roughly ±1. */
const CANOPY = (() => {
  const t = new Float32Array(TS * TS);
  const CELL = 8; // texels per crown cell
  const NC = TS / CELL;
  for (let y = 0; y < TS; y++) {
    for (let x = 0; x < TS; x++) {
      const cx = Math.floor(x / CELL);
      const cy = Math.floor(y / CELL);
      let best = 1e9;
      let lightSide = 0;
      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          const gx = (cx + ox + NC) % NC;
          const gy = (cy + oy + NC) % NC;
          const px = (cx + ox + 0.15 + 0.7 * hash2(gx, gy + 911)) * CELL;
          const py = (cy + oy + 0.15 + 0.7 * hash2(gx + 577, gy)) * CELL;
          const r = CELL * (0.55 + 0.35 * hash2(gx + 31, gy + 17));
          const dx = (x - px) / r;
          const dy = (y - py) / r;
          const q = dx * dx + dy * dy;
          if (q < best) {
            best = q;
            lightSide = -dy * 0.5 - dx * 0.2; // brighter towards the top of the crown
          }
        }
      }
      t[y * TS + x] = best < 1 ? 0.55 + 0.35 * (1 - best) + 0.25 * lightSide : -0.35 + 0.3 * Math.min(1, best - 1);
    }
  }
  return normalise(t);
})();

/** Tileable fractal value noise. Zero mean, roughly ±1. */
const FRACTAL = (() => {
  const t = new Float32Array(TS * TS);
  for (let y = 0; y < TS; y++) {
    for (let x = 0; x < TS; x++) {
      let v = 0;
      let a = 1;
      for (const per of [8, 16, 32, 64]) {
        const s = TS / per;
        // tileable: wrap lattice coordinates at `per`
        const fx = x / s;
        const fy = y / s;
        const ix = Math.floor(fx);
        const iy = Math.floor(fy);
        let ux = fx - ix;
        let uy = fy - iy;
        ux = ux * ux * (3 - 2 * ux);
        uy = uy * uy * (3 - 2 * uy);
        const h = (i: number, j: number) => hash2((i % per) + per * 7, (j % per) + per * 13);
        v += a * lerp(lerp(h(ix, iy), h(ix + 1, iy), ux), lerp(h(ix, iy + 1), h(ix + 1, iy + 1), ux), uy);
        a *= 0.5;
      }
      t[y * TS + x] = v;
    }
  }
  return normalise(t);
})();

function normalise(t: Float32Array): Float32Array {
  let m = 0;
  for (const v of t) m += v;
  m /= t.length;
  let s = 0;
  for (const v of t) s += (v - m) ** 2;
  s = Math.sqrt(s / t.length) || 1;
  for (let i = 0; i < t.length; i++) t[i] = (t[i] - m) / (2 * s);
  return t;
}

function tex(t: Float32Array, u: number, v: number): number {
  const iu = Math.floor(u);
  const iv = Math.floor(v);
  const fu = u - iu;
  const fv = v - iv;
  const x0 = iu & TM;
  const y0 = iv & TM;
  const x1 = (x0 + 1) & TM;
  const y1 = (y0 + 1) & TM;
  const r0 = y0 * TS;
  const r1 = y1 * TS;
  return lerp(lerp(t[r0 + x0], t[r0 + x1], fu), lerp(t[r1 + x0], t[r1 + x1], fu), fv);
}

/** Smooth multi-octave noise, zero mean, roughly ±1, features of ~1 unit: one texture lookup. */
export function warpNoise(u: number, v: number): number {
  return tex(FRACTAL, u * 8, v * 8);
}

/**
 * Weight of a texture layer with features of `size` metres at `f` metres per pixel: it fades in
 * once its detail is larger than a pixel (no aliasing) and fades out again once a feature spans
 * more than ~80 pixels (magnified texture is just blur). Layers spaced ~8x apart in size keep
 * some detail visible at every distance and zoom.
 */
const band = (size: number, f: number) => {
  const px = size / f;
  return clamp01((px - 1) * 0.5) * clamp01((90 - px) / 50);
};

/**
 * Brightness multiplier for a ground point of cover class `cls`, seen at `f` metres per device
 * pixel, textured on one plane: (wx, wy) are metres in that plane. `vert`: the plane is vertical
 * and wy is height, so erosion rills and gullies run along it.
 */
export function textureAt(cls: number, wx: number, wy: number, f: number, vert = false): number {
  if (!(f > 0)) return 1;
  let m = 0;
  let w: number;
  // FRACTAL's finest features are 8 texels: a texel scale of k per metre gives ~8/k m detail.
  switch (cls) {
    case COVER.forest:
    case COVER.conifer: {
      const a = cls === COVER.conifer ? 0.36 : 0.3;
      if ((w = band(0.15, f)) > 0) m += 0.16 * w * tex(FRACTAL, wx * 53, wy * 53); // leaves
      if ((w = band(1.2, f)) > 0) m += 0.18 * w * tex(FRACTAL, wx * 7 + 11, wy * 7); // twigs, gaps
      if ((w = band(5, f)) > 0) m += a * w * tex(CANOPY, wx * 1.6, wy * 1.6); // crowns
      if ((w = band(40, f)) > 0) m += 0.2 * w * tex(FRACTAL, wx * 0.2, wy * 0.2); // stands
      if ((w = band(400, f)) > 0) m += 0.12 * w * tex(FRACTAL, wx * 0.02 + 91, wy * 0.02);
      break;
    }
    case COVER.grass: {
      if ((w = band(0.1, f)) > 0) m += 0.14 * w * tex(FRACTAL, wx * 80, wy * 80);
      if ((w = band(0.8, f)) > 0) m += 0.14 * w * tex(FRACTAL, wx * 10 + 5, wy * 10);
      if ((w = band(6, f)) > 0) m += 0.14 * w * tex(FRACTAL, wx * 1.3, wy * 1.3 + 7);
      if ((w = band(50, f)) > 0) m += 0.16 * w * tex(FRACTAL, wx * 0.15 + 40, wy * 0.15);
      if ((w = band(400, f)) > 0) m += 0.08 * w * tex(FRACTAL, wx * 0.02, wy * 0.02 + 3);
      break;
    }
    case COVER.rock: {
      if (vert) {
        // steep bare slopes: grain, rills and gullies stretched downslope, weathered patches
        if ((w = band(0.25, f)) > 0) m += 0.14 * w * tex(FRACTAL, wx * 30, wy * 30);
        if ((w = band(2.5, f)) > 0) m += 0.22 * w * tex(FRACTAL, wx * 3.2, wy * 0.7);
        if ((w = band(20, f)) > 0) m += 0.32 * w * tex(FRACTAL, wx * 0.4 + 17, wy * 0.07);
        if ((w = band(200, f)) > 0) m += 0.16 * w * tex(FRACTAL, wx * 0.04, wy * 0.02 + 9);
      } else {
        // scree, gravel beds: pebbles, stones, bars and channels
        if ((w = band(0.25, f)) > 0) m += 0.24 * w * tex(FRACTAL, wx * 30, wy * 30);
        if ((w = band(2.5, f)) > 0) m += 0.2 * w * tex(FRACTAL, wx * 3.2, wy * 3.2);
        if ((w = band(25, f)) > 0) m += 0.26 * w * tex(FRACTAL, wx * 0.32 + 17, wy * 0.32);
        if ((w = band(250, f)) > 0) m += 0.14 * w * tex(FRACTAL, wx * 0.032, wy * 0.032 + 9);
      }
      break;
    }
    case COVER.farm: {
      if ((w = band(0.5, f)) > 0) m += 0.1 * w * tex(FRACTAL, wx * 16, wy * 16);
      if ((w = band(5, f)) > 0) m += 0.08 * w * tex(FRACTAL, wx * 1.6, wy * 1.6);
      // parcels have sharp edges, so they stay crisp however close: fade in only
      if ((w = clamp01((60 / f - 1) * 0.5)) > 0) m += 0.11 * w * (hash2(Math.floor(wx / 70), Math.floor(wy / 45)) - 0.5) * 2;
      if ((w = band(500, f)) > 0) m += 0.1 * w * tex(FRACTAL, wx * 0.015, wy * 0.015 + 33);
      break;
    }
    case COVER.urban: {
      // blocks of buildings, streets between them
      if ((w = band(0.5, f)) > 0) m += 0.1 * w * tex(FRACTAL, wx * 16, wy * 16);
      if ((w = clamp01((25 / f - 1) * 0.5)) > 0) m += 0.22 * w * (hash2(Math.floor(wx / 22), Math.floor(wy / 16)) - 0.5) * 2;
      if ((w = band(300, f)) > 0) m += 0.08 * w * tex(FRACTAL, wx * 0.03, wy * 0.03 + 21);
      break;
    }
    case COVER.water: {
      if ((w = band(2, f)) > 0) m += 0.06 * w * tex(FRACTAL, wx * 4, wy * 30); // ripples
      if ((w = band(30, f)) > 0) m += 0.07 * w * tex(FRACTAL, wx * 0.02, wy * 0.25);
      break;
    }
  }
  return 1 + m;
}

/**
 * Texture of a surface point (TM wx, wy, height wz) with terrain gradient (gx, gy), triplanar: on
 * steep ground the texture is laid on vertical planes, so it is not smeared into streaks by a
 * projection from above. The planes blend by how much the surface faces each axis.
 */
export function surfaceTexture(cls: number, wx: number, wy: number, wz: number, gx: number, gy: number, f: number): number {
  if (!(f > 0)) return 1;
  const g2 = gx * gx + gy * gy;
  if (g2 < 0.07) return textureAt(cls, wx, wy, f); // flatter than ~15°
  const inv = 1 / Math.sqrt(1 + g2);
  const ax = Math.abs(gx) * inv;
  const ay = Math.abs(gy) * inv;
  let wz_ = inv * inv * inv;
  let wx_ = ax * ax * ax;
  let wy_ = ay * ay * ay;
  const s = 1 / (wz_ + wx_ + wy_);
  wz_ *= s;
  wx_ *= s;
  wy_ *= s;
  let m = 0;
  let tw = 0;
  if (wz_ > 0.06) {
    m += wz_ * textureAt(cls, wx, wy, f);
    tw += wz_;
  }
  // a face sloping along x is seen on the y–z plane, and vice versa
  if (wx_ > 0.06) {
    m += wx_ * textureAt(cls, wy, wz, f, true);
    tw += wx_;
  }
  if (wy_ > 0.06) {
    m += wy_ * textureAt(cls, wx + 333, wz, f, true);
    tw += wy_;
  }
  return m / tw;
}

/** Field parcels on the plains: some flooded, some fallow, some villages. Index by hash. */
export function farmTint(wx: number, wy: number): number {
  const v = hash2(Math.floor(wx / 70) + 5, Math.floor(wy / 45) - 3);
  // 0: normal crop, 1: flooded / fallow, 2: village (grey)
  return v < 0.12 ? 1 : v > 0.86 ? 2 : 0;
}

// ---- colours ---------------------------------------------------------------------------------

/** Rice paddies through the year (1st crop Feb–Jul, 2nd crop Aug–Nov). */
const PADDY: RGB[] = [
  [138, 132, 96], // Jan: fallow, green manure
  [112, 124, 112], // Feb: flooded, transplanting
  [104, 142, 78], // Mar: young rice
  [82, 136, 56], // Apr
  [80, 132, 52], // May
  [164, 152, 70], // Jun: ripening, golden
  [122, 126, 96], // Jul: harvest, re-flooding
  [100, 146, 72], // Aug: young 2nd crop
  [82, 136, 54], // Sep
  [138, 146, 66], // Oct: ripening
  [168, 150, 82], // Nov: golden, harvest
  [140, 130, 98], // Dec: stubble
];

/** Forest colour by elevation (jittered elevation in, colour out). */
const FOREST: { h: number; c: RGB }[] = [
  { h: 0, c: [88, 114, 60] }, // foothills: broadleaf, orchards, bamboo
  { h: 500, c: [68, 100, 52] }, // evergreen broadleaf
  { h: 1800, c: [54, 88, 56] }, // cypress / cloud forest
  { h: 2600, c: [42, 70, 52] }, // hemlock, fir
  { h: 3250, c: [48, 74, 54] },
];
const GRASS_SUMMER: RGB = [118, 128, 76];
const GRASS_WINTER: RGB = [148, 136, 96];
const ROCK: RGB = [128, 121, 110];
const GRAVEL: RGB = [164, 160, 146]; // river beds, beaches
const SCAR: RGB = [156, 147, 130]; // fresh landslide scars: sandstone / slate debris
const SLATE: RGB = [124, 121, 116]; // alpine rock faces
const URBAN: RGB = [150, 146, 140];
const MEADOW_SUMMER: RGB = [108, 132, 66]; // lowland grass, silvergrass slopes
const MEADOW_WINTER: RGB = [146, 140, 104];
const SCRUB: RGB = [92, 110, 64]; // shrubland, alpine juniper / dwarf bamboo
const ORCHARD: RGB = [84, 118, 58]; // tea, orchards and betel on slopes
const WETLAND: RGB = [98, 116, 76];
const MANGROVE: RGB = [50, 84, 52];
const SNOW: RGB = [232, 236, 240];
const SEA_PACIFIC: RGB = [18, 56, 96];
const SEA_STRAIT: RGB = [48, 80, 86];
const LAKE: RGB = [34, 64, 62];

function forestColor(h: number, out: number[]): void {
  if (h <= FOREST[0].h) {
    out[0] = FOREST[0].c[0];
    out[1] = FOREST[0].c[1];
    out[2] = FOREST[0].c[2];
    return;
  }
  for (let i = 1; i < FOREST.length; i++) {
    if (h <= FOREST[i].h || i === FOREST.length - 1) {
      const a = FOREST[i - 1];
      const b = FOREST[i];
      const t = clamp01((h - a.h) / (b.h - a.h));
      out[0] = lerp(a.c[0], b.c[0], t);
      out[1] = lerp(a.c[1], b.c[1], t);
      out[2] = lerp(a.c[2], b.c[2], t);
      return;
    }
  }
}

function setRgb(out: number[], c: RGB): void {
  out[0] = c[0];
  out[1] = c[1];
  out[2] = c[2];
}
function mixRgb(out: number[], c: ArrayLike<number>, t: number): void {
  for (let k = 0; k < 3; k++) out[k] = lerp(out[k], c[k], t);
}
const seasonTmp = [0, 0, 0];
/** a colour between summer and winter (shared scratch array: use it at once) */
function seasonal(summer: RGB, winter: RGB, t: number): number[] {
  for (let k = 0; k < 3; k++) seasonTmp[k] = lerp(summer[k], winter[k], t);
  return seasonTmp;
}
/** bare rock shows through on slopes steeper than `thr` degrees (coarse levels smooth cliffs away) */
function rockOver(out: number[], sd: number, thr: number, max: number, cls: number): number {
  const w = max * smooth(thr - 5, thr + 5, sd);
  if (w > 0) mixRgb(out, ROCK, w);
  return w > 0.5 ? COVER.rock : cls;
}

/**
 * Albedo (0–255 RGB) and cover class of dry land.
 * @param h elevation (m, already jittered)
 * @param slope slope angle (rad)
 * @param level DEM level the slope was measured on (coarser levels flatten cliffs)
 * @param wc WorldCover class of the place (0: unknown, estimate from elevation and slope)
 */
export function landCover(h: number, slope: number, level: number, month: number, out: number[], wc = 0): number {
  const sd = slope / DEG;
  const winter = month >= 11 || month <= 3 ? 1 : month === 4 || month === 10 ? 0.5 : 0;
  const alpine = smooth(3000, 3400, h);
  const forestCls = h < 2500 ? COVER.forest : COVER.conifer;

  switch (wc) {
    case 1: // tree cover: forest clings to very steep slopes, only true cliffs show rock
      forestColor(h, out);
      if ((month === 3 || month === 4) && h < 1800) out[1] *= 1.07;
      return rockOver(out, sd, Math.max(52, 66 - 4 * level), 0.7, forestCls);
    case 2: // shrubland: alpine juniper and dwarf bamboo up high, secondary scrub below
      forestColor(h, out);
      mixRgb(out, SCRUB, 0.55);
      return rockOver(out, sd, Math.max(40, 56 - 4 * level), 0.8, COVER.forest);
    case 3: // grassland: dwarf-bamboo meadows above the tree line, silvergrass and pasture below
    case 11: // moss / lichen
      setRgb(out, MEADOW_SUMMER);
      mixRgb(out, MEADOW_WINTER, winter);
      if (alpine > 0) mixRgb(out, seasonal(GRASS_SUMMER, GRASS_WINTER, winter), alpine);
      return rockOver(out, sd, Math.max(36, 52 - 4 * level), 0.85, COVER.grass);
    case 4: // cropland: paddies on the plains, tea and orchards on slopes
      setRgb(out, PADDY[(month - 1 + 12) % 12]);
      mixRgb(out, ORCHARD, smooth(3, 9, sd));
      return COVER.farm;
    case 5: // built-up
      setRgb(out, URBAN);
      return COVER.urban;
    case 6: // bare / sparse vegetation: slate up high, pale landslide scars, gravel beds below
      setRgb(out, SCAR);
      mixRgb(out, SLATE, smooth(2200, 3200, h));
      mixRgb(out, GRAVEL, (1 - smooth(300, 800, h)) * (1 - smooth(4, 12, sd)));
      return COVER.rock;
    case 7: // snow and ice
      setRgb(out, SNOW);
      return COVER.rock;
    case 9: // herbaceous wetland
      setRgb(out, WETLAND);
      return COVER.grass;
    case 10: // mangrove
      setRgb(out, MANGROVE);
      return COVER.forest;
  }

  // no land-cover data: estimate from Taiwan's vegetation belts
  forestColor(h, out);
  let cls: number = forestCls;
  // spring flush of new leaves in the broadleaf belt
  if ((month === 3 || month === 4) && h < 1800) out[1] *= 1.07;

  // alpine grassland above the tree line
  const wGrass = alpine * (1 - smooth(32, 45, sd)) * 0.92;
  if (wGrass > 0) {
    mixRgb(out, seasonal(GRASS_SUMMER, GRASS_WINTER, winter), wGrass);
    if (wGrass > 0.5) cls = COVER.grass;
  }

  // farmland on flat lowland
  const wFarm = (1 - smooth(60, 140, h)) * (1 - smooth(2, 5, sd));
  if (wFarm > 0) {
    mixRgb(out, PADDY[(month - 1 + 12) % 12], wFarm);
    if (wFarm > 0.5) cls = COVER.farm;
  }

  // bare rock only on cliffs: Taiwan's forest clings to slopes of 45° and more. Coarse levels
  // smooth cliffs away, so their threshold is lower; above the tree line rock shows sooner.
  return rockOver(out, sd, Math.max(34, 55 - 5 * level) - (h > 3300 ? 8 : 0), 0.85, cls);
}

/** Sea colour: deep Kuroshio blue east of the island, greyer green in the Taiwan Strait. */
export function seaColor(x: number, y: number, out: number[]): void {
  const lat = y / 110900;
  const lon = 121 + (x - 250000) / (111320 * Math.cos(lat * DEG));
  const side = lon - (120.7 + (lat - 21.9) * 0.353); // > 0: east of the island's axis
  const w = smooth(-0.25, 0.25, side);
  for (let c = 0; c < 3; c++) out[c] = lerp(SEA_STRAIT[c], SEA_PACIFIC[c], w);
}

// ---- sky & light -----------------------------------------------------------------------------

interface SkyKey {
  el: number; // sun elevation (deg)
  zen: RGB;
  hor: RGB; // horizon, away from the sun
  sun: RGB; // horizon, towards the sun
  amb: RGB; // ambient light (multiplier)
  dir: RGB; // direct sunlight (multiplier)
}
const SKY: SkyKey[] = [
  { el: -18, zen: [5, 8, 18], hor: [12, 17, 30], sun: [12, 17, 30], amb: [0.02, 0.025, 0.045], dir: [0, 0, 0] },
  { el: -10, zen: [14, 20, 44], hor: [34, 40, 68], sun: [60, 52, 80], amb: [0.04, 0.05, 0.08], dir: [0, 0, 0] },
  { el: -4, zen: [34, 52, 98], hor: [110, 104, 136], sun: [226, 128, 78], amb: [0.11, 0.12, 0.18], dir: [0, 0, 0] },
  { el: 0, zen: [58, 92, 156], hor: [196, 170, 162], sun: [252, 168, 92], amb: [0.19, 0.2, 0.26], dir: [0.3, 0.14, 0.05] },
  { el: 4, zen: [70, 112, 180], hor: [212, 204, 200], sun: [250, 196, 140], amb: [0.24, 0.25, 0.31], dir: [0.78, 0.5, 0.26] },
  { el: 12, zen: [78, 128, 196], hor: [208, 218, 228], sun: [238, 226, 210], amb: [0.28, 0.3, 0.36], dir: [0.95, 0.8, 0.6] },
  { el: 30, zen: [76, 132, 202], hor: [206, 222, 236], sun: [226, 232, 238], amb: [0.3, 0.33, 0.4], dir: [0.95, 0.91, 0.82] },
  { el: 90, zen: [66, 126, 204], hor: [204, 222, 238], sun: [222, 232, 242], amb: [0.3, 0.34, 0.41], dir: [0.92, 0.9, 0.86] },
];

function skyKey(sunElDeg: number): SkyKey {
  if (sunElDeg <= SKY[0].el) return SKY[0];
  for (let i = 1; i < SKY.length; i++) {
    if (sunElDeg <= SKY[i].el) {
      const a = SKY[i - 1];
      const b = SKY[i];
      const t = (sunElDeg - a.el) / (b.el - a.el);
      const mix = (p: RGB, q: RGB): RGB => [lerp(p[0], q[0], t), lerp(p[1], q[1], t), lerp(p[2], q[2], t)];
      return { el: sunElDeg, zen: mix(a.zen, b.zen), hor: mix(a.hor, b.hor), sun: mix(a.sun, b.sun), amb: mix(a.amb, b.amb), dir: mix(a.dir, b.dir) };
    }
  }
  return SKY[SKY.length - 1];
}

/** Sky colours and light for one sun position; build once per render. */
export class SkyModel {
  readonly key: SkyKey;
  readonly realistic: boolean;
  readonly sunAz: number;
  readonly sunEl: number;
  private sinSun: number;
  private cosSun: number;

  constructor(light: LightSpec) {
    this.realistic = light.realistic;
    this.sunAz = light.realistic ? light.sunAz : STANDARD_SUN.az;
    this.sunEl = light.realistic ? light.sunEl : STANDARD_SUN.el;
    this.key = light.realistic
      ? skyKey(this.sunEl / DEG)
      : { ...skyKey(40), amb: [0.42, 0.44, 0.48], dir: [0.8, 0.79, 0.76] };
    this.sinSun = Math.sin(this.sunEl);
    this.cosSun = Math.cos(this.sunEl);
  }

  /** Sky colour (0–255) towards true azimuth `az`, elevation `el` (rad). */
  sky(az: number, el: number, out: number[]): void {
    const k = this.key;
    const dAz = az - this.sunAz;
    const cosD = Math.cos(dAz);
    const w = this.realistic ? ((1 + cosD) / 2) ** 3 : 0;
    const e = Math.max(0, el);
    const v = Math.min(1, (e / (32 * DEG)) ** 0.6);
    for (let c = 0; c < 3; c++) {
      const hor = lerp(k.hor[c], k.sun[c], w);
      out[c] = lerp(hor, k.zen[c], v);
    }
    if (this.realistic && this.sunEl > -8 * DEG) {
      // glow around the sun, strongest when it is low
      const cosA = Math.sin(e) * this.sinSun + Math.cos(e) * this.cosSun * cosD;
      const ang = Math.acos(Math.min(1, Math.max(-1, cosA)));
      const low = 1 - smooth(5 * DEG, 40 * DEG, this.sunEl);
      // fades out as the sun sinks through twilight
      const g = Math.exp(-ang / 0.09) * (0.35 + 0.65 * low) * smooth(-8 * DEG, 0, this.sunEl);
      out[0] += (255 - out[0]) * g * 0.9;
      out[1] += (236 - out[1]) * g * 0.8;
      out[2] += (200 - out[2]) * g * 0.6;
    }
  }

  /** Angular distance (rad) from the sun, for drawing its disc. */
  sunAngle(az: number, el: number): number {
    const cosA = Math.sin(el) * this.sinSun + Math.cos(el) * this.cosSun * Math.cos(az - this.sunAz);
    return Math.acos(Math.min(1, Math.max(-1, cosA)));
  }
}

// ---- per-sample colours -------------------------------------------------------------------

export interface Prepared {
  /** texture class of the neighbouring land cover at a boundary, and its share 0–255 */
  cls2: Uint8Array;
  mix: Uint8Array;
  /** final colour of each visible sample (before per-pixel texture), RGB 0–255 */
  rgb: Uint8ClampedArray;
  /** cover class per sample (255: no texture) */
  cls: Uint8Array;
  /** atmospheric transmittance per sample (255 = clear): texture contrast fades with haze */
  tr: Uint8Array;
}

/** Extinction length (m) of haze at sea level, and its scale height. */
const HAZE_V0 = 18000;
const HAZE_H = 2500;

/**
 * Colour every visible sample: land cover → lighting (sun, sky, shadows) → aerial perspective.
 * @param lit per-sample sunlight factor 0–255 from computeShadows, or null (no shadows yet)
 */
export function prepareNatural(r: CastResult, light: LightSpec, sky: SkyModel, lit: Uint8Array | null): Prepared {
  const n = r.dist.length;
  const rgb = new Uint8ClampedArray(n * 3);
  const cls = new Uint8Array(n);
  const cls2 = new Uint8Array(n);
  const mix = new Uint8Array(n);
  const tr = new Uint8Array(n);
  const p = r.params;
  const k = sky.key;
  const ga = sky.sunAz - p.convergence;
  const sx = Math.sin(ga) * Math.cos(sky.sunEl);
  const sy = Math.cos(ga) * Math.cos(sky.sunEl);
  const sz = Math.sin(sky.sunEl);
  const sunUp = sky.sunEl > -0.01;
  const alb = [0, 0, 0];
  const haze = [0, 0, 0];
  const refl = [0, 0, 0];
  const alb2 = [0, 0, 0];
  const lightRgb = [0, 0, 0];
  const N = r.rays;
  const month = light.month;
  const wcs = r.cover;

  for (let j = 0; j < N; j++) {
    const az = rayAz(p, j);
    const g = az - p.convergence;
    const dx = Math.sin(g);
    const dy = Math.cos(g);
    sky.sky(az, 0.4 * DEG, haze);
    for (let i = r.offsets[j]; i < r.offsets[j + 1]; i++) {
      const d = r.dist[i];
      const h = r.elev[i];
      const gx = r.gx[i];
      const gy = r.gy[i];
      const x = p.x + d * dx;
      const y = p.y + d * dy;
      const lvl = levelFor(stepAt(d, p), p);
      const grad = Math.hypot(gx, gy);
      let c: number;
      let c2 = -1;
      let share = 0;
      let water = false;
      if (h < 0.5 && grad < 0.02) {
        seaColor(x, y, alb);
        water = true;
      } else if (wcs ? wcs[i * 3] === 8 : h > 150 && grad < 1e-4 && lvl <= 1) {
        // reservoirs and lakes are perfectly flat in the DEM
        alb[0] = LAKE[0];
        alb[1] = LAKE[1];
        alb[2] = LAKE[2];
        water = true;
      }
      // lighting: sky ambient (less on steep slopes) + direct sun
      const inv = 1 / Math.sqrt(1 + gx * gx + gy * gy);
      const nz = water ? 1 : inv;
      const ndl = water ? Math.max(0, sz) : Math.max(0, (-gx * sx - gy * sy + sz) * inv);
      const sun = sunUp ? ndl * (lit && sky.realistic ? lit[i] / 255 : 1) : 0;
      const ambW = 0.55 + 0.45 * nz;
      // Light adds up linearly but the albedos are display (sRGB) values: sRGB(a·L) ≈ sRGB(a)·L^(1/2.2).
      // Without this, shade at 30 % light renders near-black; a gentler 0.6 keeps the sunlit/shaded
      // contrast photographic. The standard (non-sun) look was tuned on linear factors.
      for (let ch = 0; ch < 3; ch++) {
        const L = k.amb[ch] * ambW + k.dir[ch] * sun;
        lightRgb[ch] = sky.realistic ? L ** LIGHT_GAMMA : L;
      }
      if (water) {
        c = COVER.water;
        // Fresnel reflection of the sky; waves tilt the facets towards the viewer, so even at a
        // grazing view the sea shows much of its own colour
        const gamma = Math.max(0.004, -r.angle[i]);
        const R = 0.85 * (0.02 + 0.98 * (1 - Math.sin(gamma + 0.14)) ** 5);
        sky.sky(az, gamma, refl);
        for (let ch = 0; ch < 3; ch++) {
          const body = alb[ch] * lightRgb[ch] * 1.6;
          alb[ch] = body * (1 - R) + refl[ch] * R;
        }
      } else {
        // jitter zone boundaries so they do not follow contour lines exactly
        const hj = h + (vnoise(x / 1800, y / 1800) - 0.5) * 260 + (vnoise(x / 260, y / 260) - 0.5) * 80;
        const sl = Math.atan(grad);
        if (wcs) {
          const o = i * 3;
          c = landCover(hj, sl, lvl, month, alb, wcs[o]);
          // the bilinear share fades over a whole cell; steepen it so edges stay crisp up close
          share = 0.5 * smooth(0.16, 0.5, wcs[o + 2] / 255);
          if (share > 0) {
            // across a class boundary: blend towards the neighbouring class (water reads as lake)
            if (wcs[o + 1] === 8) {
              alb2[0] = LAKE[0];
              alb2[1] = LAKE[1];
              alb2[2] = LAKE[2];
              c2 = COVER.water;
            } else c2 = landCover(hj, sl, lvl, month, alb2, wcs[o + 1]);
            for (let ch = 0; ch < 3; ch++) alb[ch] += (alb2[ch] - alb[ch]) * share;
          }
        } else c = landCover(hj, sl, lvl, month, alb);
        for (let ch = 0; ch < 3; ch++) alb[ch] *= lightRgb[ch];
      }
      // aerial perspective: thinner haze higher up
      const hAvg = Math.max(0, (r.h0 + h) / 2);
      const tau = (d / HAZE_V0) * Math.exp(-hAvg / HAZE_H);
      const f = Math.min(0.94, 1 - Math.exp(-tau));
      const o = i * 3;
      rgb[o] = alb[0] * (1 - f) + haze[0] * f;
      rgb[o + 1] = alb[1] * (1 - f) + haze[1] * f;
      rgb[o + 2] = alb[2] * (1 - f) + haze[2] * f;
      cls[i] = c;
      if (c2 >= 0 && c2 !== c) {
        cls2[i] = c2;
        mix[i] = Math.round(share * 255);
      }
      tr[i] = (1 - f) * 255;
    }
  }
  return { rgb, cls, cls2, mix, tr };
}

/** "依距離" mode: the distance ramp, with gentle relief shading from the standard sun. */
export function prepareDistance(r: CastResult, color: (d: number) => RGB): Prepared {
  const n = r.dist.length;
  const rgb = new Uint8ClampedArray(n * 3);
  const cls = new Uint8Array(n).fill(255); // no texture
  const tr = new Uint8Array(n);
  const p = r.params;
  const ga = STANDARD_SUN.az - p.convergence;
  const sx = Math.sin(ga) * Math.cos(STANDARD_SUN.el);
  const sy = Math.cos(ga) * Math.cos(STANDARD_SUN.el);
  const sz = Math.sin(STANDARD_SUN.el);
  for (let i = 0; i < n; i++) {
    const gx = r.gx[i];
    const gy = r.gy[i];
    const ndl = Math.max(0, (-gx * sx - gy * sy + sz) / Math.sqrt(1 + gx * gx + gy * gy));
    const s = 0.72 + 0.42 * ndl;
    const c = color(r.dist[i]);
    rgb[i * 3] = c[0] * s;
    rgb[i * 3 + 1] = c[1] * s;
    rgb[i * 3 + 2] = c[2] * s;
  }
  return { rgb, cls, cls2: cls, mix: new Uint8Array(n), tr };
}
