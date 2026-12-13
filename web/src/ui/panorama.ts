// Panorama view: renders a CastResult as an equirectangular image with peak labels.

import { distanceColor } from "../view/palette";
import { CastResult, curvatureCoef, rayIndex, rayOf, sampleAtAngle, stepAt, VisiblePeak } from "../view/raycast";
import {
  COVER,
  farmTint,
  hash2,
  LightSpec,
  Prepared,
  prepareDistance,
  prepareNatural,
  SkyModel,
  STANDARD_SUN,
  surfaceTexture,
  vnoise,
} from "../view/shade";
import type { PeaksData } from "../worker/protocol";
import { LabelCandidate, placeLabels, PlacedLabel } from "./labels";
import { samplePoint } from "./result";

const TAU = 2 * Math.PI;
const DEG = Math.PI / 180;
const wrapPi = (a: number) => a - TAU * Math.floor((a + Math.PI) / TAU);
const norm = (a: number) => ((a % TAU) + TAU) % TAU;

export type ColorMode = "natural" | "distance";

export interface PanoView {
  /** centre azimuth (rad, true north, clockwise) */
  az: number;
  /** horizontal field of view (rad) */
  fov: number;
  /** elevation angle at the top edge (rad) */
  top: number;
}

export interface HoverInfo {
  az: number;
  elev: number;
  /** terrain point under the cursor, null for sky */
  ground: { lon: number; lat: number; h: number; d: number } | null;
  /** WorldCover class of the ground point (0: unknown) */
  cover: number;
  /** elev: elevation angle of the summit as seen from the observer (rad) */
  peak: { index: number; name: string; ele: number; dist: number; elev: number } | null;
}

export interface PanoramaEvents {
  onHover(info: HoverInfo | null): void;
  onView(view: PanoView): void;
  onPeakClick(index: number): void;
  onLabels(placed: PlacedLabel[]): void;
  /** the cruise strip went stale: the view was resized, moved by the user, or its content changed */
  onCruiseEnd?(reason: "change" | "resize"): void;
}

const LABEL_BAND_PX = 120;
/** largest vertical extent of the view */
const MAX_VSPAN = 110 * DEG;
const COMPASS_PX = 24;
/** Label badges by tier (see LabelCandidate.tier): the highest-looking peak, 百岳, 小百岳. */
const TIER_BADGE: ({ text: string; bg: string; fg: string; ink: string } | undefined)[] = [
  { text: "★", bg: "#e0a100", fg: "#ffffff", ink: "#5a3d00" },
  { text: "百", bg: "#b3261e", fg: "#ffffff", ink: "#6e1610" },
  { text: "小", bg: "#1f7a46", fg: "#ffffff", ink: "#11482a" },
];
const CARDINAL = ["北", "東北", "東", "東南", "南", "西南", "西", "西北"];

export class Panorama {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private terrain = document.createElement("canvas");
  private w = 0;
  private h = 0;
  private dpr = 1;
  private r: CastResult | null = null;
  private peaks: VisiblePeak[] = [];
  private data: PeaksData | null = null;
  private placed: PlacedLabel[] = [];
  /** per css column: y of the highest terrain pixel */
  private topY = new Float32Array(0);
  private hover: { x: number; y: number } | null = null;
  private dirty = true;
  private frame = 0;
  mode: ColorMode = "natural";
  view: PanoView = { az: 0, fov: 100 * DEG, top: 12 * DEG };
  private light: LightSpec = { sunAz: STANDARD_SUN.az, sunEl: STANDARD_SUN.el, month: new Date().getMonth() + 1, realistic: false };
  private sky = new SkyModel(this.light);
  private prepared: Prepared | null = null;
  private lit: Uint8Array | null = null;
  /** id of the worker result shown (shadow replies must match it) */
  rid = -1;
  private interacting = false;
  private idleTimer = 0;
  /** dense cast over the visible sector, for detail when zoomed in */
  private fine: { r: CastResult; rid: number; prep: Prepared | null; lit: Uint8Array | null } | null = null;
  /** the whole circle at the current zoom and tilt, which the cruise pans across (see beginCruise) */
  private strip: { canvas: HTMLCanvasElement; sd: number; topY: Float32Array; cssW: number } | null = null;
  /** > 0 while a cruise strip is being prepared or shown */
  private cruiseJob = 0;
  private cruiseSeq = 0;

  constructor(
    private host: HTMLElement,
    private ev: PanoramaEvents,
  ) {
    this.canvas = document.createElement("canvas");
    this.canvas.className = "pano-canvas";
    this.canvas.setAttribute("aria-label", "模擬全景");
    this.canvas.tabIndex = 0;
    host.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d")!;
    new ResizeObserver(() => this.resize()).observe(host);
    this.bindInput();
    this.resize();
  }

  /** rad per css pixel */
  get scale(): number {
    return this.view.fov / Math.max(1, this.w);
  }

  /** Peaks index of the visible peak with the largest elevation angle (the one that looks highest), or -1. */
  highest = -1;

