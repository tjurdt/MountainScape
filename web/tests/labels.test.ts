import { describe, expect, it } from "vitest";
import { LabelCandidate, placeLabels } from "../src/ui/labels";

const c = (over: Partial<LabelCandidate>): LabelCandidate => ({
  index: 0,
  name: "某山",
  ele: 1000,
  x: 100,
  y: 200,
  onSkyline: false,
  dist: 10000,
  ...over,
});

const flatTop = () => 180;

describe("label placement", () => {
  it("keeps the higher-priority label when two collide", () => {
    const out = placeLabels(
      [c({ index: 1, name: "低山", ele: 900, x: 100 }), c({ index: 2, name: "高山", ele: 3000, x: 108 })],
      flatTop,
    );
    expect(out.map((l) => l.index)).toEqual([2]);
  });

  it("skyline peaks beat higher peaks that are not on the skyline", () => {
    const out = placeLabels(
      [c({ index: 1, name: "前山", ele: 3000, x: 100 }), c({ index: 2, name: "稜線山", ele: 1500, x: 105, onSkyline: true })],
      flatTop,
    );
    expect(out.map((l) => l.index)).toEqual([2]);
  });

  it("the highest-looking peak, then 百岳, then 小百岳 win over other peaks", () => {
    const out = placeLabels(
      [
        c({ index: 1, name: "稜線山", ele: 3500, x: 100, onSkyline: true }),
        c({ index: 2, name: "小百岳", ele: 900, x: 104, tier: 2 }),
      ],
      flatTop,
    );
    expect(out.map((l) => l.index)).toEqual([2]);
    const out2 = placeLabels(
      [c({ index: 2, name: "小山", ele: 900, x: 100, tier: 2 }), c({ index: 3, name: "百岳", ele: 3100, x: 104, tier: 1 }), c({ index: 4, name: "最高", ele: 2000, x: 108, tier: 0 })],
      flatTop,
    );
    expect(out2.map((l) => l.index)).toEqual([4]);
  });

  it("listed peaks get room for a badge above the name", () => {
    const [l] = placeLabels([c({ name: "玉山", y: 200, tier: 1 })], () => 150);
    expect(l.top).toBe(l.bottom - 3 * 14);
  });

  it("labels sit above the local terrain and their summit", () => {
    const [l] = placeLabels([c({ name: "玉山", y: 200 })], () => 150);
    expect(l.bottom).toBeLessThanOrEqual(146);
    expect(l.top).toBe(l.bottom - 2 * 14);
  });

  it("drops duplicate names and pushes labels down from the canvas top", () => {
    const out = placeLabels([c({ index: 1, x: 50, y: 30 }), c({ index: 2, x: 300 })], () => 25);
    expect(out).toHaveLength(1);
    expect(out[0].top).toBeGreaterThanOrEqual(4);
  });
});
