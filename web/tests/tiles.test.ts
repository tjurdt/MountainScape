import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { decodePayload, decodeTile, existingTiles, Manifest, TerrainStore, tilesInDisk } from "../src/terrain/tiles";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/tile.json", import.meta.url), "utf8")) as {
  cells: [number, number, number][];
  sum: number;
};
const gz = new Uint8Array(readFileSync(new URL("./fixtures/tile.gz", import.meta.url)));

const M: Manifest = {
  version: 1,
  crs: "EPSG:3826",
  x0: 0,
  ytop: 10240,
  cell0: 20,
  tile: 256,
  levels: 3,
  quant: 0.25,
  offset: 100,
  tiles: { "0": { "0": [0, 1], "1": [1] } },
  attribution: [],
};

describe("tile decoding", () => {
  it("matches the Python encoder's own decode cell for cell", () => {
    const h = decodePayload(M, new Uint8Array(gunzipSync(gz)));
    for (const [r, c, v] of fixture.cells) expect(h[r * 256 + c]).toBeCloseTo(v, 4);
    let sum = 0;
    for (const v of h) sum += v;
    expect(sum).toBeCloseTo(fixture.sum, 0);
  });

  it("accepts gzip'd and already-inflated payloads", async () => {
    const a = await decodeTile(M, gz);
    const b = await decodeTile(M, new Uint8Array(gunzipSync(gz)));
    expect(a).toEqual(b);
  });

  it("sea is 0 and below-sea-level land survives", () => {
    const h = decodePayload(M, new Uint8Array(gunzipSync(gz)));
    expect(h[0]).toBe(0);
    expect(h[205 * 256 + 105]).toBeCloseTo(-12.5, 4);
  });
});

describe("TerrainStore sampling", () => {
  const store = new TerrainStore(M);
  // tile (0,0): constant 100; tile (1,0): constant 300 -> bilinear across the seam
  store.put(0, 0, 0, new Float32Array(256 * 256).fill(100));
  store.put(0, 1, 0, new Float32Array(256 * 256).fill(300));

  it("returns cell values at cell centres", () => {
    expect(store.sample(0, 10, 10230)).toBeCloseTo(100);
    expect(store.sample(0, 5120 + 10, 10230)).toBeCloseTo(300);
  });

  it("interpolates across tile boundaries", () => {
    // boundary between the last cell of tile 0 (centre 5110) and the first of tile 1 (centre 5130)
    expect(store.sample(0, 5120, 10230)).toBeCloseTo(200);
  });

  it("missing tiles are sea", () => {
    expect(store.sample(0, 20000, 10230)).toBe(0);
    expect(store.sample(0, -50, 10230)).toBeCloseTo(0);
  });
});

describe("tile selection", () => {
  it("finds only existing tiles intersecting the disk", () => {
    const have = existingTiles(M);
    const t = tilesInDisk(M, have, 0, 5120, 5120, 100).map((t) => t.key).sort();
    expect(t).toEqual(["0/0_0", "0/1_0", "0/1_1"]);
  });
});
