// Peak label placement for the panorama (pure, testable).

export interface LabelCandidate {
  /** index into the peaks data */
  index: number;
  name: string;
  ele: number;
  /** screen position of the summit (css px) */
  x: number;
  y: number;
  onSkyline: boolean;
  dist: number;
  /**
   * Label rank class, lower first: 0 the peak that looks highest from here, 1 百岳, 2 小百岳,
   * 3 (default) any other. Classes below 3 also get a badge above the name.
   */
  tier?: number;
}

export interface PlacedLabel extends LabelCandidate {
  /** label box: vertical text from top to bottom (css px) */
  top: number;
  bottom: number;
}

export interface LabelLayout {
  /** horizontal spacing between label centres (css px) */
  spacing: number;
  /** height of one character (css px) */
  charH: number;
  /** gap between the summit and the bottom of its label */
  gap: number;
  /** canvas top margin */
  minTop: number;
}

export const DEFAULT_LAYOUT: LabelLayout = { spacing: 17, charH: 14, gap: 12, minTop: 4 };

/** Higher first: by tier (see LabelCandidate), then peaks on the skyline, then by elevation, nearer breaks ties. */
export function priority(a: LabelCandidate, b: LabelCandidate): number {
  const ta = a.tier ?? 3;
  const tb = b.tier ?? 3;
  if (ta !== tb) return ta - tb;
  if (a.onSkyline !== b.onSkyline) return a.onSkyline ? -1 : 1;
  if (a.ele !== b.ele) return b.ele - a.ele;
  return a.dist - b.dist;
}

/**
 * Greedy placement. `terrainTop(x0, x1)` returns the highest terrain row (smallest y) between two
 * x positions, so labels clear the ridges next to their summit.
 */
export function placeLabels(
  cands: LabelCandidate[],
  terrainTop: (x0: number, x1: number) => number,
  layout: LabelLayout = DEFAULT_LAYOUT,
): PlacedLabel[] {
  const sorted = [...cands].sort(priority);
  const placed: PlacedLabel[] = [];
  const seen = new Set<string>();
  const half = layout.spacing / 2;
  for (const c of sorted) {
    if (seen.has(c.name)) continue; // the same name twice in one view: keep the best one
    if (placed.some((p) => Math.abs(p.x - c.x) < layout.spacing)) continue;
    const h = ([...c.name].length + ((c.tier ?? 3) < 3 ? 1 : 0)) * layout.charH; // + badge
    let bottom = Math.min(c.y - layout.gap, terrainTop(c.x - half, c.x + half) - 4);
    if (bottom - h < layout.minTop) bottom = layout.minTop + h;
    if (bottom > c.y - 4) continue; // no room above the summit at all
    placed.push({ ...c, top: bottom - h, bottom });
    seen.add(c.name);
  }
  return placed;
}
