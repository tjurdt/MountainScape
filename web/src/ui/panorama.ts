// Panorama view: renders a CastResult as an equirectangular image with peak labels.

import { distanceColor, naturalColor, RGB, SKY_HORIZON, SKY_TOP } from "../view/palette";
import { CastResult, rayIndex, sampleAtAngle, VisiblePeak } from "../view/raycast";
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
  peak: { index: number; name: string; ele: number; dist: number } | null;
}

export interface PanoramaEvents {
  onHover(info: HoverInfo | null): void;
  onView(view: PanoView): void;
  onPeakClick(index: number): void;
  onLabels(placed: PlacedLabel[]): void;
}

const LABEL_BAND_PX = 120;
const COMPASS_PX = 24;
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

  /** True once the user has moved the view up/down since the last automatic fit. */
  userTilted = false;

  setPeaksData(d: PeaksData): void {
    this.data = d;
  }

  setResult(r: CastResult, peaks: VisiblePeak[], fit: boolean): void {
    this.r = r;
    this.peaks = peaks;
    if (fit) this.fitVertical();
    this.invalidate();
  }

  setView(v: Partial<PanoView>, notify = true): void {
    const fov = Math.min(TAU, Math.max(4 * DEG, v.fov ?? this.view.fov));
    this.view = { az: norm(v.az ?? this.view.az), fov, top: Math.min(80 * DEG, Math.max(-40 * DEG, v.top ?? this.view.top)) };
    this.invalidate();
    if (notify) {
      if (v.top !== undefined) this.userTilted = true;
      this.ev.onView(this.view);
    }
  }

  setMode(m: ColorMode): void {
    this.mode = m;
    this.invalidate();
  }

  /** Centre the view on an azimuth (e.g. a peak clicked on the map). */
  lookAt(az: number): void {
    this.setView({ az });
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
    let top = maxH + LABEL_BAND_PX * s;
    // keep some foreground visible below the lowest part of the skyline
    const bottom = top - (this.h - COMPASS_PX) * s;
    if (minH - bottom < 40 * s) top = minH + 40 * s + (this.h - COMPASS_PX) * s;
    top = Math.max(top, maxH + LABEL_BAND_PX * s * 0.6);
    this.setView({ top }, false);
    this.userTilted = false;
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
    this.invalidate();
  }

  private invalidate(): void {
    this.dirty = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (this.dirty) {
        this.renderTerrain();
        this.dirty = false;
      }
      this.compose();
    });
  }

  // ---- rendering -------------------------------------------------------------------------

  private renderTerrain(): void {
    const W = this.canvas.width;
    const H = this.canvas.height;
    this.terrain.width = W;
    this.terrain.height = H;
    const tctx = this.terrain.getContext("2d")!;
    const img = tctx.createImageData(W, H);
    const px = img.data;
    const sd = this.scale / this.dpr; // rad per device pixel
    const top = this.view.top;
    this.topY = new Float32Array(this.w + 1).fill(this.h);

    // sky colour per row
    const sky: RGB[] = new Array(H);
    for (let Y = 0; Y < H; Y++) {
      const a = top - (Y + 0.5) * sd;
      const t = Math.min(1, Math.max(0, a / (25 * DEG)));
      sky[Y] = [
        SKY_HORIZON[0] + (SKY_TOP[0] - SKY_HORIZON[0]) * t,
        SKY_HORIZON[1] + (SKY_TOP[1] - SKY_HORIZON[1]) * t,
        SKY_HORIZON[2] + (SKY_TOP[2] - SKY_HORIZON[2]) * t,
      ];
    }
    const r = this.r;
    const color = this.mode === "natural" ? naturalColor : distanceColor;
    // colour cache by quantised distance (log scale)
    const cache = new Map<number, RGB>();
    const colOf = (d: number): RGB => {
      const key = Math.round(Math.log(Math.max(d, 20)) * 60);
      let c = cache.get(key);
      if (!c) {
        c = color(Math.exp(key / 60));
        cache.set(key, c);
      }
      return c;
    };

    for (let X = 0; X < W; X++) {
      const az = norm(this.view.az + (X + 0.5 - W / 2) * sd);
      let o0 = 0;
      let o1 = 0;
      if (r) {
        const j = rayIndex(az, r.rays);
        o0 = r.offsets[j];
        o1 = r.offsets[j + 1];
      }
      let k = o1 - 1;
      let inTerrain = false;
      for (let Y = 0; Y < H; Y++) {
        const i = (Y * W + X) * 4;
        const a = top - (Y + 0.5) * sd;
        if (!r || k < o0 || a > r.angle[o1 - 1]) {
          const c = sky[Y];
          px[i] = c[0];
          px[i + 1] = c[1];
          px[i + 2] = c[2];
          px[i + 3] = 255;
          continue;
        }
        const prev = k;
        while (k > o0 && r.angle[k - 1] >= a) k--;
        const d = r.dist[k];
        let c = colOf(d);
        let shade = 1;
        if (!inTerrain) {
          inTerrain = true;
          shade = 0.62; // skyline
          const cx = Math.floor(X / this.dpr);
          if (Y / this.dpr < this.topY[cx]) this.topY[cx] = Y / this.dpr;
        } else if (k !== prev && r.dist[prev] > d * 1.25 + 150) {
          shade = 0.68; // top edge of a nearer ridge in front of a farther one
        }
        if (shade !== 1) c = [c[0] * shade, c[1] * shade, c[2] * shade];
        px[i] = c[0];
        px[i + 1] = c[1];
        px[i + 2] = c[2];
        px[i + 3] = 255;
      }
    }
    tctx.putImageData(img, 0, 0);
    this.layoutLabels();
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
      cands.push({ index: p.index, name: d.name[p.index], ele: d.ele[p.index], x, y, onSkyline: p.onSkyline, dist: p.dist });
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
    ctx.drawImage(this.terrain, 0, 0);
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
      ctx.strokeStyle = hot ? "rgba(20,30,40,0.95)" : "rgba(20,30,40,0.55)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(l.x + 0.5, l.bottom + 2);
      ctx.lineTo(l.x + 0.5, l.y - 2);
      ctx.stroke();
      ctx.fillStyle = hot ? "#c0392b" : "#1d2b36";
      ctx.beginPath();
      ctx.arc(l.x, l.y, hot ? 3 : 2, 0, TAU);
      ctx.fill();
      const chars = [...l.name];
      for (let i = 0; i < chars.length; i++) {
        const cy = l.top + 7 + i * 14;
        ctx.lineWidth = 3;
        ctx.strokeStyle = "rgba(255,255,255,0.85)";
        ctx.strokeText(chars[i], l.x, cy);
        ctx.fillStyle = hot ? "#c0392b" : "#14212b";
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
    const j = rayIndex(az, r.rays);
    const i = sampleAtAngle(r, j, elev);
    const ground = i >= 0 ? samplePoint(r, j, i) : null;
    const l = this.hoveredLabel();
    const peak =
      l && this.data ? { index: l.index, name: l.name, ele: this.data.ele[l.index], dist: l.dist } : null;
    return { az, elev, ground, peak };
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
      this.hover = e.pointerType === "mouse" || drag ? p : null;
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
        k[e.key]();
      }
    });
  }
}
