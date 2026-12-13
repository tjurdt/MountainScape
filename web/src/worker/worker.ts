/// <reference lib="webworker" />
// Terrain worker: loads tiles, casts the panorama, renders map-overlay tiles.

import { convergence, fromTM, toTM } from "../geo/tm2";
import { CoverManifest, CoverStore, coverOf } from "../terrain/landcover";
import { ensureCover, ensureTiles, TileQueue, tilesNeeded } from "../terrain/loader";
import type { TileRef } from "../terrain/loader";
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
let cover: CoverStore | null = null; // land cover; null when the site has none
let peaks: PeakInput[] = [];
let ready: Promise<void>;
let latest = 0; // id of the newest compute request; older ones are abandoned
let current: CastResult | null = null;
let currentRid = 0; // id of `current`, echoed by shadow requests
let currentPreview = true;
let fine: CastResult | null = null; // latest dense sector cast
let fineRid = -1;
let ridSeq = 0;
const queue = new TileQueue(24);

const transfers = (m: ResultMsg) =>
  [m.offsets, m.dist, m.angle, m.elev, m.gx, m.gy, m.horizon, m.end, ...(m.cover ? [m.cover] : [])].map((a) => a.buffer);

const post = (msg: FromWorker, transfer: Transferable[] = []) => self.postMessage(msg, transfer);

async function init(b: string): Promise<void> {
  base = b;
  const [m, p, c] = await Promise.all([
    fetch(`${base}terrain/index.json`).then((r) => r.json() as Promise<Manifest>),
    fetch(`${base}data/peaks.json`).then((r) => r.json() as Promise<PeaksData>),
    fetch(`${base}landcover/index.json`)
      .then((r) => (r.ok ? (r.json() as Promise<CoverManifest>) : null))
      .catch(() => null),
  ]);
  // usable only on the very same grid as the terrain
  if (c && c.x0 === m.x0 && c.ytop === m.ytop && c.cell0 === m.cell0 && c.tile === m.tile) cover = new CoverStore(c);
  manifest = m;
  have = existingTiles(m);
  store = new TerrainStore(m);
  peaks = p.x.map((x, i) => ({ x, y: p.y[i], ele: p.ele[i] }));
  post({ type: "ready", attribution: [...m.attribution, ...(cover?.m.attribution ?? [])] });
}

const fetcher = (dir: string) => async (level: number, col: number, row: number): Promise<Uint8Array> => {
  const res = await fetch(`${base}${dir}/${level}/${col}_${row}.gz`);
  if (!res.ok) throw new Error(`${dir} tile ${level}/${col}_${row}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
};
const fetchTile = fetcher("terrain");
const fetchCover = fetcher("landcover");

function toMessage(id: number, rid: number, r: CastResult, preview: boolean, lon: number, lat: number, ms: number, isFine = false): ResultMsg {
  const p = r.params;
  return {
    type: "result",
    id,
    rid,
    fine: isFine,
    az0: p.az0 ?? 0,
    span: p.span ?? 2 * Math.PI,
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
    cover: cover ? coverOf(r, cover) : null,
    peaks: isFine ? [] : visiblePeaks(r, peaks),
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
  // Pass 1: coarse preview (80 m and up, fewer rays, longer steps) so something shows up quickly.
  // Pass 2: full resolution. Its tiles start downloading at once, behind the preview's.
  const passes: { preview: boolean; p: CastParams }[] = [
    { preview: true, p: { ...base, minLevel: 2, rays: 900, alpha: base.alpha * 2 } },
    { preview: false, p: base },
  ];
  const prio = id * 10; // newer requests first
  let showFinalProgress = false;
  const load = (refs: TileRef[], preview: boolean) =>
    Promise.all([
      ensureTiles(
        store,
        refs,
        fetchTile,
        (done, total) => {
          if (id === latest && (preview || showFinalProgress)) post({ type: "progress", id, stage: "tiles", done, total, preview });
        },
        queue,
        prio + (preview ? 4 : 1),
      ),
      cover ? ensureCover(cover, refs, fetchCover, queue, prio + (preview ? 3 : 0)) : null,
    ]);
  const loads = passes.map(({ preview, p }) => {
    const refs = tilesNeeded(manifest, have, p);
    const l = load(refs, preview);
    l.catch(() => {}); // awaited below; avoid an unhandled rejection meanwhile
    return { refs, l };
  });
  for (let pass = 0; pass < passes.length; pass++) {
    const { preview, p } = passes[pass];
    const { l } = loads[pass];
    showFinalProgress = !preview;
    await l;
    if (id !== latest) return;
    post({ type: "progress", id, stage: "cast", done: 0, total: 1, preview });
    const t0 = performance.now();
    const r = cast(store, p);
    const ms = performance.now() - t0;
    if (id !== latest) return;
    current = r;
    currentRid = ++ridSeq;
    currentPreview = preview;
    fine = null;
    const msg = toMessage(id, currentRid, r, preview, lon, lat, ms);
    post(msg, transfers(msg));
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
  } else if (msg.type === "fine") {
    // dense rays over the visible sector, same observer and tiles as the full-circle cast
    if (!current || currentPreview || msg.baseRid !== currentRid) return;
    const t0 = performance.now();
    const r = cast(store, { ...current.params, az0: msg.az0, span: msg.span, rays: msg.rays });
    fine = r;
    fineRid = ++ridSeq;
    const p = current.params;
    const [lon, lat] = fromTM(p.x, p.y);
    const out = toMessage(msg.id, fineRid, r, false, lon, lat, performance.now() - t0, true);
    post(out, transfers(out));
  } else if (msg.type === "shadow") {
    const target = msg.rid === currentRid ? current : msg.rid === fineRid ? fine : null;
    if (!target) {
      post({ type: "shadow", id: msg.id, rid: msg.rid, lit: null, ms: 0 });
      return;
    }
    const t0 = performance.now();
    const lit = computeShadows(store, target, msg.sunAz, msg.sunEl);
    post({ type: "shadow", id: msg.id, rid: msg.rid, lit, ms: performance.now() - t0 }, [lit.buffer]);
  }
};
