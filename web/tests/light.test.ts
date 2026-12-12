import { describe, expect, it } from "vitest";
import { cast, CastParams, DEFAULT_CAST, Sampler } from "../src/view/raycast";
import { COVER, landCover, prepareNatural, seaColor, SkyModel, textureAt } from "../src/view/shade";
import { computeShadows } from "../src/view/shadow";
import { sunPosition, sunTimes, taiwanTime, toTaiwanParts } from "../src/view/sun";

const DEG = Math.PI / 180;

describe("sun position", () => {
  it("is overhead at noon on the June solstice on the Tropic of Cancer", () => {
    // find the highest sun of the day at 23.44°N, 121°E
    let best = -1;
    for (let m = 600; m <= 780; m++) best = Math.max(best, sunPosition(taiwanTime(2026, 6, 21, m), 23.44, 121).el);
    expect(best / DEG).toBeGreaterThan(89.5);
  });
  it("culminates at 90° - latitude at the March equinox, due south", () => {
    let best = { el: -1, az: 0 };
    for (let m = 600; m <= 780; m++) {
      const s = sunPosition(taiwanTime(2026, 3, 20, m), 25, 121.5);
      if (s.el > best.el) best = s;
    }
    expect(best.el / DEG).toBeCloseTo(65, 0);
    expect(best.az / DEG).toBeCloseTo(180, 0);
  });
  it("rises near due east at the equinox and north of east in June", () => {
    const eq = sunTimes(2026, 3, 20, 24, 121);
    const jun = sunTimes(2026, 6, 21, 24, 121);
    const riseAz = (y: number, mo: number, d: number, t: number) => sunPosition(taiwanTime(y, mo, d, t), 24, 121).az / DEG;
    expect(riseAz(2026, 3, 20, eq.rise!)).toBeCloseTo(90, -0.5);
    expect(riseAz(2026, 6, 21, jun.rise!)).toBeLessThan(66);
    // Taiwan sunrise in June is around 05:05, sunset around 18:45
    expect(jun.rise! / 60).toBeGreaterThan(4.8);
    expect(jun.rise! / 60).toBeLessThan(5.4);
    expect(jun.set! / 60).toBeGreaterThan(18.5);
    expect(jun.set! / 60).toBeLessThan(19);
  });
  it("converts Taiwan local time both ways", () => {
    const d = taiwanTime(2026, 12, 31, 23 * 60 + 30);
    expect(d.toISOString()).toBe("2026-12-31T15:30:00.000Z");
    expect(toTaiwanParts(d)).toEqual({ year: 2026, month: 12, day: 31, minutes: 23 * 60 + 30 });
  });
});

const params = (over: Partial<CastParams> = {}): CastParams => ({
  ...DEFAULT_CAST,
  x: 0,
  y: 0,
  eye: 2,
  convergence: 0,
  cell0: 20,
  levels: 6,
  rays: 360,
  maxRange: 20000,
  ...over,
});

describe("cast shadows", () => {
  // A long north–south wall 3 km east of a gently rising plain that the observer looks across.
  const wall = (x: number) => (x > 3000 && x < 3400 ? 1500 : 0);
  const plain = (x: number, y: number) => 5 + 0.02 * Math.hypot(x, y); // rises away from the observer
  const terrain: Sampler & { sampleBest(l: number, x: number, y: number): number } = {
    sample: (_l, x, y) => Math.max(wall(x), plain(x, y)),
    sampleBest: (_l, x, y) => Math.max(wall(x), plain(x, y)),
  };
  const r = cast(terrain, params());
  const southRay = 180; // looking south: ground west of the wall, sun in the east

  it("ground west of a wall is dark under a low eastern sun and lit under a western sun", () => {
    const morning = computeShadows(terrain, r, 90 * DEG, 10 * DEG);
    const evening = computeShadows(terrain, r, 270 * DEG, 10 * DEG);
    let dark = 0;
    let lit = 0;
    let n = 0;
    for (let i = r.offsets[southRay]; i < r.offsets[southRay + 1]; i++) {
      if (r.dist[i] < 300) continue;
      n++;
      if (morning[i] < 20) dark++;
      if (evening[i] > 235) lit++;
    }
    expect(n).toBeGreaterThan(10);
    expect(dark).toBe(n); // tan(10°)·3 km = 530 m < 1500 m wall: all in shadow
    expect(lit).toBe(n);
  });
  it("a high sun clears the wall", () => {
    const noon = computeShadows(terrain, r, 90 * DEG, 70 * DEG);
    for (let i = r.offsets[southRay]; i < r.offsets[southRay + 1]; i++) if (r.dist[i] > 300) expect(noon[i]).toBeGreaterThan(235);
  });
  it("nothing is lit with the sun below the horizon", () => {
    expect(computeShadows(terrain, r, 90 * DEG, -5 * DEG).every((v) => v === 0)).toBe(true);
  });
});