  /** Label tier of a peak (see LabelCandidate.tier). */
  tierOf(i: number): number {
    if (i === this.highest) return 0;
    if (this.data?.bai?.[i]) return 1;
    if (this.data?.xiao?.[i]) return 2;
    return 3;
  }

  /** True once the user has moved the view up/down since the last automatic fit. */
  userTilted = false;

  setPeaksData(d: PeaksData): void {
    this.data = d;
  }

  setResult(r: CastResult, peaks: VisiblePeak[], fit: boolean, rid = this.rid): void {
    if (r !== this.r) {
      this.lit = null;
      this.prepared = null;
      this.fine = null;
    }
    this.r = r;
    this.rid = rid;
    this.peaks = peaks;
    let top: VisiblePeak | null = null;
    for (const p of peaks) if (!top || p.elev > top.elev) top = p;
    this.highest = top?.index ?? -1;
    if (fit) this.fitVertical();
    this.invalidate();
  }

  /** Sun / season for the natural colours. */
  setLight(l: LightSpec): void {
    this.light = l;
    this.sky = new SkyModel(l);
    this.prepared = null;
    if (this.fine) this.fine.prep = null;
    this.invalidate();
  }

  /** Cast-shadow factors from the worker for result `rid` (the main cast or the zoom sector). */
  setShadows(rid: number, lit: Uint8Array): void {
    if (rid === this.rid && this.r && lit.length === this.r.dist.length) {
      this.lit = lit;
      this.prepared = null;
    } else if (this.fine && rid === this.fine.rid && lit.length === this.fine.r.dist.length) {
      this.fine.lit = lit;
      this.fine.prep = null;
      this.invalidate(null); // the cruise strip does not use the zoom sector
      return;
    } else return;
    this.invalidate();
  }

  /** A dense cast over part of the circle (see wantFine). */
  setFine(r: CastResult, rid: number): void {
    this.fine = { r, rid, prep: null, lit: null };
    this.invalidate(null);
  }

  get fineRid(): number | null {
    return this.fine?.rid ?? null;
  }

  /**
   * The sector to cast densely when the main cast's rays (0.1° apart) are more than ~1.5 px apart
   * on screen, or null when the current view is already sharp enough.
   */
  wantFine(): { az0: number; span: number; rays: number } | null {
    const r = this.r;
    if (!r) return null;
    const s = this.scale; // rad per css px
    if (TAU / r.rays < 1.5 * s) return null;
    const f = this.fine;
    if (f) {
      const fp = f.r.params;
      const spacing = (fp.span ?? TAU) / f.r.rays;
      const lo = wrapPi(this.view.az - this.view.fov / 2 - (fp.az0 ?? 0));
      const covers = lo >= 0 && lo + this.view.fov <= (fp.span ?? TAU);
      if (covers && spacing <= 1.3 * s) return null;
    }
    const span = Math.min(TAU, this.view.fov * 1.4);
    return { az0: norm(this.view.az - span / 2), span, rays: Math.min(4000, Math.ceil(span / s)) };
  }

