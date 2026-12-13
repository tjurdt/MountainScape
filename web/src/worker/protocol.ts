import type { VisiblePeak } from "../view/raycast";

export interface PeaksData {
  n: number;
  name: string[];
  alt: string[];
  ele: number[];
  x: number[];
  y: number[];
  lon: number[];
  lat: number[];
  osm: number[];
  /** rank on the 台灣百岳 list, 0 when not on it */
  bai?: number[];
  /** rank on the 台灣小百岳 list, 0 when not on it */
  xiao?: number[];
}

/** The parts of a CastResult the UI needs (arrays are transferred). */
export interface ResultMsg {
  type: "result";
  id: number;
  /** identifies this cast result inside the worker (for follow-up shadow requests) */
  rid: number;
  /** land cover, 3 bytes per sample (see terrain/landcover.ts coverOf), null without cover data */
  cover: Uint8Array | null;
  /** a dense cast of part of the view (zoom detail) rather than the full circle */
  fine: boolean;
  /** sector of the rays (true azimuth, rad): ray j at az0 + span * j / rays */
  az0: number;
  span: number;
  preview: boolean;
  x: number;
  y: number;
  lon: number;
  lat: number;
  convergence: number;
  h0: number;
  ground: number;
  rays: number;
  k: number;
  alpha: number;
  cell0: number;
  offsets: Uint32Array;
  dist: Float32Array;
  angle: Float32Array;
  elev: Float32Array;
  gx: Float32Array;
  gy: Float32Array;
  horizon: Float32Array;
  end: Float32Array;
  peaks: VisiblePeak[];
  ms: number;
  samples: number;
}

export type ToWorker =
  | { type: "init"; base: string }
  | { type: "compute"; id: number; lon: number; lat: number; eye: number }
  | { type: "tile"; id: number; z: number; x: number; y: number; size: number }
  /** dense cast of a sector, for result `baseRid`'s observer */
  | { type: "fine"; id: number; baseRid: number; az0: number; span: number; rays: number }
  /** sun direction: true azimuth / elevation (rad) */
  | { type: "shadow"; id: number; rid: number; sunAz: number; sunEl: number };

export type FromWorker =
  | { type: "ready"; attribution: string[] }
  | { type: "progress"; id: number; stage: "tiles" | "cast"; done: number; total: number; preview: boolean }
  | ResultMsg
  | { type: "tile"; id: number; pixels: Uint8ClampedArray | null }
  /** per visible sample: 0 = in shadow … 255 = in full sun (null: result no longer current) */
  | { type: "shadow"; id: number; rid: number; lit: Uint8Array | null; ms: number }
  | { type: "error"; id: number; message: string };
