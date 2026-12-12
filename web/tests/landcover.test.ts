import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { CoverManifest, CoverStore, coverOf, decodeCover, WC } from "../src/terrain/landcover";
import { cast, CastParams, DEFAULT_CAST, Sampler } from "../src/view/raycast";
import { COVER, landCover } from "../src/view/shade";

const DEG = Math.PI / 180;
const T = 4;
const m: CoverManifest = {
  version: 1,
  x0: 0,
  ytop: 1000,
  cell0: 20,
  tile: T,
  levels: 2,
  classes: [],
  tiles: { "0": { "0": [0, 1] }, "1": { "0": [0] } },
  attribution: [],
};

describe("cover store", () => {
  const store = new CoverStore(m);
  // level 0: tile 0 all tree, tile 1 all crop; level 1: all grass
  store.put(0, 0, 0, new Uint8Array(T * T).fill(WC.tree));
  store.put(0, 1, 0, new Uint8Array(T * T).fill(WC.crop));
  store.put(1, 0, 0, new Uint8Array(T * T).fill(WC.grass));

  it("reads the cell containing a point, nearest-neighbour", () => {
    expect(store.at(0, 10, 990)).toBe(WC.tree);
    expect(store.at(0, 79.9, 990)).toBe(WC.tree);
    expect(store.at(0, 80.1, 990)).toBe(WC.crop);
  });
  it("falls back to a coarser level where the fine tile is not loaded", () => {
    // level-0 row 1 exists nowhere: no cover (sea) rather than a coarse guess
    expect(store.at(0, 10, 900)).toBe(0);
    const partial = new CoverStore(m);
    partial.put(1, 0, 0, new Uint8Array(T * T).fill(WC.grass));
    expect(partial.at(0, 10, 990)).toBe(WC.grass); // level-0 tile exists but is not loaded
  });
  it("is 0 outside the grid", () => {
    expect(store.at(0, -5, 990)).toBe(0);
    expect(store.at(0, 10, 1200)).toBe(0);
  });
  it("decodes gzip'd and raw payloads and checks their size", async () => {
    const codes = new Uint8Array(T * T).map((_, i) => i % 12);
    expect(await decodeCover(m, new Uint8Array(gzipSync(codes)))).toEqual(codes);
    expect(await decodeCover(m, codes)).toEqual(codes);
    await expect(decodeCover(m, new Uint8Array(3))).rejects.toThrow();
  });
  it("tags every visible sample of a cast", () => {
    const flat: Sampler = { sample: (_l, x) => (x > 0 ? 50 : 0) };
    const p: CastParams = { ...DEFAULT_CAST, x: 10, y: 990, eye: 30, convergence: 0, cell0: 20, levels: 2, rays: 8, maxRange: 150 };
    const r = cast(flat, p);
    const c = coverOf(r, store);
    expect(c.length).toBe(r.dist.length * 3);
    const main = Array.from({ length: r.dist.length }, (_, i) => c[i * 3]);
    expect(main.some((v) => v === WC.tree)).toBe(true);
    for (let i = 0; i < r.dist.length; i++) {
      // the second class never outweighs the main one
      expect(c[i * 3 + 2]).toBeLessThanOrEqual(128);
      if (c[i * 3 + 2] === 0) expect(c[i * 3 + 1]).toBe(c[i * 3]);
    }
  });
});

describe("colours by WorldCover class", () => {
  const out = [0, 0, 0];
  it("tree cover stays forest on slopes that the estimate would call rock", () => {
    expect(landCover(1500, 50 * DEG, 2, 6, out, 0)).toBe(COVER.rock);
    expect(landCover(1500, 50 * DEG, 2, 6, out, WC.tree)).toBe(COVER.forest);
    expect(landCover(2800, 50 * DEG, 2, 6, out, WC.tree)).toBe(COVER.conifer);
    // true cliffs still show rock
    expect(landCover(1500, 75 * DEG, 0, 6, out, WC.tree)).toBe(COVER.rock);
  });
  it("bare ground is rock up high and pale gravel in river beds", () => {
    expect(landCover(3500, 30 * DEG, 0, 6, out, WC.bare)).toBe(COVER.rock);
    const high = [...out];
    landCover(50, 0, 0, 6, out, WC.bare);
    expect(out[0] + out[1] + out[2]).toBeGreaterThan(high[0] + high[1] + high[2] + 60);
  });
  it("cropland is paddy on the plains and changes with the season", () => {
    expect(landCover(30, 0, 0, 6, out, WC.crop)).toBe(COVER.farm);
    const june = [...out];
    landCover(30, 0, 0, 4, out, WC.crop);
    expect(out).not.toEqual(june);
  });
  it("built-up is grey, grassland turns straw-coloured in winter", () => {
    expect(landCover(20, 0, 0, 6, out, WC.built)).toBe(COVER.urban);
    expect(Math.max(...out) - Math.min(...out)).toBeLessThan(15);
    landCover(800, 10 * DEG, 0, 7, out, WC.grass);
    const summer = [...out];
    expect(landCover(800, 10 * DEG, 0, 1, out, WC.grass)).toBe(COVER.grass);
    expect(out[0]).toBeGreaterThan(summer[0] + 20);
  });
});