  /** Render at reduced resolution until input has been idle for a moment. */
  poke(): void {
    this.interacting = true;
    clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      this.interacting = false;
      this.invalidate(null);
    }, 180);
  }

  setView(v: Partial<PanoView>, notify = true): void {
    this.view = this.clampView({ az: v.az ?? this.view.az, fov: v.fov ?? this.view.fov, top: v.top ?? this.view.top });
    this.invalidate();
    if (notify) {
      if (v.top !== undefined) this.userTilted = true;
      this.ev.onView(this.view);
    }
  }

  setMode(m: ColorMode): void {
    this.mode = m;
    this.prepared = null;
    if (this.fine) this.fine.prep = null;
    this.invalidate();
  }

  /** Centre the view on an azimuth (e.g. a peak clicked on the map). */
  lookAt(az: number): void {
    this.setView({ az });
  }

  get element(): HTMLCanvasElement {
    return this.canvas;
  }

  /** True while the cruise strip is shown (or being prepared). */
  get cruising(): boolean {
    return this.cruiseJob > 0;
  }

  /**
   * Render the whole circle at the current zoom and tilt into a strip, a slice at a time so the
   * page stays responsive (onProgress: 0–1). Then cruiseTo pans across it at full frame rate.
   * Resolves false when cancelled (endCruise, or the view changed meanwhile).
   */
  async beginCruise(onProgress: (f: number) => void): Promise<boolean> {
    if (!this.r) return false;
    clearTimeout(this.idleTimer);
    this.interacting = false;
    const job = (this.cruiseJob = ++this.cruiseSeq);
    this.strip = null;
    // full resolution, within what canvases allow everywhere (iOS: 16.7 Mpx, 16384 px a side)
    let sd = this.scale / this.dpr;
    const H0 = this.canvas.height;
    const f = Math.max(1, TAU / sd / 16384, Math.sqrt((TAU / sd) * H0 / 16e6));
    const SW = Math.ceil(TAU / (sd * f));
    sd = TAU / SW; // exactly one turn: column X looks at azimuth (X + 0.5)·sd
    const H = Math.max(1, Math.round((this.h * this.scale) / sd));
    const r = this.renderJob(SW, H, Math.PI, sd, this.view.top, false);
    for (let X = 0; X < SW; ) {
      const t = performance.now();
      while (X < SW && performance.now() - t < 20) {
        const X1 = Math.min(SW, X + 24);
        r.run(X, X1);
        X = X1;
      }
      onProgress(X / SW);
      await new Promise((res) => setTimeout(res, 0));
      if (this.cruiseJob !== job) return false;
    }
    const canvas = document.createElement("canvas");
    canvas.width = SW;
    canvas.height = H;
    canvas.getContext("2d")!.putImageData(r.img, 0, 0);
    this.strip = { canvas, sd, topY: r.topY, cssW: (SW * sd) / this.scale };
    this.hover = null;
    this.cruiseTo(this.view.az);
    return true;
  }

  /** Show the view centred on `az` from the cruise strip. */
  cruiseTo(az: number): void {
    const st = this.strip;
    if (!st) return;
    this.view = { ...this.view, az: norm(az) };
    // skyline heights for label placement, from the strip
    const left = (norm(this.view.az - this.view.fov / 2) / TAU) * st.cssW;
    const n = st.topY.length - 1;
    if (this.topY.length !== this.w + 1) this.topY = new Float32Array(this.w + 1);
    for (let x = 0; x <= this.w; x++) this.topY[x] = st.topY[Math.floor((left + x) % st.cssW) % n];
    this.layoutLabels();
    this.schedule();
  }

  /** Leave the cruise: back to the normal view, wherever the cruise got to. */
  endCruise(): void {
    if (!this.cruiseJob) return;
    this.cruiseJob = 0;
    this.strip = null;
    this.invalidate(null);
    this.ev.onView(this.view);
  }

  /** Put the highest skyline point in view a label band below the top edge. */
  fitVertical(): void {
    const r = this.r;
    if (!r) return;
    const s = this.scale;
    const cols = Math.max(2, Math.floor(this.w / 4));
    const hs = new Float32Array(cols + 1);
    for (let i = 0; i <= cols; i++) {
      const az = this.view.az + (i / cols - 0.5) * this.view.fov;
      hs[i] = r.horizon[rayIndex(norm(az), r.rays)];
    }
    hs.sort();
    // Percentiles, so one steep nearby slope at the edge of the view does not push the
    // distant skyline off the bottom of the panel.
    const maxH = hs[Math.floor(cols * 0.92)];
    const minH = hs[Math.floor(cols * 0.03)];
    // room for labels above the skyline; on a tall panel (portrait full screen) more sky, less foreground
    const band = Math.max(LABEL_BAND_PX, 0.3 * this.h);
    let top = maxH + band * s;
    // keep some foreground visible below the lowest part of the skyline
    const bottom = top - (this.h - COMPASS_PX) * s;
    if (minH - bottom < 40 * s) top = minH + 40 * s + (this.h - COMPASS_PX) * s;
    top = Math.max(top, maxH + LABEL_BAND_PX * s * 0.6);
    this.setView({ top }, false);
    this.userTilted = false;
  }

  /**
   * Keep a view sensible for the panel's shape: at most MAX_VSPAN from top to bottom (a tall,
   * narrow panel would otherwise look past straight down), and never below the nadir.
   */
  private clampView(v: PanoView): PanoView {
    const aspect = this.h / Math.max(1, this.w);
    const fov = Math.min(TAU, MAX_VSPAN / aspect, Math.max(4 * DEG, v.fov));
    const span = fov * aspect;
    return { az: norm(v.az), fov, top: Math.min(80 * DEG, Math.max(-40 * DEG, span - 85 * DEG, v.top)) };
  }

  private resize(): void {
    const rect = this.host.getBoundingClientRect();
    this.w = Math.max(1, Math.round(rect.width));
    this.h = Math.max(1, Math.round(rect.height));
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.canvas.style.width = `${this.w}px`;
    this.canvas.style.height = `${this.h}px`;
    this.view = this.clampView(this.view);
    this.invalidate("resize");
    if (this.r && !this.userTilted) this.fitVertical();
  }

  /**
   * The image needs rendering again. `cancel` says why, when the reason also makes the cruise
   * strip stale (null: it does not).
   */
  private invalidate(cancel: "change" | "resize" | null = "change"): void {
    this.dirty = true;
    if (cancel && this.cruiseJob) {
      this.cruiseJob = 0;
      this.strip = null;
      this.ev.onCruiseEnd?.(cancel);
    }
    this.schedule();
  }

  private schedule(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (this.dirty && !this.strip) {
        this.renderTerrain();
        this.dirty = false;
      }
      this.compose();
    });
  }

  // ---- rendering -------------------------------------------------------------------------

  private renderTerrain(): void {
    const q = this.interacting ? 0.5 : 1;
    const W = Math.max(1, Math.round(this.canvas.width * q));
    const H = Math.max(1, Math.round(this.canvas.height * q));
    const job = this.renderJob(W, H, this.view.az, this.scale / (this.dpr * q), this.view.top, true);
    job.run(0, W);
    this.terrain.width = W;
    this.terrain.height = H;
    this.terrain.getContext("2d")!.putImageData(job.img, 0, 0);
    this.topY = job.topY;
    this.layoutLabels();
  }

  /**
   * A W×H terrain image centred on azimuth `viewAz` at `sd` rad per pixel, with `top` the elevation
   * of its top edge. `run` fills a range of columns, so a large image (the cruise strip) can be
   * rendered a slice at a time. `topY` gets the highest terrain pixel per css column.
   */
  private renderJob(
    W: number,
    H: number,
    viewAz: number,
    sd: number,
    top: number,
    useFine: boolean,
  ): { img: ImageData; topY: Float32Array; run(X0: number, X1: number): void } {
    const img = new ImageData(W, H);
    const px = img.data;
    const toCss = sd / this.scale; // css px per render px
    const topY = new Float32Array(Math.ceil(W * toCss) + 1).fill(this.h);
    const natural = this.mode === "natural";
    const sky = this.sky;
    const r = this.r;
    if (r && !this.prepared) {
      this.prepared = natural ? prepareNatural(r, this.light, sky, this.lit) : prepareDistance(r, distanceColor);
    }
    const prep = this.prepared;
    // Hold the zoom sector back while it still lacks the shadows the full circle already has.
    const fine = useFine && this.fine && !(natural && this.light.realistic && this.lit && !this.fine.lit) ? this.fine : null;
    if (fine && !fine.prep) {
      fine.prep = natural ? prepareNatural(fine.r, this.light, sky, fine.lit) : prepareDistance(fine.r, distanceColor);
    }

    // Sky on a coarse lattice (it varies slowly), bilinear in between.
    const G = 8;
    const gw = Math.ceil(W / G) + 1;
    const gh = Math.ceil(H / G) + 1;
    const grid = new Float32Array(gw * gh * 3);
    const tmp = [0, 0, 0];
    const sk = [0, 0, 0];
    for (let gy = 0; gy < gh; gy++) {
      const el = top - gy * G * sd;
      for (let gx = 0; gx < gw; gx++) {
        sky.sky(norm(viewAz + (gx * G - W / 2) * sd), el, tmp);
        const o = (gy * gw + gx) * 3;
        grid[o] = tmp[0];
        grid[o + 1] = tmp[1];
        grid[o + 2] = tmp[2];
      }
    }
    // Sun disc (drawn into the sky only, so terrain hides it).
    const realistic = natural && sky.realistic;
    const sunR = Math.max(0.0047, 2.2 * sd);
    const dir = sky.key.dir;
    const sunCol = dir[0] > 0 ? [255, 214 + 41 * Math.min(1, dir[1] / dir[0]), 170 + 85 * Math.min(1, dir[2] / dir[0])] : [255, 220, 180];
    const night = realistic ? 1 - Math.min(1, Math.max(0, (sky.sunEl / DEG + 12) / 6)) : 0;

    const sunGlint = realistic && sky.sunEl > 0 ? Math.min(1, sky.sunEl / (2 * DEG)) * (1 - Math.min(1, Math.max(0, (sky.sunEl / DEG - 20) / 40))) : 0;

    const run = (X0: number, X1: number) => {
      for (let X = X0; X < X1; X++) {
        const az = norm(viewAz + (X + 0.5 - W / 2) * sd);
        let o0 = 0;
        let o1 = 0;
        let sinG = 0;
        let cosG = 1;
        // dense zoom sector where it covers this column, the full-circle cast elsewhere
        let R = r;
        let P = prep;
        let j = -1;
        if (fine?.prep) {
          const jf = rayOf(fine.r, az);
          if (jf >= 0) {
            R = fine.r;
            P = fine.prep;
            j = jf;
          }
        }
        const p = R?.params;
        if (R && p) {
          if (j < 0) j = rayOf(R, az);
          o0 = R.offsets[j];
          o1 = R.offsets[j + 1];
          const g = az - p.convergence;
          sinG = Math.sin(g);
          cosG = Math.cos(g);
        }
        const gxf = X / G;
        const gx0 = Math.min(gw - 2, Math.floor(gxf));
        const fx = gxf - gx0;
        const dAzSun = wrapPi(az - sky.sunAz);
        const nearSunCol = realistic && Math.abs(dAzSun) < sunR * 3 + 0.02;
        let k = o1 - 1;
        let inTerrain = false;
        const curv = p ? curvatureCoef(p.k) : 0;
        const hz = R && o1 > o0 ? R.angle[o1 - 1] : -Infinity; // skyline angle of this column
        const half = sd / 2;
        // sky colour of row Y (lattice, sun disc, stars) into `out`
        const skyPx = (Y: number, a: number, out: number[]) => {
          const gyf = Y / G;
          const gy0 = Math.min(gh - 2, Math.floor(gyf));
          const fy = gyf - gy0;
          const b0 = (gy0 * gw + gx0) * 3;
          const b1 = b0 + gw * 3;
          for (let c = 0; c < 3; c++) {
            const top0 = grid[b0 + c] + (grid[b0 + 3 + c] - grid[b0 + c]) * fx;
            const bot0 = grid[b1 + c] + (grid[b1 + 3 + c] - grid[b1 + c]) * fx;
            out[c] = top0 + (bot0 - top0) * fy;
          }
          if (nearSunCol) {
            const ang = sky.sunAngle(az, a);
            if (ang < sunR * 1.6) {
              const t = Math.min(1, Math.max(0, (sunR * 1.6 - ang) / (sunR * 0.6)));
              for (let c = 0; c < 3; c++) out[c] += (sunCol[c] - out[c]) * t;
            }
          }
          if (night > 0 && a > 0) {
            // stars: fixed to the sky grid, fainter near the horizon
            const hv = hash2(Math.floor(az / 0.0021), Math.floor(a / 0.0021) + 7777);
            if (hv < 0.0025) {
              const b = night * (0.4 + 0.6 * (hv / 0.0025)) * Math.min(1, a / 0.1) * 200;
              out[0] += b;
              out[1] += b;
              out[2] += b * 0.95;
            }
          }
        };
        // Neighbouring ground samples j < j+1 on this ray belong to one continuous surface.
        const contiguous = (j: number) => !!R && !!p && R.dist[j + 1] - R.dist[j] <= stepAt(R.dist[j + 1], p) * 1.6;
        const skyEdge = natural ? 0.9 : 0.62;
        for (let Y = 0; Y < H; Y++) {
          const i = (Y * W + X) * 4;
          const a = top - (Y + 0.5) * sd;
          if (!R || !P || k < o0 || a > hz) {
            skyPx(Y, a, sk);
            // anti-aliasing: the skyline cuts through the lower part of this pixel
            if (R && P && a - half < hz) {
              const cov = (hz - (a - half)) / sd;
              const o = (o1 - 1) * 3;
              for (let c = 0; c < 3; c++) sk[c] += (P.rgb[o + c] * skyEdge - sk[c]) * cov;
            }
            px[i] = sk[0];
            px[i + 1] = sk[1];
            px[i + 2] = sk[2];
            px[i + 3] = 255;
            continue;
          }
          const prev = k;
          while (k > o0 && R.angle[k - 1] >= a) k--;
          const d = R.dist[k];
          const o = k * 3;
          let cr = P.rgb[o];
          let cg = P.rgb[o + 1];
          let cb = P.rgb[o + 2];
          const cls = P.cls[k];
          // Where the pixel falls between this sample and the one below it (t: 0 at the lower
          // sample, 1 at this one), and the ground distance there.
          let dp = d;
          let gxp = R.gx[k];
          let gyp = R.gy[k];
          const below = k > o0 && contiguous(k - 1);
          if (p) {
            if (k > o0) {
              const a0 = R.angle[k - 1];
              const t = R.angle[k] > a0 ? (a - a0) / (R.angle[k] - a0) : 1;
              if (below) {
                // contiguous ground: blend the two samples so nearby slopes shade smoothly
                const q = (k - 1) * 3;
                cr = P.rgb[q] + (cr - P.rgb[q]) * t;
                cg = P.rgb[q + 1] + (cg - P.rgb[q + 1]) * t;
                cb = P.rgb[q + 2] + (cb - P.rgb[q + 2]) * t;
                dp = R.dist[k - 1] + (d - R.dist[k - 1]) * t;
                gxp = R.gx[k - 1] + (gxp - R.gx[k - 1]) * t;
                gyp = R.gy[k - 1] + (gyp - R.gy[k - 1]) * t;
              } else dp = d + (t - 0.5) * stepAt(d, p);
            } else if (a < R.angle[k]) {
              // below the first sample: the ground at the observer's feet, a straight slope from the
              // foot point up to that sample (flat ground reduces to eye / tan(-a)); a single texture
              // point here would smear into vertical stripes on a slope rising before the viewer
              const slope = (R.elev[k] - R.ground) / d;
              const den = slope - Math.tan(a);
              dp = den > 0 ? Math.min(d, Math.max(0.5, (R.h0 - R.ground) / den)) : d;
            }
          }
          if (cls !== 255 && p) {
            const wx = p.x + dp * sinG;
            const wy = p.y + dp * cosG;
            const trn = P.tr[k] / 255;
            // At a land-cover boundary the texture picks one of the two classes by world-anchored
            // noise: a ragged, natural edge rather than a staircase along rays and samples.
            let tc = cls;
            const mx = P.mix[k];
            if (mx > 0) {
              const ns = Math.max(3, sd * dp * 2.5);
              if (vnoise(wx / ns + 0.37, wy / ns) * 300 - 22 < mx) tc = P.cls2[k];
            }
            const wz = R.h0 + dp * Math.tan(a) + curv * dp * dp;
            const m = 1 + (surfaceTexture(tc, wx, wy, wz, gxp, gyp, sd * dp) - 1) * trn;
            cr *= m;
            cg *= m;
            cb *= m;
            if (tc === COVER.farm && dp < 40000) {
              const tint = farmTint(wx, wy);
              const w = 0.7 * trn * Math.min(1, 15 / (sd * dp)); // parcels fade once smaller than a pixel
              if (tint === 1) {
                cr += (cr * 0.86 - cr) * w;
                cg += (cg * 0.9 - cg) * w;
                cb += (cb * 1.12 - cb) * w;
              } else if (tint === 2) {
                const grey = (cr + cg + cb) / 3 + 10;
                cr += (grey - cr) * w * 0.8;
                cg += (grey - cg) * w * 0.8;
                cb += (grey - cb) * w * 0.8;
              }
            } else if (tc === COVER.water && sunGlint > 0) {
              // glitter path under the sun
              const g = Math.exp(-((dAzSun / (0.035 + 0.6 * Math.max(0, -a))) ** 2));
              if (g > 0.02) {
                const sparkle = hash2(Math.floor(wx / 6), Math.floor(wy / 3)) > 0.55 ? 1 : 0.35;
                const s = g * sunGlint * sparkle * trn;
                cr += (255 - cr) * s;
                cg += (240 - cg) * s;
                cb += (215 - cb) * s;
              }
            }
          }
          let shade = 1;
          if (!inTerrain) {
            inTerrain = true;
            shade = skyEdge; // skyline
            const cx = Math.floor(X * toCss);
            if (Y * toCss < topY[cx]) topY[cx] = Y * toCss;
          } else if (k !== prev && R.dist[prev] > d * 1.25 + 150) {
            shade = natural ? 0.86 : 0.68; // top edge of a nearer ridge in front of a farther one
          }
          cr *= shade;
          cg *= shade;
          cb *= shade;
          // Anti-aliasing: the pixel spans angles a ± half. Where the band of this sample ends inside
          // it at an edge (skyline, or a ridge in front of farther ground), mix in what lies beyond.
          const up = a + half - R.angle[k];
          if (up > 0) {
            const cov = up / sd;
            if (k === o1 - 1) {
              skyPx(Y, a, sk);
              cr += (sk[0] - cr) * cov;
              cg += (sk[1] - cg) * cov;
              cb += (sk[2] - cb) * cov;
            } else if (!contiguous(k)) {
              const q = (k + 1) * 3;
              cr += (P.rgb[q] - cr) * cov;
              cg += (P.rgb[q + 1] - cg) * cov;
              cb += (P.rgb[q + 2] - cb) * cov;
            }
          }
          if (k > o0 && !below) {
            const dn = R.angle[k - 1] - (a - half);
            if (dn > 0) {
              const cov = dn / sd;
              const q = (k - 1) * 3;
              cr += (P.rgb[q] * 0.86 - cr) * cov;
              cg += (P.rgb[q + 1] * 0.86 - cg) * cov;
              cb += (P.rgb[q + 2] * 0.86 - cb) * cov;
            }
          }
          px[i] = cr;
          px[i + 1] = cg;
          px[i + 2] = cb;
          px[i + 3] = 255;
        }
      }
    };
    return { img, topY, run };
  }

  private toScreen(az: number, elev: number): [number, number] {
    const s = this.scale;
    return [this.w / 2 + wrapPi(az - this.view.az) / s, (this.view.top - elev) / s];
  }

  private layoutLabels(): void {
    const d = this.data;
    if (!d || !this.r) {
      this.placed = [];
      this.ev.onLabels(this.placed);
      return;
    }
    const cands: LabelCandidate[] = [];
    const half = this.view.fov / 2;
    for (const p of this.peaks) {
      if (Math.abs(wrapPi(p.az - this.view.az)) > half) continue;
      const [x, y] = this.toScreen(p.az, p.elev);
      if (y < 0 || y > this.h - COMPASS_PX) continue;
      cands.push({
        index: p.index,
        name: d.name[p.index],
        ele: d.ele[p.index],
        x,
        y,
        onSkyline: p.onSkyline,
        dist: p.dist,
        tier: this.tierOf(p.index),
      });
    }
    const topY = this.topY;
    const terrainTop = (x0: number, x1: number) => {
      let m = this.h;
      for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(this.w, Math.ceil(x1)); x++) m = Math.min(m, topY[x]);
      return m;
    };
    this.placed = placeLabels(cands, terrainTop);
    this.ev.onLabels(this.placed);
  }

  private compose(): void {
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = true;
    const st = this.strip;
    if (st) {
      // the visible window of the strip, wrapping round north
      const SW = st.canvas.width;
      const SH = st.canvas.height;
      const x0 = norm(this.view.az - this.view.fov / 2) / st.sd;
      const vw = Math.min(SW, this.view.fov / st.sd);
      const k = this.canvas.width / vw;
      const w1 = Math.min(vw, SW - x0);
      ctx.drawImage(st.canvas, x0, 0, w1, SH, 0, 0, w1 * k, this.canvas.height);
      if (w1 < vw) ctx.drawImage(st.canvas, 0, 0, vw - w1, SH, Math.floor(w1 * k), 0, this.canvas.width - Math.floor(w1 * k), this.canvas.height);
    } else ctx.drawImage(this.terrain, 0, 0, this.canvas.width, this.canvas.height);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.drawHorizonLine(ctx);
    this.drawLabels(ctx);
    this.drawCompass(ctx);
    this.drawHover(ctx);
  }

  private drawHorizonLine(ctx: CanvasRenderingContext2D): void {
    const y = this.view.top / this.scale;
    if (y < 0 || y > this.h) return;
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,0.35)";
    ctx.setLineDash([4, 6]);
    ctx.beginPath();
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(this.w, y + 0.5);
    ctx.stroke();
    ctx.restore();
  }

  private drawLabels(ctx: CanvasRenderingContext2D): void {
    const hoverIdx = this.hoveredLabel()?.index;
    ctx.save();
    ctx.font = `500 13px "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const l of this.placed) {
      const hot = l.index === hoverIdx;
      const tier = l.tier ?? 3;
      const badge = TIER_BADGE[tier];
      ctx.strokeStyle = hot ? "rgba(20,30,40,0.95)" : "rgba(20,30,40,0.55)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(l.x + 0.5, l.bottom + 2);
      ctx.lineTo(l.x + 0.5, l.y - (badge ? 4 : 2));
      ctx.stroke();
      if (badge) {
        // listed / highest peaks: a small triangle on the summit
        ctx.fillStyle = hot ? "#c0392b" : badge.bg;
        ctx.strokeStyle = "rgba(255,255,255,0.9)";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(l.x, l.y - 4.5);
        ctx.lineTo(l.x + 4, l.y + 2.5);
        ctx.lineTo(l.x - 4, l.y + 2.5);
        ctx.closePath();
        ctx.stroke();
        ctx.fill();
        // and a badge above the name
        const by = l.top + 7;
        ctx.fillStyle = badge.bg;
        ctx.beginPath();
        ctx.roundRect(l.x - 7, by - 7, 14, 14, tier === 0 ? 7 : 3);
        ctx.fill();
        ctx.fillStyle = badge.fg;
        ctx.font = `700 10px "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", system-ui, sans-serif`;
        ctx.fillText(badge.text, l.x, by + 0.5);
      } else {
        ctx.fillStyle = hot ? "#c0392b" : "#1d2b36";
        ctx.beginPath();
        ctx.arc(l.x, l.y, hot ? 3 : 2, 0, TAU);
        ctx.fill();
      }
      ctx.font = `${badge ? 700 : 500} 13px "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", system-ui, sans-serif`;
      const chars = [...l.name];
      const y0 = l.top + 7 + (badge ? 14 : 0);
      for (let i = 0; i < chars.length; i++) {
        const cy = y0 + i * 14;
        ctx.lineWidth = 3;
        ctx.strokeStyle = "rgba(255,255,255,0.85)";
        ctx.strokeText(chars[i], l.x, cy);
        ctx.fillStyle = hot ? "#c0392b" : badge ? badge.ink : "#14212b";
        ctx.fillText(chars[i], l.x, cy);
      }
    }
    ctx.restore();
  }

  private drawCompass(ctx: CanvasRenderingContext2D): void {
    const s = this.scale;
    const y0 = this.h - COMPASS_PX;
    ctx.save();
    ctx.fillStyle = "rgba(14,22,30,0.62)";
    ctx.fillRect(0, y0, this.w, COMPASS_PX);
    const degPx = DEG / s;
    const step = [1, 2, 5, 10, 15, 30, 45, 90].find((d) => d * degPx >= 46) ?? 90;
    const minor = step >= 10 ? step / 5 : step / 2;
    const a0 = (this.view.az - this.view.fov / 2) / DEG;
    const a1 = (this.view.az + this.view.fov / 2) / DEG;
    ctx.strokeStyle = "rgba(255,255,255,0.45)";
    ctx.fillStyle = "#e8eef3";
    ctx.font = `12px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let a = Math.ceil(a0 / minor) * minor; a <= a1; a += minor) {
      const x = this.w / 2 + ((a * DEG - this.view.az) / s);
      const major = Math.abs(a / step - Math.round(a / step)) < 1e-6;
      ctx.beginPath();
      ctx.moveTo(x + 0.5, y0);
      ctx.lineTo(x + 0.5, y0 + (major ? 6 : 3));
      ctx.stroke();
      if (major) {
        const deg = ((Math.round(a) % 360) + 360) % 360;
        const card = deg % 45 === 0 ? CARDINAL[deg / 45] : null;
        ctx.font = card ? `600 12px system-ui, sans-serif` : `12px system-ui, sans-serif`;
        ctx.fillText(card ?? `${deg}°`, x, y0 + 15);
      }
    }
    ctx.restore();
  }

  private hoveredLabel(): PlacedLabel | null {
    const h = this.hover;
    if (!h) return null;
    for (const l of this.placed) {
      if (Math.abs(h.x - l.x) <= 8 && h.y >= l.top - 2 && h.y <= l.y + 4) return l;
    }
    return null;
  }

  private drawHover(ctx: CanvasRenderingContext2D): void {
    const h = this.hover;
    if (!h || h.y > this.h - COMPASS_PX) return;
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,0.6)";
    ctx.beginPath();
    ctx.moveTo(h.x + 0.5, 0);
    ctx.lineTo(h.x + 0.5, this.h - COMPASS_PX);
    ctx.stroke();
    ctx.restore();
  }

  // ---- input -----------------------------------------------------------------------------

  /** Hover info for a css-pixel position. */
  private info(x: number, y: number): HoverInfo | null {
    const r = this.r;
    if (!r || y > this.h - COMPASS_PX) return null;
    const s = this.scale;
    const az = norm(this.view.az + (x - this.w / 2) * s);
    const elev = this.view.top - y * s;
    const jf = this.fine ? rayOf(this.fine.r, az) : -1;
    const src = jf >= 0 ? this.fine!.r : r;
    const j = jf >= 0 ? jf : rayIndex(az, r.rays);
    const i = sampleAtAngle(src, j, elev);
    const ground = i >= 0 ? samplePoint(src, j, i) : null;
    const l = this.hoveredLabel();
    const vp = l ? this.peaks.find((p) => p.index === l.index) : undefined;
    const peak =
      l && vp && this.data ? { index: l.index, name: l.name, ele: this.data.ele[l.index], dist: l.dist, elev: vp.elev } : null;
    const cover = i >= 0 && src.cover ? src.cover[i * 3] : 0;
    return { az, elev, ground, cover, peak };
  }

  private bindInput(): void {
    const c = this.canvas;
    const pointers = new Map<number, { x: number; y: number }>();
    let drag: { x: number; y: number; az: number; top: number; moved: boolean } | null = null;
    let pinch: { d: number; fov: number } | null = null;
    const local = (e: PointerEvent | WheelEvent) => {
      const b = c.getBoundingClientRect();
      return { x: e.clientX - b.left, y: e.clientY - b.top };
    };

    c.addEventListener("pointerdown", (e) => {
      c.setPointerCapture(e.pointerId);
      this.poke();
      const p = local(e);
      pointers.set(e.pointerId, p);
      if (pointers.size === 1) drag = { ...p, az: this.view.az, top: this.view.top, moved: false };
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), fov: this.view.fov };
        drag = null;
      }
    });
    c.addEventListener("pointermove", (e) => {
      const p = local(e);
      if (pointers.has(e.pointerId)) pointers.set(e.pointerId, p);
      if (pointers.size > 0) this.poke();
      if (pinch && pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        this.setView({ fov: (pinch.fov * pinch.d) / Math.max(10, d) });
        return;
      }
      if (drag) {
        const s = this.scale;
        if (Math.abs(p.x - drag.x) + Math.abs(p.y - drag.y) > 3) drag.moved = true;
        this.setView({ az: drag.az - (p.x - drag.x) * s, top: drag.top + (p.y - drag.y) * s });
      }
      this.hover = !this.strip && (e.pointerType === "mouse" || drag) ? p : null;
      this.ev.onHover(this.info(p.x, p.y));
      this.schedule();
    });
    const end = (e: PointerEvent) => {
      const wasClick = drag && !drag.moved;
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
      if (pointers.size === 0) {
        if (wasClick) {
          const p = local(e);
          this.hover = p;
          const l = this.hoveredLabel();
          if (l) this.ev.onPeakClick(l.index);
          this.ev.onHover(this.info(p.x, p.y));
          this.schedule();
        }
        drag = null;
      }
    };
    c.addEventListener("pointerup", end);
    c.addEventListener("pointercancel", end);
    c.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "mouse" && !drag) {
        this.hover = null;
        this.ev.onHover(null);
        this.schedule();
      }
    });
    c.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        this.poke();
        const p = local(e);
        const s = this.scale;
        const azAt = this.view.az + (p.x - this.w / 2) * s;
        const elAt = this.view.top - p.y * s;
        const f = Math.exp(e.deltaY * 0.0015);
        const fov = Math.min(TAU, Math.max(4 * DEG, this.view.fov * f));
        const s2 = fov / this.w;
        this.setView({ fov, az: azAt - (p.x - this.w / 2) * s2, top: elAt + p.y * s2 });
      },
      { passive: false },
    );
    c.addEventListener("keydown", (e) => {
      const s = this.scale * 40;
      const k: Record<string, () => void> = {
        ArrowLeft: () => this.setView({ az: this.view.az - s }),
        ArrowRight: () => this.setView({ az: this.view.az + s }),
        ArrowUp: () => this.setView({ top: this.view.top + s }),
        ArrowDown: () => this.setView({ top: this.view.top - s }),
        "+": () => this.setView({ fov: this.view.fov / 1.25 }),
        "-": () => this.setView({ fov: this.view.fov * 1.25 }),
      };
      if (k[e.key]) {
        e.preventDefault();
        this.poke();
        k[e.key]();
      }
    });
  }
}
