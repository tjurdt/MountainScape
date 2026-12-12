/// <reference lib="webworker" />
// Terrain worker: loads tiles, casts the panorama, renders map-overlay tiles.

import { convergence, toTM } from "../geo/tm2";
import { ensureTiles, tilesNeeded } from "../terrain/loader";
import { existingTiles, Manifest, TerrainStore, TileKey } from "../terrain/tiles";
import { renderOverlayTile } from "../view/overlay";
import { computeShadows } from "../view/shadow";
import { cast, CastParams, CastResult, DEFAULT_CAST, PeakInput, visiblePeaks } from "../view/raycast";
import type { FromWorker, PeaksData, ResultMsg, ToWorker } from "./protocol";

declare const self: DedicatedWorkerGlobalScope;

let base = "";
let manifest: Manifest;
let have: Set<TileKey>;
let store: TerrainStore;
let peaks: PeakInput[] = [];
let ready: Promise<void>;
let latest = 0; // id of the newest compute request; older ones are abandoned
let current: CastResult | null = null;
let currentRid = 0; // id of `current`, echoed by shadow requests
let ridSeq = 0;

const post = (msg: FromWorker, transfer: Transferable[] = []) => self.postMessage(msg, transfer);

async function init(b: string): Promise<void> {
  base = b;
  const [m, p] = await Promise.all([
    fetch(`${base}terrain/index.json`).then((r) => r.json() as Promise<Manifest>),
    fetch(`${base}data/peaks.json`).then((r) => r.json() as Promise<PeaksData>),
  ]);
  manifest = m;
  have = existingTiles(m);
  store = new TerrainStore(m);
  peaks = p.x.map((x, i) => ({ x, y: p.y[i], ele: p.ele[i] }));
  post({ type: "ready", attribution: m.attribution });
}

async function fetchTile(level: number, col: number, row: number): Promise<Uint8Array> {
  const res = await fetch(`${base}terrain/${level}/${col}_${row}.gz`);
  if (!res.ok) throw new Error(`tile ${level}/${col}_${row}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

function toMessage(id: number, rid: number, r: CastResult, preview: boolean, lon: number, lat: number, ms: number): ResultMsg {
  const p = r.params;
  return {
    type: "result",
    id,
    rid,
    preview,
    x: p.x,
    y: p.y,
    lon,
    lat,
    convergence: p.convergence,
    h0: r.h0,
    ground: r.ground,
    rays: r.rays,
    k: p.k,
    alpha: p.alpha,
    cell0: p.cell0,
    // copies: the worker keeps its own result for overlay tiles
    offsets: r.offsets.slice(),
    dist: r.dist.slice(),
    angle: r.angle.slice(),
    elev: r.elev.slice(),
    gx: r.gx.slice(),
    gy: r.gy.slice(),
    horizon: r.horizon.slice(),
    end: r.end.slice(),
    peaks: visiblePeaks(r, peaks),
    ms,
    samples: r.samples,
  };
}

async function compute(id: number, lon: number, lat: number, eye: number): Promise<void> {
  await ready;
  const [x, y] = toTM(lon, lat);
  const base: CastParams = {
    ...DEFAULT_CAST,
    x,
    y,
    eye,
    convergence: convergence(lon, lat),
    cell0: manifest.cell0,
    levels: manifest.levels,
  };
  // Pass 1: coarse preview (80 m and up, fewer rays) so something shows up quickly.
  // Pass 2: full resolution.
  const passes: { preview: boolean; p: CastParams }[] = [
    { preview: true, p: { ...base, minLevel: 2, rays: 1200 } },
    { preview: false, p: base },
  ];
  for (const { preview, p } of passes) {
    const refs = tilesNeeded(manifest, have, p);
    await ensureTiles(store, refs, fetchTile, (done, total) => {
      if (id === latest) post({ type: "progress", id, stage: "tiles", done, total, preview });
    });
    if (id !== latest) return;
    post({ type: "progress", id, stage: "cast", done: 0, total: 1, preview });
    const t0 = performance.now();
    const r = cast(store, p);
    const ms = performance.now() - t0;
    if (id !== latest) return;
    current = r;
    currentRid = ++ridSeq;
    const msg = toMessage(id, currentRid, r, preview, lon, lat, ms);
    post(msg, [msg.offsets, msg.dist, msg.angle, msg.elev, msg.gx, msg.gy, msg.horizon, msg.end].map((a) => a.buffer));
  }
}

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  if (msg.type === "init") {
    ready = init(msg.base).catch((e) => {
      post({ type: "error", id: 0, message: String(e) });
      throw e;
    });
  } else if (msg.type === "compute") {
    latest = msg.id;
    compute(msg.id, msg.lon, msg.lat, msg.eye).catch((e) => post({ type: "error", id: msg.id, message: String(e) }));
  } else if (msg.type === "tile") {
    const pixels = current ? renderOverlayTile(current, msg.z, msg.x, msg.y, msg.size) : null;
    post({ type: "tile", id: msg.id, pixels }, pixels ? [pixels.buffer] : []);
  } else if (msg.type === "shadow") {
    if (!current || msg.rid !== currentRid) {
      post({ type: "shadow", id: msg.id, rid: msg.rid, lit: null, ms: 0 });
      return;
    }
    const t0 = performance.now();
    const lit = computeShadows(store, current, msg.sunAz, msg.sunEl);
    post({ type: "shadow", id: msg.id, rid: msg.rid, lit, ms: performance.now() - t0 }, [lit.buffer]);
  }
};
