import { describe, expect, it } from "vitest";
import { parseCoord, searchPeaks } from "../src/ui/search";
import { DEFAULT_STATE, formatHash, parseClock, parseHash } from "../src/ui/state";
import type { PeaksData } from "../src/worker/protocol";

const D: PeaksData = {
  n: 4,
  name: ["玉山", "玉山前峰", "雪山主峰", "小玉山"],
  alt: ["", "", "雪山|雪主", ""],
  ele: [3952, 3239, 3886, 1200],
  x: [0, 0, 0, 0],
  y: [0, 0, 0, 0],
  lon: [0, 0, 0, 0],
  lat: [0, 0, 0, 0],
  osm: [0, 0, 0, 0],
};

describe("search", () => {
  it("ranks exact > prefix > substring", () => {
    expect(searchPeaks(D, "玉山").map((h) => (h.kind === "peak" ? h.name : ""))).toEqual(["玉山", "玉山前峰", "小玉山"]);
  });
  it("matches alternative names", () => {
    const [h] = searchPeaks(D, "雪主");
    expect(h).toMatchObject({ kind: "peak", name: "雪山主峰", alt: "雪主" });
  });
  it("parses coordinates in either order", () => {
    expect(parseCoord("24.14, 121.27")).toEqual({ lat: 24.14, lon: 121.27 });
    expect(parseCoord("121.27 24.14")).toEqual({ lat: 24.14, lon: 121.27 });
    expect(parseCoord("35, 139")).toBeNull();
  });
});

describe("URL state", () => {
  it("round-trips", () => {
    const s = { lat: 23.47, lon: 120.957, eye: 2, az: 45, fov: 90, light: null };
    expect(parseHash(formatHash(s))).toEqual(s);
  });
  it("round-trips the lighting time and stays compatible with old links", () => {
    const s = { lat: 23.47, lon: 120.957, eye: 2, az: 45, fov: 90, light: { year: 2026, month: 1, day: 5, minutes: 17 * 60 + 25 } };
    expect(formatHash(s)).toBe("#23.47000,120.95700,2,45,90,202601051725");
    expect(parseHash(formatHash(s))).toEqual(s);
    expect(parseHash("#23.47,120.957,2,45,90")?.light).toBeNull();
    expect(parseHash("#23.47,120.957,2,45,90,2026130512")?.light).toBeNull();
  });
  it("rejects garbage and out-of-area points", () => {
    expect(parseHash("#hello")).toBeNull();
    expect(parseHash("#35,139")).toBeNull();
    expect(parseHash("")).toBeNull();
  });
  it("fills defaults", () => {
    expect(parseHash("#24,121")).toMatchObject({ eye: 1.7, az: DEFAULT_STATE.az, fov: DEFAULT_STATE.fov });
  });
});

describe("typed time", () => {
  it("reads the usual ways of typing a 24-hour time", () => {
    expect(parseClock("18:30")).toBe(18 * 60 + 30);
    expect(parseClock("18：30")).toBe(18 * 60 + 30);
    expect(parseClock("18.30")).toBe(18 * 60 + 30);
    expect(parseClock("1830")).toBe(18 * 60 + 30);
    expect(parseClock("630")).toBe(6 * 60 + 30);
    expect(parseClock(" 6 ")).toBe(360);
    expect(parseClock("0:05")).toBe(5);
    expect(parseClock("24:00")).toBe(1439);
  });
  it("rejects what is not a time", () => {
    for (const s of ["", "25:00", "12:60", "abc", "12:345", "24:30"]) expect(parseClock(s)).toBeNull();
  });
});
