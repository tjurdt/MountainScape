import { describe, expect, it } from "vitest";
import { TileQueue } from "../src/terrain/loader";
import { COVER, surfaceTexture } from "../src/view/shade";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("tile queue", () => {
  it("downloads each key once, however many requests ask for it", async () => {
    const q = new TileQueue(2);
    let runs = 0;
    const job = async () => {
      runs++;
      await tick();
    };
    await Promise.all([q.load("a", 0, job), q.load("a", 5, job), q.load("a", 1, job)]);
    expect(runs).toBe(1);
  });

  it("runs at most `limit` jobs at once and the highest priority first", async () => {
    const q = new TileQueue(1);
    const order: string[] = [];
    let active = 0;
    let peak = 0;
    const job = (k: string) => async () => {
      active++;
      peak = Math.max(peak, active);
      order.push(k);
      await tick();
      active--;
    };
    const all = [q.load("first", 0, job("first")), q.load("low", 1, job("low")), q.load("high", 9, job("high"))];
    // a later request for "low" raises its priority above "high"
    all.push(q.load("low", 10, job("low")));
    await Promise.all(all);
    expect(peak).toBe(1);
    expect(order).toEqual(["first", "low", "high"]);
  });

  it("passes failures to every waiter and keeps going", async () => {
    const q = new TileQueue(1);
    const bad = q.load("bad", 0, async () => {
      throw new Error("404");
    });
    const good = q.load("good", 0, async () => {});
    await expect(bad).rejects.toThrow("404");
    await expect(good).resolves.toBeUndefined();
  });
});

describe("triplanar texture", () => {
  it("on flat ground depends on position only, not height", () => {
    expect(surfaceTexture(COVER.rock, 100, 200, 0, 0, 0, 0.5)).toBe(surfaceTexture(COVER.rock, 100, 200, 900, 0, 0, 0.5));
  });
  it("on a cliff varies with height at a fixed map position (no vertical smear)", () => {
    const vals = new Set<number>();
    for (let z = 0; z < 40; z += 2.5) vals.add(Math.round(surfaceTexture(COVER.rock, 100, 200, z, 3, 0.5, 0.5) * 1000));
    expect(vals.size).toBeGreaterThan(8);
  });
});
