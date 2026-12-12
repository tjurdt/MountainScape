import { describe, expect, it } from "vitest";
import { convergence, fromTM, toTM } from "../src/geo/tm2";

// Reference values from pyproj (EPSG:4326 -> EPSG:3826).
const REF: [number, number, number, number][] = [
  [121.0, 23.5, 250000.0, 2599651.3488],
  [120.95727, 23.46999, 245634.9621, 2596328.6966], // 玉山
  [121.5654, 25.033, 307056.819, 2769551.8369], // 台北
  [118.32, 24.44, -21798.04, 2706384.5652], // 金門 (2.7° off the central meridian)
  [119.95, 26.16, 145026.0932, 2894695.4932], // 馬祖
  [122.08, 25.63, 358456.7973, 2836002.6633], // 彭佳嶼
  [120.85, 21.9, 234501.3788, 2422492.8121], // 鵝鑾鼻
];

describe("TM2 projection", () => {
  it.each(REF)("forward %f,%f matches pyproj to 1 mm", (lon, lat, x, y) => {
    const [px, py] = toTM(lon, lat);
    expect(Math.abs(px - x)).toBeLessThan(0.001);
    expect(Math.abs(py - y)).toBeLessThan(0.001);
  });

  it.each(REF)("inverse %f,%f round-trips", (lon, lat, x, y) => {
    const [plon, plat] = fromTM(x, y);
    expect(Math.abs(plon - lon)).toBeLessThan(1e-8);
    expect(Math.abs(plat - lat)).toBeLessThan(1e-8);
  });

  it("convergence is zero on the central meridian and grows with distance from it", () => {
    expect(Math.abs(convergence(121, 23.5))).toBeLessThan(1e-9);
    // east of 121°E grid north points east of true north... gamma ≈ Δλ·sinφ
    const g = convergence(122, 24);
    const approx = ((1 * Math.PI) / 180) * Math.sin((24 * Math.PI) / 180);
    expect(Math.abs(Math.abs(g) - approx)).toBeLessThan(approx * 0.02);
    expect(Math.sign(convergence(118.3, 24.4))).toBe(-Math.sign(g));
  });
});
