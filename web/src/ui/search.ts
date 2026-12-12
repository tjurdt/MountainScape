import type { PeaksData } from "../worker/protocol";

export type SearchHit =
  | { kind: "peak"; index: number; name: string; ele: number; alt: string | null }
  | { kind: "coord"; lon: number; lat: number };

/** "24.14, 121.27" or "121.27 24.14" (either order; Taiwan's lat < lon disambiguates). */
export function parseCoord(q: string): { lon: number; lat: number } | null {
  const m = q.trim().match(/^(-?\d+(?:\.\d+)?)\s*[,，\s]\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const a = parseFloat(m[1]);
  const b = parseFloat(m[2]);
  const [lat, lon] = a < b ? [a, b] : [b, a];
  if (lat < 20 || lat > 27.5 || lon < 117 || lon > 123.5) return null;
  return { lon, lat };
}

export function searchPeaks(d: PeaksData, q: string, limit = 8): SearchHit[] {
  const s = q.trim();
  if (!s) return [];
  const c = parseCoord(s);
  if (c) return [{ kind: "coord", ...c }];
  const scored: { score: number; hit: SearchHit }[] = [];
  for (let i = 0; i < d.n; i++) {
    const name = d.name[i];
    let score = -1;
    let alt: string | null = null;
    if (name === s) score = 3;
    else if (name.startsWith(s)) score = 2;
    else if (name.includes(s)) score = 1;
    if (score < 2 && d.alt[i]) {
      for (const a of d.alt[i].split("|")) {
        const sa = a === s ? 2.5 : a.startsWith(s) ? 1.5 : a.includes(s) ? 0.5 : -1;
        if (sa > score) {
          score = sa;
          alt = a;
        }
      }
    }
    if (score >= 0) scored.push({ score: score + d.ele[i] / 1e5, hit: { kind: "peak", index: i, name, ele: d.ele[i], alt } });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((x) => x.hit);
}
