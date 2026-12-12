// End-to-end checks against the real terrain tiles in public/terrain (skipped when absent,
// e.g. in CI before the tiles are downloaded). Expectations are well-known views.
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { convergence, toTM } from "../src/geo/tm2";
import { ensureTiles, tilesNeeded } from "../src/terrain/loader";
import { existingTiles, Manifest, TerrainStore } from "../src/terrain/tiles";
import { cast, CastResult, DEFAULT_CAST, visiblePeaks } from "../src/view/raycast";

const root = new URL("../public/", import.meta.url);
const hasData = existsSync(new URL("terrain/index.json", root));

interface Peaks {
  n: number;
  name: string[];
  ele: number[];
  x: number[];
  y: number[];
  lon: number[];
  lat: number[];
}

describe.skipIf(!hasData)("real terrain", () => {
  const m: Manifest = JSON.parse(readFileSync(new URL("terrain/index.json", root), "utf8"));
  const peaks: Peaks = JSON.parse(readFileSync(new URL("data/peaks.json", root), "utf8"));
  const have = existingTiles(m);
  const store = new TerrainStore(m);
  const fetchTile = async (l: number, c: number, r: number) =>
    new Uint8Array(readFileSync(new URL(`terrain/${l}/${c}_${r}.gz`, root)));
  const peakList = peaks.name.map((_, i) => ({ x: peaks.x[i], y: peaks.y[i], ele: peaks.ele[i] }));

  async function view(name: string, eye = 1.7): Promise<{ r: CastResult; visible: Set<string>; ms: number }> {
    const i = peaks.name.indexOf(name);
    const [x, y] = toTM(peaks.lon[i], peaks.lat[i]);
    const p = {
      ...DEFAULT_CAST,
      x,
      y,
      eye,
      convergence: convergence(peaks.lon[i], peaks.lat[i]),
      cell0: m.cell0,
      levels: m.levels,
    };
    await ensureTiles(store, tilesNeeded(m, have, p), fetchTile);
    const t0 = performance.now();
    const r = cast(store, p);
    const ms = performance.now() - t0;
    const visible = new Set(visiblePeaks(r, peakList).map((v) => peaks.name[v.index]));
    return { r, visible, ms };
  }

  it("from 合歡山 you see 奇萊主山, 中央尖山, 雪山主峰 and 玉山", async () => {
    const { r, visible, ms } = await view("合歡山");
    console.log(`合歡山: ${r.samples} samples, ${r.dist.length} visible, ${ms.toFixed(0)} ms, ${visible.size} peaks`);
    for (const n of ["奇萊主山", "中央尖山", "雪山主峰", "玉山"]) expect(visible.has(n), n).toBe(true);
    // observer stands on the summit: ground ≈ 3417 m
    expect(r.ground).toBeGreaterThan(3380);
  }, 60000);

  it("from 七星山 you see 觀音山 and 大屯山, not 玉山", async () => {
    const { visible } = await view("七星山");
    expect(visible.has("觀音山") || visible.has("硬漢嶺"), "觀音山").toBe(true);
    expect(visible.has("大屯山"), "大屯山").toBe(true);
    expect(visible.has("玉山")).toBe(false);
  }, 60000);

  it("from 玉山 the farthest visible peaks are > 100 km away", async () => {
    const { r } = await view("玉山");
    let maxEnd = 0;
    for (const e of r.end) maxEnd = Math.max(maxEnd, e);
    expect(maxEnd).toBeGreaterThan(100000);
  }, 60000);
});
