// Cruise: the panorama turns a full circle on its own, optionally recorded as a video.
// The panorama renders the whole circle once (Panorama.beginCruise) and then pans across that
// strip, so the turn runs at the display's frame rate however detailed the terrain is.

import type { Panorama } from "./panorama";

const TAU = 2 * Math.PI;

export type CruiseState =
  | { kind: "off" }
  /** rendering the strip (progress 0–1) */
  | { kind: "preparing"; record: boolean; progress: number }
  /** turning; when recording, progress is the part of the turn done */
  | { kind: "running"; record: boolean; progress: number };

export interface CruiseEvents {
  onState(s: CruiseState): void;
  /** a finished recording of one full turn */
  onVideo(blob: Blob, ext: string): void;
  /** every frame while turning, with the azimuth shown (rad) */
  onFrame(az: number): void;
}

/** Seconds per full turn. */
export const CRUISE_SPEEDS = { slow: 72, normal: 40, fast: 20 } as const;
export type CruiseSpeed = keyof typeof CRUISE_SPEEDS;

/** The best video format this browser can record a canvas to, or null when it cannot. */
export function videoFormat(): { mime: string; ext: string } | null {
  if (typeof MediaRecorder === "undefined" || typeof HTMLCanvasElement.prototype.captureStream !== "function") return null;
  const options: [string, string][] = [
    ["video/mp4;codecs=avc1.640028", "mp4"], // plays everywhere, phones and messaging apps included
    ["video/mp4", "mp4"],
    ["video/webm;codecs=vp9", "webm"],
    ["video/webm;codecs=vp8", "webm"],
    ["video/webm", "webm"],
  ];
  for (const [mime, ext] of options) if (MediaRecorder.isTypeSupported(mime)) return { mime, ext };
  return null;
}

export class Cruise {
  state: CruiseState = { kind: "off" };
  /** seconds per turn (may change while turning) */
  period: number = CRUISE_SPEEDS.normal;
  /** +1 clockwise (east from north), -1 anticlockwise */
  dir = 1;
  private run = 0;
  private raf = 0;
  private recorder: { mr: MediaRecorder; stream: MediaStream; chunks: Blob[]; ext: string } | null = null;

  constructor(
    private pano: Panorama,
    private ev: CruiseEvents,
  ) {}

  get active(): boolean {
    return this.state.kind !== "off";
  }

  /** Start turning; with `record`, one full turn is recorded and the cruise then stops. */
  async start(record: boolean): Promise<void> {
    this.halt();
    const run = ++this.run;
    const fmt = record ? videoFormat() : null;
    if (record && !fmt) throw new Error("這個瀏覽器不支援錄影");
    this.set({ kind: "preparing", record, progress: 0 });
    const ok = await this.pano.beginCruise((progress) => {
      if (run === this.run) this.set({ kind: "preparing", record, progress });
    });
    if (run !== this.run) return;
    if (!ok) {
      this.set({ kind: "off" });
      return;
    }
    if (fmt) {
      const stream = this.pano.element.captureStream(30);
      const mr = new MediaRecorder(stream, { mimeType: fmt.mime, videoBitsPerSecond: 12_000_000 });
      const rec = { mr, stream, chunks: [] as Blob[], ext: fmt.ext };
      mr.ondataavailable = (e) => {
        if (e.data.size) rec.chunks.push(e.data);
      };
      mr.start(1000);
      this.recorder = rec;
    }
    const az0 = this.pano.view.az;
    let phase = 0;
    let last = -1;
    let doneAt = -1;
    const step = (t: number) => {
      if (run !== this.run) return;
      // capped steps: a stalled frame (or a hidden tab) slows the turn instead of jumping it
      if (last >= 0) phase += Math.min(0.1, (t - last) / 1000) / this.period;
      last = t;
      if (record && phase >= 1) {
        // the last frame faces where the turn began; hold it a moment so the video ends cleanly
        this.pano.cruiseTo(az0 + this.dir * TAU);
        if (doneAt < 0) doneAt = t;
        if (t - doneAt > 400) {
          this.finishRecording(true);
          this.stop();
          return;
        }
      } else {
        const az = az0 + this.dir * phase * TAU;
        this.pano.cruiseTo(az);
        this.ev.onFrame(az);
        this.set({ kind: "running", record, progress: record ? phase : 0 });
      }
      this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  }

  /** Stop where the turn got to (a recording in progress is discarded). */
  stop(): void {
    if (!this.active) return;
    this.halt();
    this.pano.endCruise();
    this.set({ kind: "off" });
  }

  /** The panorama dropped the cruise strip (it was resized or its content changed). */
  interrupted(): void {
    if (!this.active) return;
    this.halt();
    this.set({ kind: "off" });
  }

  private halt(): void {
    this.run++;
    cancelAnimationFrame(this.raf);
    this.finishRecording(false);
  }

  private finishRecording(save: boolean): void {
    const rec = this.recorder;
    if (!rec) return;
    this.recorder = null;
    rec.mr.onstop = () => {
      for (const t of rec.stream.getTracks()) t.stop();
      if (save && rec.chunks.length) this.ev.onVideo(new Blob(rec.chunks, { type: rec.mr.mimeType.split(";")[0] }), rec.ext);
    };
    if (rec.mr.state !== "inactive") rec.mr.stop();
    else rec.mr.onstop(new Event("stop"));
  }

  private set(s: CruiseState): void {
    const prev = this.state;
    this.state = s;
    // progress updates every frame; only tell about whole-percent changes
    if (prev.kind === s.kind && "progress" in prev && "progress" in s && Math.floor(prev.progress * 100) === Math.floor(s.progress * 100)) return;
    this.ev.onState(s);
  }
}
