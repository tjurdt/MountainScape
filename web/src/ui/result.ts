import { fromTM } from "../geo/tm2";
import { CastResult, curvatureCoef, DEFAULT_CAST, rayAz } from "../view/raycast";
import type { ResultMsg } from "../worker/protocol";

export interface View3D {
  result: CastResult;
  msg: ResultMsg;
}

export function toCastResult(m: ResultMsg): CastResult {
  return {
    rays: m.rays,
    h0: m.h0,
    ground: m.ground,
    offsets: m.offsets,
    dist: m.dist,
    angle: m.angle,
    elev: m.elev,
    gx: m.gx,
    gy: m.gy,
    cover: m.cover ?? undefined,
    horizon: m.horizon,
    end: m.end,
    samples: m.samples,
    params: {
      ...DEFAULT_CAST,
      x: m.x,
      y: m.y,
      eye: m.h0 - m.ground,
      convergence: m.convergence,
      rays: m.rays,
      k: m.k,
      alpha: m.alpha,
      cell0: m.cell0,
      levels: 6,
      az0: m.az0,
      span: m.span,
    },
  };
}

/** World point (lon, lat, terrain height) seen at sample i of ray j. */
export function samplePoint(r: CastResult, j: number, i: number): { lon: number; lat: number; h: number; d: number } {
  const p = r.params;
  const d = r.dist[i];
  const az = rayAz(p, j) - p.convergence;
  const x = p.x + d * Math.sin(az);
  const y = p.y + d * Math.cos(az);
  const [lon, lat] = fromTM(x, y);
  const h = r.h0 + d * Math.tan(r.angle[i]) + d * d * curvatureCoef(p.k);
  return { lon, lat, h, d };
}

/** Point at true azimuth `az` and distance d from the observer. */
export function pointAt(r: CastResult, az: number, d: number): [number, number] {
  const p = r.params;
  const g = az - p.convergence;
  return fromTM(p.x + d * Math.sin(g), p.y + d * Math.cos(g));
}
