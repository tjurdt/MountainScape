import { describe, expect, it } from "vitest";
import {
  cast,
  CastParams,
  curvatureCoef,
  DEFAULT_CAST,
  groundVisible,
  levelFor,
  levelReach,
  rayAz,
  rayIndex,
  rayOf,
  sampleAtAngle,
  Sampler,
  visiblePeaks,
} from "../src/view/raycast";

const params = (over: Partial<CastParams> = {}): CastParams => ({
  ...DEFAULT_CAST,
  x: 0,
  y: 0,
  eye: 2,
  convergence: 0,
  cell0: 20,
  levels: 6,
  rays: 360,
  ...over,
});

const flat: Sampler = { sample: () => 0 };

/** Cone of height H and base radius R centred at (cx, cy). */
const cone = (cx: number, cy: number, H: number, R: number): Sampler => ({
  sample: (_l, x, y) => Math.max(0, H * (1 - Math.hypot(x - cx, y - cy) / R)),
});

const sum = (...s: Sampler[]): Sampler => ({
  sample: (l, x, y) => Math.max(...s.map((t) => t.sample(l, x, y))),
});

describe("level selection", () => {
  it("uses the finest level near the observer and coarser levels far away", () => {
    const p = params();
    expect(levelFor(20, p)).toBe(0);
    expect(levelFor(27, p)).toBe(0);
    expect(levelFor(30, p)).toBe(1);
    expect(levelFor(5000, p)).toBe(5);
    expect(levelFor(20, { ...p, minLevel: 2 })).toBe(2);
  });

  it("level reach is consistent with level selection", () => {
    const p = params();
    for (let k = 0; k < 5; k++) {
      const d = levelReach(k, p);
      expect(levelFor(Math.max(p.cell0, p.alpha * d * 0.999), p)).toBeLessThanOrEqual(k);
      expect(levelFor(p.alpha * d * 1.001, p)).toBe(k + 1);
    }
    expect(levelReach(5, p)).toBe(p.maxRange);
  });
});

describe("sea horizon", () => {
  const eye = 100;
  const r = cast(flat, params({ eye }));
  const c = curvatureCoef(0.13);
  it("dip matches the analytic value", () => {
    const expected = Math.atan(-2 * Math.sqrt(eye * c)); // max of (-h - d²c)/d
    for (const j of [0, 90, 180, 270]) expect(r.horizon[j]).toBeCloseTo(expected, 4);
  });
  it("sea is visible up to the horizon distance and not beyond", () => {
    const dh = Math.sqrt(eye / c); // ≈ 38 km for 100 m with k = 0.13
    expect(groundVisible(r, 0, 1000)).toBeGreaterThanOrEqual(0);
    expect(groundVisible(r, 0, dh * 0.9)).toBeGreaterThanOrEqual(0);
    expect(groundVisible(r, 0, dh * 1.3)).toBe(-1);
  });
  it("rays stop shortly after nothing can be seen any more", () => {
    // highest possible terrain (H_MAX) is hidden beyond roughly sqrt(h/c) + sqrt(H_MAX/c)
    expect(r.end[0]).toBeLessThan(300000);
  });
});

describe("a cone to the east", () => {
  const D = 10000;
  const terrain = sum(cone(D, 0, 1000, 3000), cone(2 * D, 0, 800, 3000), cone(3 * D, 0, 3500, 3000));
  const r = cast(terrain, params());
  const c = curvatureCoef(0.13);
  const east = rayIndex(Math.PI / 2, r.rays);

  it("its summit defines the skyline in that direction", () => {
    const sky = Math.max(
      Math.atan((1000 - 2 - D * D * c) / D),
      Math.atan((3500 - 2 - 9 * D * D * c) / (3 * D)),
    );
    // Sampling can step over the apex by up to half a step: allowed error = slope * step/2 / d.
    const d = 3 * D;
    const tol = ((3500 / 3000) * (0.0025 * d)) / 2 / d;
    expect(r.horizon[east]).toBeLessThanOrEqual(sky + 1e-6);
    expect(sky - r.horizon[east]).toBeLessThan(tol);
  });

  it("panorama lookup returns sky above the horizon and terrain below", () => {
    expect(sampleAtAngle(r, east, r.horizon[east] + 0.001)).toBe(-1);
    const i = sampleAtAngle(r, east, r.horizon[east] - 0.0005);
    expect(i).toBeGreaterThanOrEqual(0);
  });

  it("the front face of the cone is visible, its back face is not", () => {
    expect(groundVisible(r, east, D - 1000)).toBeGreaterThanOrEqual(0);
    expect(groundVisible(r, east, D + 1000)).toBe(-1);
  });

  it("peak occlusion: the lower cone behind is hidden, the high one beyond is visible", () => {
    const peaks = [
      { x: D, y: 0, ele: 1000 },
      { x: 2 * D, y: 0, ele: 800 },
      { x: 3 * D, y: 0, ele: 3500 },
    ];
    const v = visiblePeaks(r, peaks);
    expect(v.map((p) => p.index).sort()).toEqual([0, 2]);
    const far = v.find((p) => p.index === 2)!;
    expect(far.onSkyline).toBe(true);
    expect(far.az).toBeCloseTo(Math.PI / 2, 3);
  });
});

describe("grid convergence", () => {
  it("ray 0 points to true north, i.e. grid azimuth -convergence", () => {
    const g = 0.02;
    // a cone due true-north at 5 km: in grid coordinates it sits at azimuth -g
    const terrain = cone(5000 * Math.sin(-g), 5000 * Math.cos(-g), 800, 1500);
    const r = cast(terrain, params({ convergence: g }));
    const best = Array.from(r.horizon).indexOf(Math.max(...r.horizon));
    expect(best).toBe(0);
  });
});

describe("sector casts (zoom detail)", () => {
  const terrain = sum(cone(10000, 0, 1000, 3000), cone(0, 12000, 1500, 4000));
  const full = cast(terrain, params());
  // 30° around east, 10x denser than the full circle
  const sec = cast(terrain, params({ az0: (75 * Math.PI) / 180, span: (30 * Math.PI) / 180, rays: 300 }));

  it("ray azimuths cover the sector and rayOf inverts them", () => {
    expect(rayAz(sec.params, 0)).toBeCloseTo((75 * Math.PI) / 180, 9);
    expect(rayOf(sec, rayAz(sec.params, 150))).toBe(150);
    expect(rayOf(sec, Math.PI / 2)).toBe(150);
    expect(rayOf(sec, 0)).toBe(-1); // north is outside
    expect(rayOf(sec, (70 * Math.PI) / 180)).toBe(-1);
    // full circle: rayOf is rayIndex
    expect(rayOf(full, Math.PI / 2)).toBe(rayIndex(Math.PI / 2, full.rays));
  });

  it("agrees with the full-circle cast along shared directions", () => {
    for (const deg of [80, 90, 100]) {
      const a = (deg * Math.PI) / 180;
      expect(sec.horizon[rayOf(sec, a)]).toBeCloseTo(full.horizon[rayOf(full, a)], 6);
    }
  });

  it("wraps across north", () => {
    const n = cast(terrain, params({ az0: (350 * Math.PI) / 180, span: (20 * Math.PI) / 180, rays: 200 }));
    expect(rayOf(n, 0)).toBe(100);
    expect(rayOf(n, (355 * Math.PI) / 180)).toBe(50);
    expect(n.horizon[rayOf(n, 0)]).toBeCloseTo(full.horizon[0], 6);
  });
});