describe("land cover and colours", () => {
  const out = [0, 0, 0];
  it("follows Taiwan's vegetation belts", () => {
    expect(landCover(20, 0.5 * DEG, 0, 5, out)).toBe(COVER.farm);
    expect(landCover(1200, 20 * DEG, 0, 5, out)).toBe(COVER.forest);
    expect(landCover(2900, 20 * DEG, 0, 5, out)).toBe(COVER.conifer);
    expect(landCover(3700, 15 * DEG, 0, 5, out)).toBe(COVER.grass);
    expect(landCover(2000, 65 * DEG, 0, 5, out)).toBe(COVER.rock);
    expect(landCover(1500, 45 * DEG, 0, 5, out)).toBe(COVER.forest);
  });
  it("paddies turn golden before the June harvest", () => {
    const may = [0, 0, 0];
    const jun = [0, 0, 0];
    landCover(20, 0, 0, 5, may);
    landCover(20, 0, 0, 6, jun);
    expect(jun[0]).toBeGreaterThan(may[0] + 40); // more red = yellower
  });
  it("coarse levels lower the rock threshold (they smooth cliffs)", () => {
    expect(landCover(2000, 46 * DEG, 0, 5, out)).not.toBe(COVER.rock); // forested steep slope
    expect(landCover(2000, 46 * DEG, 3, 5, out)).toBe(COVER.rock);
  });
  it("the Pacific is bluer than the Taiwan Strait", () => {
    const east = [0, 0, 0];
    const west = [0, 0, 0];
    seaColor(340000, 2600000, east); // off Hualien
    seaColor(150000, 2650000, west); // off Taichung
    expect(east[2] - east[1]).toBeGreaterThan(west[2] - west[1] + 20);
  });
  it("textures fade out once their detail is smaller than a pixel", () => {
    expect(textureAt(COVER.forest, 123.4, 567.8, 1000)).toBe(1);
    let spread = 0;
    for (let i = 0; i < 50; i++) spread = Math.max(spread, Math.abs(textureAt(COVER.forest, i * 1.7, i * 2.3, 0.2) - 1));
    expect(spread).toBeGreaterThan(0.1);
  });
});

describe("natural rendering", () => {
  const hill = (x: number, y: number) => Math.max(0, 900 - Math.hypot(x - 4000, y) * 0.5);
  const terrain: Sampler = { sample: (_l, x, y) => hill(x, y) + 100 };
  const r = cast(terrain, params());
  it("sun-facing slopes are brighter than slopes facing away", () => {
    const sky = new SkyModel({ sunAz: 90 * DEG, sunEl: 30 * DEG, month: 5, realistic: true });
    const p = prepareNatural(r, { sunAz: 90 * DEG, sunEl: 30 * DEG, month: 5, realistic: true }, sky, null);
    // ray 90 (east) climbs the west face of the hill, which faces away from an eastern sun;
    // compare with an evening sun on the same samples.
    const sky2 = new SkyModel({ sunAz: 270 * DEG, sunEl: 30 * DEG, month: 5, realistic: true });
    const p2 = prepareNatural(r, { sunAz: 270 * DEG, sunEl: 30 * DEG, month: 5, realistic: true }, sky2, null);
    // a sample on the hill's west face (steepest visible point before the summit)
    let i = r.offsets[90];
    for (let k = r.offsets[90]; k < r.offsets[91]; k++) if (r.dist[k] < 4000 && Math.abs(r.gx[k]) > Math.abs(r.gx[i])) i = k;
    expect(r.gx[i]).toBeGreaterThan(0.3); // rises towards the east
    const lum = (q: typeof p) => q.rgb[i * 3] + q.rgb[i * 3 + 1] + q.rgb[i * 3 + 2];
    expect(lum(p2)).toBeGreaterThan(lum(p) * 1.2);
  });
  it("night is dark", () => {
    const sky = new SkyModel({ sunAz: 0, sunEl: -20 * DEG, month: 5, realistic: true });
    const p = prepareNatural(r, { sunAz: 0, sunEl: -20 * DEG, month: 5, realistic: true }, sky, null);
    let max = 0;
    for (const v of p.rgb) max = Math.max(max, v);
    expect(max).toBeLessThan(40);
  });
});
