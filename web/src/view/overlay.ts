// Map overlay: which ground is visible from the observer, rendered per Web-Mercator tile.

import { toTM } from "../geo/tm2";
import { distanceColor } from "./palette";
import { CastResult, groundVisible, rayIndex } from "./raycast";

const GRID = 8; // control-point grid for interpolating TM coordinates across a tile

function tileLonLat(z: number, tx: number, ty: number, fx: number, fy: number): [number, number] {
  const n = 2 ** z;
  const lon = ((tx + fx) / n) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (ty + fy)) / n))) * 180) / Math.PI;
  return [lon, lat];
}

/** RGBA pixels for map tile (z, tx, ty), or null when nothing on it is visible. */
export function renderOverlayTile(
  r: CastResult,
  z: number,
  tx: number,
  ty: number,
  size: number,
  alpha = 170,
): Uint8ClampedArray | null {
  const p = r.params;
  let maxEnd = 0;
  for (const e of r.end) maxEnd = Math.max(maxEnd, e);

  // TM coordinates at a (GRID+1)^2 lattice, bilinearly interpolated in between.
  const gx = new Float64Array((GRID + 1) * (GRID + 1));
  const gy = new Float64Array((GRID + 1) * (GRID + 1));
  let near = Infinity;
  for (let j = 0; j <= GRID; j++) {
    for (let i = 0; i <= GRID; i++) {
      const [lon, lat] = tileLonLat(z, tx, ty, i / GRID, j / GRID);
      const [x, y] = toTM(lon, lat);
      gx[j * (GRID + 1) + i] = x;
      gy[j * (GRID + 1) + i] = y;
      near = Math.min(near, Math.hypot(x - p.x, y - p.y));
    }
  }
  // Tile entirely beyond every ray (allow for the tile's own extent).
  const diag = Math.hypot(gx[GRID] - gx[0], gy[GRID * (GRID + 1)] - gy[0]);
  if (near > maxEnd + diag) return null;

  const out = new Uint8ClampedArray(size * size * 4);
  let any = false;
  const twoPi = 2 * Math.PI;
  for (let py = 0; py < size; py++) {
    const fy = ((py + 0.5) / size) * GRID;
    const j = Math.min(GRID - 1, Math.floor(fy));
    const v = fy - j;
    for (let px = 0; px < size; px++) {
      const fx = ((px + 0.5) / size) * GRID;
      const i = Math.min(GRID - 1, Math.floor(fx));
      const u = fx - i;
      const a = j * (GRID + 1) + i;
      const b = a + GRID + 1;
      const x = (gx[a] * (1 - u) + gx[a + 1] * u) * (1 - v) + (gx[b] * (1 - u) + gx[b + 1] * u) * v;
      const y = (gy[a] * (1 - u) + gy[a + 1] * u) * (1 - v) + (gy[b] * (1 - u) + gy[b + 1] * u) * v;
      const dx = x - p.x;
      const dy = y - p.y;
      const d = Math.hypot(dx, dy);
      if (d > maxEnd || d < 1) continue;
      let az = Math.atan2(dx, dy) + p.convergence;
      az = ((az % twoPi) + twoPi) % twoPi;
      const ray = rayIndex(az, r.rays);
      if (d > r.end[ray]) continue;
      if (groundVisible(r, ray, d) < 0) continue;
      const c = distanceColor(d);
      const o = (py * size + px) * 4;
      out[o] = c[0];
      out[o + 1] = c[1];
      out[o + 2] = c[2];
      out[o + 3] = alpha;
      any = true;
    }
  }
  return any ? out : null;
}
