import "./styles.css";
import { MapView } from "./ui/map";
import { Panorama, PanoView } from "./ui/panorama";
import { pointAt, toCastResult } from "./ui/result";
import { Cruise, CRUISE_SPEEDS, CruiseSpeed, CruiseState, videoFormat } from "./ui/cruise";
import { searchPeaks, SearchHit } from "./ui/search";
import { AppState, DEFAULT_STATE, formatHash, LightTime, parseClock, parseHash } from "./ui/state";
import { DIST_STOPS } from "./view/palette";
import { sunPosition, sunTimes, taiwanTime, toTaiwanParts } from "./view/sun";
import type { CastResult, VisiblePeak } from "./view/raycast";
import type { FromWorker, PeaksData, ResultMsg } from "./worker/protocol";

const DEG = Math.PI / 180;
const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

const status = $<HTMLSpanElement>("#status");
const tip = $<HTMLDivElement>("#tip");
const eyeInput = $<HTMLInputElement>("#eye");
const q = $<HTMLInputElement>("#q");
const suggest = $<HTMLUListElement>("#suggest");

/** WorldCover classes, as named in the ground tooltip */
const COVER_NAMES = ["", "森林", "灌叢", "草地", "農地", "建地", "裸露地", "冰雪", "水域", "濕地", "紅樹林", "苔原"];

let state: AppState = parseHash(location.hash) ?? { ...DEFAULT_STATE };
let peaksData: PeaksData | null = null;
let current: { r: CastResult; msg: ResultMsg } | null = null;
let visible: VisiblePeak[] = [];
let reqId = 0;
let fittedFor = -1;
let shadowSeq = 0;
let shadowBusy = false;
const shadowPending = new Set<number>(); // result ids (full circle and zoom sector) needing shadows
const shadowSun = new Map<number, string>(); // result id -> sun position its shadows were asked for
let fineSeq = 0;
let fineBase = -1; // base rid of the zoom-sector cast in flight
let fineTimer = 0;

// ---- worker ---------------------------------------------------------------------------------

const worker = new Worker(new URL("./worker/worker.ts", import.meta.url), { type: "module" });
const tileWaiters = new Map<number, (px: Uint8ClampedArray | null) => void>();
let tileSeq = 0;

worker.onmessage = (ev: MessageEvent<FromWorker>) => {
  const m = ev.data;
  switch (m.type) {
    case "progress":
      if (m.id !== reqId) return;
      if (m.stage === "tiles" && m.total > 0) setLoadbar(m.done / m.total);
      status.textContent =
        m.stage === "tiles"
          ? `${m.preview ? "載入地形" : "載入細部地形"} ${m.done}/${m.total}`
          : m.preview
            ? "計算中…"
            : "細部計算中…";
      status.dataset.busy = "1";
      break;
    case "result":
      if (m.fine) {
        onFine(m);
        return;
      }
      if (m.id !== reqId) return;
      onResult(m);
      break;
    case "tile":
      tileWaiters.get(m.id)?.(m.pixels);
      tileWaiters.delete(m.id);
      break;
    case "error":
      status.textContent = `發生錯誤：${m.message}`;
      delete status.dataset.busy;
      console.error(m.message);
      break;
    case "shadow":
      shadowBusy = false;
      if (import.meta.env.DEV) console.debug(`shadows: ${m.ms.toFixed(0)} ms, ${m.lit?.length ?? 0} samples`);
      if (m.lit) pano.setShadows(m.rid, m.lit);
      if (m.lit && current && m.rid === current.msg.rid && !current.msg.preview && status.dataset.shadow) {
        delete status.dataset.shadow;
        delete status.dataset.busy;
        status.textContent = status.dataset.done ?? "";
        settled();
      }
      pumpShadows();
      break;
    case "ready":
      break;
  }
};
worker.postMessage({ type: "init", base: import.meta.env.BASE_URL });

// ---- views ----------------------------------------------------------------------------------

const pano = new Panorama($("#pano"), {
  onHover: (info) => {
    if (!info || !current) {
      tip.hidden = true;
      map.showHover(null, null);
      map.highlightPeak(null, null);
      return;
    }
    const az = ((info.az / DEG) % 360).toFixed(1);
    const obs: [number, number] = [current.msg.lon, current.msg.lat];
    if (info.peak && peaksData) {
      const i = info.peak.index;
      const paz = ((((peakAz(i) ?? info.az) / DEG) % 360) + 360) % 360;
      tip.innerHTML = `<b>${escapeHtml(info.peak.name)}</b> ${peaksData.ele[i].toLocaleString()} m${peakTags(i)}<br>${fmtKm(info.peak.dist)} · 方位 ${paz.toFixed(1)}° · 仰角 ${fmtAngle(info.peak.elev)}`;
      map.highlightPeak(peaksData.lon[i], peaksData.lat[i]);
      map.showHover(obs, [peaksData.lon[i], peaksData.lat[i]]);
    } else if (info.ground) {
      const g = info.ground;
      const kind = COVER_NAMES[info.cover] ? ` · ${COVER_NAMES[info.cover]}` : "";
      tip.innerHTML = `${fmtKm(g.d)} · 海拔 ${Math.round(g.h).toLocaleString()} m${kind}<br>方位 ${az}° · 仰角 ${fmtAngle(info.elev)}`;
      map.highlightPeak(null, null);
      map.showHover(obs, [g.lon, g.lat]);
    } else {
      tip.innerHTML = `天空<br>方位 ${az}° · 仰角 ${fmtAngle(info.elev)}`;
      map.highlightPeak(null, null);
      map.showHover(null, null);
    }
    tip.hidden = false;
  },
  onView: (v) => {
    state = { ...state, az: v.az / DEG, fov: v.fov / DEG };
    writeHash();
    updateWedge(v);
    scheduleFine();
  },
  onPeakClick: (i) => focusPeak(i, false),
  onLabels: (placed) => {
    // while cruising the labels change every frame; the map catches up when it stops
    if (peaksData && !pano.cruising) map.setPeaks(placed, peaksData.lon, peaksData.lat, peaksData.ele);
  },
  onCruiseEnd: (reason) => {
    const was = cruise.state;
    cruise.interrupted();
    state = { ...state, az: pano.view.az / DEG };
    writeHash();
    // a resize (e.g. entering full screen) only needs the strip again
    if (reason === "resize" && was.kind !== "off" && !was.record) {
      clearTimeout(cruiseRestart);
      cruiseRestart = window.setTimeout(() => startCruise(false), 400);
    }
  },
});
let cruiseRestart = 0;

const map = new MapView($("#map"), {
  onPick: (lon, lat) => setObserver(lon, lat, false),
  onPeakClick: (i) => focusPeak(i, true),
}, [state.lat, state.lon], 10);
map.setRequester(
  (z, x, y, size) =>
    new Promise((resolve) => {
      const id = ++tileSeq;
      tileWaiters.set(id, resolve);
      worker.postMessage({ type: "tile", id, z, x, y, size });
    }),
);

// The tooltip follows the pointer inside the panorama.
$("#pano").addEventListener("pointermove", (e) => {
  const b = $("#pano").getBoundingClientRect();
  const x = e.clientX - b.left;
  const y = e.clientY - b.top;
  tip.style.left = `${Math.min(x + 14, b.width - tip.offsetWidth - 6)}px`;
  tip.style.top = `${Math.max(6, y - tip.offsetHeight - 10)}px`;
});

// ---- state ----------------------------------------------------------------------------------

function writeHash(): void {
  history.replaceState(null, "", formatHash(state));
}

function compute(): void {
  reqId++;
  setLoadbar(0);
  delete status.dataset.shadow;
  status.textContent = "載入地形…";
  status.dataset.busy = "1";
  worker.postMessage({ type: "compute", id: reqId, lon: state.lon, lat: state.lat, eye: state.eye });
}

function setObserver(lon: number, lat: number, pan: boolean): void {
  state = { ...state, lon, lat };
  map.setObserver(lon, lat, pan);
  writeHash();
  compute();
  if (state.light) syncLightUi();
}

function onResult(m: ResultMsg): void {
  const r = toCastResult(m);
  current = { r, msg: m };
  visible = m.peaks;
  // Fit on the first (preview) result, and again on the final one unless the user tilted meanwhile.
  pano.setResult(r, visible, fittedFor !== m.id || (!m.preview && !pano.userTilted), m.rid);
  applyLight();
  fittedFor = m.id;
  map.refreshOverlay();
  updateWedge(pano.view);
  if (m.preview) {
    status.textContent = "載入細部地形…";
    return;
  }
  setLoadbar(null);
  delete status.dataset.busy;
  scheduleFine();
  const nearest = nearestPeakName(m.lon, m.lat);
  const top = peaksData && pano.highest >= 0 ? ` · 看起來最高：${peaksData.name[pano.highest]}` : "";
  const done = `${nearest ? `${nearest}附近 · ` : ""}地面 ${Math.round(m.ground).toLocaleString()} m · 看得到 ${visible.length} 座山${top} · ${(m.ms / 1000).toFixed(1)} 秒`;
  status.dataset.done = done;
  if (state.light && lightSunUp()) {
    status.dataset.shadow = "1";
    status.dataset.busy = "1";
    status.textContent = "計算山的陰影…";
  } else {
    status.textContent = done;
    settled();
  }
}

/** The view is final (detail and shadows done): a cruise asked for meanwhile can start. */
function settled(): void {
  if (pendingCruise === null) return;
  const rec = pendingCruise;
  pendingCruise = null;
  startCruise(rec);
}

const loadbar = $<HTMLDivElement>("#loadbar");
function setLoadbar(f: number | null): void {
  loadbar.hidden = f === null;
  if (f !== null) (loadbar.firstElementChild as HTMLElement).style.width = `${(f * 100).toFixed(1)}%`;
}

/** Tooltip suffix for list peaks and the highest-looking one. */
function peakTags(i: number): string {
  if (!peaksData) return "";
  const t: string[] = [];
  if (i === pano.highest) t.push("★ 從這裡看起來最高");
  if (peaksData.bai?.[i]) t.push(`百岳 #${peaksData.bai[i]}`);
  if (peaksData.xiao?.[i]) t.push(`小百岳 #${peaksData.xiao[i]}`);
  return t.length ? ` · ${t.join(" · ")}` : "";
}

// ---- zoom detail ----------------------------------------------------------------------------

/** When zoomed past the main cast's ray spacing, recast the visible sector densely once the view settles. */
function scheduleFine(): void {
  clearTimeout(fineTimer);
  fineTimer = window.setTimeout(requestFine, 250);
}

function requestFine(): void {
  if (!current || current.msg.preview || fineBase === current.msg.rid) return;
  const w = pano.wantFine();
  if (!w) return;
  fineBase = current.msg.rid;
  worker.postMessage({ type: "fine", id: ++fineSeq, baseRid: current.msg.rid, ...w });
}

function onFine(m: ResultMsg): void {
  const base = fineBase;
  fineBase = -1;
  if (import.meta.env.DEV) console.debug(`zoom detail: ${m.offsets.length - 1} rays over ${(m.span / DEG).toFixed(1)}°, ${m.ms.toFixed(0)} ms`);
  if (!current || current.msg.rid !== base || m.id !== fineSeq) return;
  pano.setFine(toCastResult(m), m.rid);
  if (lightSun()) requestShadows();
  scheduleFine(); // the view may have moved on while this was cast
}

// ---- lighting mode --------------------------------------------------------------------------

const lightBtn = $<HTMLButtonElement>("#light");
const lightbar = $<HTMLDivElement>("#lightbar");
const ldate = $<HTMLInputElement>("#ldate");
const ltime = $<HTMLInputElement>("#ltime");
const lrise = $<HTMLButtonElement>("#lrise");
const lset = $<HTMLButtonElement>("#lset");
const lsun = $<HTMLButtonElement>("#lsun");

const hhmm = (min: number) => {
  const m = Math.round(min);
  return `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};
const nowLight = (): LightTime => {
  const t = toTaiwanParts(new Date());
  return { ...t, minutes: Math.round(t.minutes / 5) * 5 };
};
function lightSun(): { az: number; el: number } | null {
  const l = state.light;
  return l ? sunPosition(taiwanTime(l.year, l.month, l.day, l.minutes), state.lat, state.lon) : null;
}
function lightSunUp(): boolean {
  const s = lightSun();
  return !!s && s.el > -0.01;
}

/** Push the current light settings to the panorama (and ask the worker for shadows). */
function applyLight(): void {
  const s = lightSun();
  const today = toTaiwanParts(new Date());
  pano.setLight(
    s && state.light
      ? { sunAz: s.az, sunEl: s.el, month: state.light.month, realistic: true }
      : { sunAz: 0, sunEl: 0, month: today.month, realistic: false },
  );
  if (s) requestShadows();
}

function requestShadows(): void {
  const s = lightSun();
  // the preview is replaced within seconds; its shadows would only delay the final result's
  if (!s || !current || current.msg.preview || s.el <= -0.01) return;
  // the zoom sector first: when it exists it is what fills the screen
  const f = pano.fineRid;
  if (f !== null) shadowPending.add(f);
  shadowPending.add(current.msg.rid);
  pumpShadows();
}

function pumpShadows(): void {
  if (shadowBusy) return;
  const s = lightSun();
  const live = new Set([current?.msg.rid, pano.fineRid]);
  for (const rid of shadowPending) {
    shadowPending.delete(rid);
    const key = s ? `${s.az},${s.el}` : "";
    if (!s || s.el <= -0.01 || !live.has(rid) || shadowSun.get(rid) === key) continue;
    shadowSun.set(rid, key);
    shadowBusy = true;
    worker.postMessage({ type: "shadow", id: ++shadowSeq, rid, sunAz: s.az, sunEl: s.el });
    return;
  }
}

let sunRiseSet: { rise: number | null; set: number | null } = { rise: null, set: null };

function syncLightUi(): void {
  const l = state.light;
  lightBtn.setAttribute("aria-pressed", String(!!l));
  lightbar.hidden = !l || cruise.active;
  if (!l) return;
  const p2 = (v: number) => String(v).padStart(2, "0");
  ldate.value = `${l.year}-${p2(l.month)}-${p2(l.day)}`;
  if (document.activeElement !== ltime) ltime.value = hhmm(l.minutes);
  ltime.removeAttribute("aria-invalid");
  const s = lightSun()!;
  sunRiseSet = sunTimes(l.year, l.month, l.day, state.lat, state.lon);
  const { rise, set } = sunRiseSet;
  lrise.hidden = rise === null;
  lset.hidden = set === null;
  lrise.textContent = rise === null ? "" : `日出 ${hhmm(rise)}`;
  lset.textContent = set === null ? "" : `日落 ${hhmm(set)}`;
  const deg = (a: number) => Math.round(a / DEG);
  lsun.textContent = s.el > -0.01 ? `☀ ${deg(s.az)}° · 仰角 ${deg(s.el)}°` : "☾ 太陽在地平線下";
  lsun.title = `太陽方位 ${deg(s.az)}°、仰角 ${(s.el / DEG).toFixed(1)}°（點一下轉向太陽）`;
}

function setLight(l: LightTime | null): void {
  state = { ...state, light: l };
  writeHash();
  syncLightUi();
  applyLight();
  if (current && !current.msg.preview && status.dataset.done) {
    if (l && lightSunUp()) {
      status.dataset.shadow = "1";
      status.dataset.busy = "1";
      status.textContent = "計算山的陰影…";
    } else {
      delete status.dataset.shadow;
      delete status.dataset.busy;
      status.textContent = status.dataset.done;
    }
  }
}

/** Set the light time (minutes since midnight, wrapped into the day). */
function setMinutes(min: number): void {
  if (!state.light) return;
  pano.poke();
  setLight({ ...state.light, minutes: ((Math.round(min) % 1440) + 1440) % 1440 });
}

lightBtn.addEventListener("click", () => setLight(state.light ? null : nowLight()));
// typed time: applied on Enter / leaving the field, or as soon as it reads as a full hh:mm
ltime.addEventListener("input", () => {
  const v = parseClock(ltime.value);
  ltime.setAttribute("aria-invalid", String(v === null && ltime.value.trim() !== ""));
  if (v !== null && /^\d{1,2}[:：.]\d{2}$/.test(ltime.value.trim())) setMinutes(v);
});
ltime.addEventListener("change", () => {
  const v = parseClock(ltime.value);
  if (v !== null) setMinutes(v);
  ltime.value = hhmm(state.light?.minutes ?? 0);
  ltime.removeAttribute("aria-invalid");
});
ltime.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    ltime.dispatchEvent(new Event("change"));
    ltime.select();
  } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    e.preventDefault();
    const step = (e.shiftKey ? 60 : 5) * (e.key === "ArrowUp" ? 1 : -1);
    setMinutes((state.light?.minutes ?? 0) + step);
    ltime.value = hhmm(state.light?.minutes ?? 0);
  }
});
ltime.addEventListener("focus", () => ltime.select());
// ‹ › step a quarter hour; holding them keeps stepping
for (const [id, dir] of [["#tminus", -1], ["#tplus", 1]] as const) {
  const b = $<HTMLButtonElement>(id);
  let timer = 0;
  const step = () => setMinutes((state.light?.minutes ?? 0) + dir * 15);
  const stop = () => clearTimeout(timer);
  b.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    step();
    const again = (delay: number) => (timer = window.setTimeout(() => (step(), again(220)), delay));
    again(450);
  });
  for (const ev of ["pointerup", "pointerleave", "pointercancel"]) b.addEventListener(ev, stop);
  b.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), step()));
}
lrise.addEventListener("click", () => sunRiseSet.rise !== null && setMinutes(Math.round(sunRiseSet.rise)));
lset.addEventListener("click", () => sunRiseSet.set !== null && setMinutes(Math.round(sunRiseSet.set)));
ldate.addEventListener("change", () => {
  const m = ldate.value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) setLight({ ...state.light!, year: +m[1], month: +m[2], day: +m[3] });
});
$("#lnow").addEventListener("click", () => setLight(nowLight()));
lsun.addEventListener("click", () => {
  const s = lightSun();
  if (s) pano.lookAt(s.az);
});

function updateWedge(v: PanoView): void {
  if (!current) return;
  let reach = 0;
  for (const e of current.r.end) reach = Math.max(reach, e);
  map.setWedge(v, Math.min(reach, 250000), (az, d) => pointAt(current!.r, az, d), current.msg.lon, current.msg.lat);
}

function focusPeak(i: number, fromMap: boolean): void {
  if (!peaksData) return;
  const v = visible.find((p) => p.index === i);
  if (v && fromMap) pano.lookAt(v.az);
  map.highlightPeak(peaksData.lon[i], peaksData.lat[i]);
  if (!fromMap) map.flyTo(peaksData.lon[i], peaksData.lat[i]);
}

/** True azimuth of a visible peak's summit (the label's position, not the pointer's). */
function peakAz(i: number): number | null {
  return visible.find((p) => p.index === i)?.az ?? null;
}

function nearestPeakName(lon: number, lat: number): string | null {
  if (!peaksData) return null;
  let best = -1;
  let bd = Infinity;
  const k = Math.cos(lat * DEG);
  for (let i = 0; i < peaksData.n; i++) {
    const d = ((peaksData.lon[i] - lon) * k) ** 2 + (peaksData.lat[i] - lat) ** 2;
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best >= 0 && Math.sqrt(bd) * 111 < 3 ? peaksData.name[best] : null;
}

// ---- controls -------------------------------------------------------------------------------

eyeInput.value = String(state.eye);
eyeInput.addEventListener("change", () => {
  const v = parseFloat(eyeInput.value);
  if (!Number.isFinite(v)) return;
  state = { ...state, eye: Math.min(5000, Math.max(0, v)) };
  eyeInput.value = String(state.eye);
  writeHash();
  compute();
});

$("#locate").addEventListener("click", () => {
  if (!navigator.geolocation) {
    status.textContent = "這個瀏覽器不支援定位";
    return;
  }
  status.textContent = "定位中…";
  navigator.geolocation.getCurrentPosition(
    (p) => {
      setObserver(p.coords.longitude, p.coords.latitude, true);
      map.flyTo(p.coords.longitude, p.coords.latitude, 12);
    },
    (e) => (status.textContent = `無法定位：${e.message}`),
    { enableHighAccuracy: true, timeout: 15000 },
  );
});

// small screens: the controls live in a drop-down panel
const menuBtn = $<HTMLButtonElement>("#menu-btn");
const controls = $<HTMLDivElement>("#controls");
function setMenu(open: boolean): void {
  controls.classList.toggle("open", open);
  menuBtn.setAttribute("aria-expanded", String(open));
}
menuBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  setMenu(!controls.classList.contains("open"));
});
document.addEventListener("pointerdown", (e) => {
  if (controls.classList.contains("open") && !controls.contains(e.target as Node) && !menuBtn.contains(e.target as Node)) setMenu(false);
});
document.addEventListener("keydown", (e) => e.key === "Escape" && setMenu(false));
for (const b of controls.querySelectorAll<HTMLButtonElement>("#about, #install")) b.addEventListener("click", () => setMenu(false));

// ---- panorama tools -------------------------------------------------------------------------

const modeBtn = $<HTMLButtonElement>("#mode");
modeBtn.addEventListener("click", () => {
  const distance = modeBtn.getAttribute("aria-pressed") !== "true";
  modeBtn.setAttribute("aria-pressed", String(distance));
  pano.setMode(distance ? "distance" : "natural");
});

// full screen: the panorama alone. iPhone Safari has no element full screen, so there (and
// wherever the request fails) the panorama fills the page instead.
const panoHost = $<HTMLElement>("#pano");
const fsBtn = $<HTMLButtonElement>("#fullscreen");
type FsDoc = Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => void };
type FsEl = HTMLElement & { webkitRequestFullscreen?: () => void };
const fsDoc = document as FsDoc;
const fsElement = () => fsDoc.fullscreenElement ?? fsDoc.webkitFullscreenElement ?? null;
function isFull(): boolean {
  return fsElement() === panoHost || document.body.classList.contains("pano-max");
}
function syncFull(): void {
  const on = isFull();
  fsBtn.setAttribute("aria-pressed", String(on));
  fsBtn.title = on ? "離開全螢幕 (F)" : "全螢幕 (F)";
  fsBtn.setAttribute("aria-label", on ? "離開全螢幕" : "全螢幕");
}
async function setFull(on: boolean): Promise<void> {
  const el = panoHost as FsEl;
  if (on) {
    try {
      if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: "hide" });
      else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
      else throw new Error("no element full screen");
    } catch {
      document.body.classList.add("pano-max");
    }
  } else {
    document.body.classList.remove("pano-max");
    if (fsElement()) {
      if (fsDoc.exitFullscreen) await fsDoc.exitFullscreen().catch(() => {});
      else fsDoc.webkitExitFullscreen?.();
    }
  }
  syncFull();
  pano.element.focus({ preventScroll: true });
}
fsBtn.addEventListener("click", () => setFull(!isFull()));
document.addEventListener("fullscreenchange", syncFull);
document.addEventListener("webkitfullscreenchange", syncFull);

// cruise: turn a full circle on its own; record: one turn saved as a video
const cruiseBtn = $<HTMLButtonElement>("#cruise");
const recordBtn = $<HTMLButtonElement>("#record");
const cruisebar = $<HTMLDivElement>("#cruisebar");
const cruiseMsg = $<HTMLSpanElement>("#cruise-msg");
const cruiseProg = $<HTMLProgressElement>("#cruise-prog");
const toast = $<HTMLDivElement>("#toast");
let pendingCruise: boolean | null = null; // asked for while the terrain was still loading
let wedgeAt = 0;
if (!videoFormat()) {
  recordBtn.disabled = true;
  recordBtn.title = "這個瀏覽器不支援錄影";
}

const cruise = new Cruise(pano, {
  onState: (s) => syncCruiseUi(s),
  onFrame: () => {
    // the map's view wedge follows, a few times a second
    const t = performance.now();
    if (t - wedgeAt > 120) {
      wedgeAt = t;
      updateWedge(pano.view);
    }
  },
  onVideo: (blob, ext) => saveVideo(blob, ext),
});

let savedSpeed: CruiseSpeed = "normal";
try {
  const v = localStorage.getItem("ms-cruise-speed");
  if (v && v in CRUISE_SPEEDS) savedSpeed = v as CruiseSpeed;
} catch {
  /* storage unavailable */
}
function setSpeed(sp: CruiseSpeed): void {
  cruise.period = CRUISE_SPEEDS[sp];
  for (const b of cruisebar.querySelectorAll<HTMLButtonElement>("[data-speed]")) b.setAttribute("aria-pressed", String(b.dataset.speed === sp));
  try {
    localStorage.setItem("ms-cruise-speed", sp);
  } catch {
    /* storage unavailable */
  }
}
setSpeed(savedSpeed);
for (const b of cruisebar.querySelectorAll<HTMLButtonElement>("[data-speed]")) b.addEventListener("click", () => setSpeed(b.dataset.speed as CruiseSpeed));
$("#cruise-dir").addEventListener("click", () => (cruise.dir = -cruise.dir));
$("#cruise-stop").addEventListener("click", () => stopCruise());

function syncCruiseUi(s: CruiseState): void {
  const waiting = pendingCruise !== null;
  const on = s.kind !== "off" || waiting;
  const record = s.kind !== "off" ? s.record : pendingCruise === true;
  cruisebar.hidden = !on;
  lightbar.hidden = !state.light || on;
  cruiseBtn.setAttribute("aria-pressed", String(on && !record));
  recordBtn.setAttribute("aria-pressed", String(on && record));
  cruisebar.toggleAttribute("data-record", record && s.kind === "running");
  if (waiting && s.kind === "off") {
    cruiseMsg.textContent = "等地形算完…";
    cruiseProg.removeAttribute("value");
    cruiseProg.hidden = false;
  } else if (s.kind === "preparing") {
    cruiseMsg.textContent = `準備${record ? "錄影" : "巡航"} ${Math.round(s.progress * 100)}%`;
    cruiseProg.value = s.progress;
    cruiseProg.hidden = false;
  } else if (s.kind === "running") {
    cruiseMsg.textContent = record ? `錄影中 ${Math.round(s.progress * 100)}%` : "巡航中";
    cruiseProg.value = s.progress;
    cruiseProg.hidden = !record;
  }
}

function startCruise(record: boolean): void {
  if (!current) return;
  hideHint();
  if (current.msg.preview || status.dataset.busy) {
    // wait for the detailed terrain and shadows, or the strip would be stale within seconds
    pendingCruise = record;
    syncCruiseUi(cruise.state);
    return;
  }
  pendingCruise = null;
  cruise.start(record).catch((e: Error) => {
    showToast(e.message);
    syncCruiseUi(cruise.state);
  });
}
function stopCruise(): void {
  pendingCruise = null;
  clearTimeout(cruiseRestart);
  if (cruise.active) cruise.stop();
  else syncCruiseUi(cruise.state);
}
cruiseBtn.addEventListener("click", () => (cruise.active || pendingCruise !== null ? stopCruise() : startCruise(false)));
recordBtn.addEventListener("click", () => (cruise.active || pendingCruise !== null ? stopCruise() : startCruise(true)));

let toastTimer = 0;
function showToast(text: string, actions: HTMLElement[] = [], ms = 6000): void {
  toast.replaceChildren(document.createTextNode(text), ...actions);
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toast.hidden = true), ms);
}

let lastVideoUrl = "";
function saveVideo(blob: Blob, ext: string): void {
  const p2 = (v: number) => String(v).padStart(2, "0");
  const d = new Date();
  const place = nearestPeakName(state.lon, state.lat) ?? `${state.lat.toFixed(3)},${state.lon.toFixed(3)}`;
  const name = `山景-${place}-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}.${ext}`;
  if (lastVideoUrl) URL.revokeObjectURL(lastVideoUrl);
  lastVideoUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = lastVideoUrl;
  a.download = name;
  a.textContent = "再存一次";
  const actions: HTMLElement[] = [a];
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare?.({ files: [file] })) {
    const share = document.createElement("button");
    share.type = "button";
    share.textContent = "分享";
    share.addEventListener("click", () => navigator.share({ files: [file], title: "山景" }).catch(() => {}));
    actions.push(share);
  }
  a.click();
  showToast(`影片已存檔（${(blob.size / 1e6).toFixed(1)} MB）`, actions, 12000);
}

// first-visit hint, until the panorama has been used once
const hint = $<HTMLParagraphElement>("#pano-hint");
function hideHint(): void {
  if (hint.hidden) return;
  hint.hidden = true;
  try {
    localStorage.setItem("ms-hinted", "1");
  } catch {
    /* storage unavailable */
  }
}
try {
  if (localStorage.getItem("ms-hinted")) hint.hidden = true;
} catch {
  /* storage unavailable */
}
pano.element.addEventListener("pointerdown", hideHint, { once: true });
pano.element.addEventListener("wheel", hideHint, { once: true, passive: true });

// keyboard shortcuts (not while typing)
document.addEventListener("keydown", (e) => {
  const t = e.target as HTMLElement;
  if (e.ctrlKey || e.metaKey || e.altKey || t.closest("input, textarea, select, [contenteditable]")) return;
  if (document.querySelector("dialog[open]")) return;
  const k = e.key.toLowerCase();
  if (k === "f") setFull(!isFull());
  else if (k === "c") cruiseBtn.click();
  else if (k === "r" && !recordBtn.disabled) recordBtn.click();
  else if (k === "l") lightBtn.click();
  else if (e.key === "Escape") {
    if (cruise.active || pendingCruise !== null) stopCruise();
    else if (document.body.classList.contains("pano-max")) setFull(false);
    else return;
  } else return;
  e.preventDefault();
});
// any pan or zoom of the panorama ends the cruise (the panorama drops the strip itself)


// splitter between panorama and map (remembered per device)
const panoEl = $<HTMLElement>("#pano");
const layout = $<HTMLElement>(".layout");
const splitter = $<HTMLDivElement>("#splitter");
const defaultSplit = () => (matchMedia("(orientation: landscape) and (max-height: 520px)").matches ? 0.72 : 0.48);
function setSplit(f: number, save: boolean): void {
  const v = Math.min(0.88, Math.max(0.2, f));
  layout.style.setProperty("--pano-h", `${(v * 100).toFixed(1)}%`);
  if (save) {
    try {
      localStorage.setItem("ms-split", String(v));
    } catch {
      /* storage unavailable */
    }
  }
}
let savedSplit: number | null = null;
try {
  const v = parseFloat(localStorage.getItem("ms-split") ?? "");
  if (Number.isFinite(v)) savedSplit = v;
} catch {
  /* storage unavailable */
}
setSplit(savedSplit ?? defaultSplit(), false);
splitter.addEventListener("pointerdown", (e) => {
  splitter.setPointerCapture(e.pointerId);
  splitter.classList.add("dragging");
  const b = layout.getBoundingClientRect();
  const move = (ev: PointerEvent) => setSplit((ev.clientY - b.top) / b.height, false);
  const up = (ev: PointerEvent) => {
    setSplit((ev.clientY - b.top) / b.height, true);
    splitter.classList.remove("dragging");
    splitter.removeEventListener("pointermove", move);
    splitter.removeEventListener("pointerup", up);
    splitter.removeEventListener("pointercancel", up);
    map.map.invalidateSize();
  };
  splitter.addEventListener("pointermove", move);
  splitter.addEventListener("pointerup", up);
  splitter.addEventListener("pointercancel", up);
});
splitter.addEventListener("dblclick", () => {
  const cur = panoEl.getBoundingClientRect().height / layout.getBoundingClientRect().height;
  setSplit(cur > 0.7 ? defaultSplit() : 0.85, true);
  map.map.invalidateSize();
});
splitter.addEventListener("keydown", (e) => {
  const cur = panoEl.getBoundingClientRect().height / layout.getBoundingClientRect().height;
  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    e.preventDefault();
    setSplit(cur + (e.key === "ArrowDown" ? 0.05 : -0.05), true);
    map.map.invalidateSize();
  }
});
new ResizeObserver(() => map.map.invalidateSize()).observe($(".map-wrap"));

// installable app
const installBtn = $<HTMLButtonElement>("#install");
let installEvent: (Event & { prompt(): Promise<void> }) | null = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installEvent = e as Event & { prompt(): Promise<void> };
  installBtn.hidden = false;
});
installBtn.addEventListener("click", async () => {
  if (!installEvent) return;
  await installEvent.prompt();
  installEvent = null;
  installBtn.hidden = true;
});
window.addEventListener("appinstalled", () => (installBtn.hidden = true));
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL }).catch((e) => console.warn("service worker:", e));
  });
}

const about = $<HTMLDialogElement>("#about-dlg");
$("#about").addEventListener("click", () => about.showModal());
$("#about-close").addEventListener("click", () => about.close());

// search box with suggestions
let hits: SearchHit[] = [];
let active = -1;
function renderSuggest(): void {
  suggest.innerHTML = "";
  suggest.hidden = hits.length === 0;
  q.setAttribute("aria-expanded", String(hits.length > 0));
  hits.forEach((h, i) => {
    const li = document.createElement("li");
    li.role = "option";
    li.id = `sg-${i}`;
    li.setAttribute("aria-selected", String(i === active));
    li.innerHTML =
      h.kind === "peak"
        ? `<span>${escapeHtml(h.name)}${h.alt ? ` <small>（${escapeHtml(h.alt)}）</small>` : ""}</span><small>${h.ele.toLocaleString()} m</small>`
        : `<span>座標 ${h.lat.toFixed(4)}, ${h.lon.toFixed(4)}</span><small>前往</small>`;
    li.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      choose(h);
    });
    suggest.appendChild(li);
  });
  if (active >= 0) q.setAttribute("aria-activedescendant", `sg-${active}`);
  else q.removeAttribute("aria-activedescendant");
}
function choose(h: SearchHit): void {
  hits = [];
  active = -1;
  renderSuggest();
  q.blur();
  if (h.kind === "peak" && peaksData) {
    q.value = h.name;
    const lon = peaksData.lon[h.index];
    const lat = peaksData.lat[h.index];
    setObserver(lon, lat, false);
    map.flyTo(lon, lat, 11);
  } else if (h.kind === "coord") {
    setObserver(h.lon, h.lat, false);
    map.flyTo(h.lon, h.lat, 12);
  }
}
q.addEventListener("input", () => {
  hits = peaksData ? searchPeaks(peaksData, q.value) : [];
  active = hits.length ? 0 : -1;
  renderSuggest();
});
q.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" && hits.length) {
    active = (active + 1) % hits.length;
    renderSuggest();
    e.preventDefault();
  } else if (e.key === "ArrowUp" && hits.length) {
    active = (active - 1 + hits.length) % hits.length;
    renderSuggest();
    e.preventDefault();
  } else if (e.key === "Enter" && hits[active]) {
    choose(hits[active]);
    e.preventDefault();
  } else if (e.key === "Escape") {
    hits = [];
    renderSuggest();
  }
});
q.addEventListener("blur", () => setTimeout(() => ((hits = []), renderSuggest()), 100));

// distance legend
const legend = $("#legend");
legend.innerHTML =
  `<span class="legend-title">距離</span><span class="legend-ramp" style="background:linear-gradient(90deg,${DIST_STOPS.map(
    (s) => `rgb(${s.rgb.join(",")})`,
  ).join(",")})"></span>` +
  `<span class="legend-ticks">${DIST_STOPS.map((s) => `<i>${s.km}</i>`).join("")}</span><span class="legend-unit">km</span>`;

// ---- boot -----------------------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
function fmtKm(m: number): string {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} km`;
}
function fmtAngle(a: number): string {
  const d = a / DEG;
  return `${d >= 0 ? "+" : ""}${d.toFixed(2)}°`;
}

pano.setView({ az: state.az * DEG, fov: state.fov * DEG }, false);
map.setObserver(state.lon, state.lat, false);
syncLightUi();
applyLight();
fetch(`${import.meta.env.BASE_URL}data/peaks.json`)
  .then((r) => r.json() as Promise<PeaksData>)
  .then((d) => {
    peaksData = d;
    pano.setPeaksData(d);
    if (current) pano.setResult(current.r, visible, false);
  });
compute();
writeHash();
if (import.meta.env.DEV) Object.assign(window, { __ms: { pano, map, get current() { return current; } } });

window.addEventListener("hashchange", () => {
  const s = parseHash(location.hash);
  if (!s) return;
  const moved = s.lat !== state.lat || s.lon !== state.lon || s.eye !== state.eye;
  const lightChanged = JSON.stringify(s.light) !== JSON.stringify(state.light);
  state = s;
  eyeInput.value = String(s.eye);
  pano.setView({ az: s.az * DEG, fov: s.fov * DEG }, false);
  if (lightChanged) {
    syncLightUi();
    applyLight();
  }
  if (moved) {
    map.setObserver(s.lon, s.lat, true);
    compute();
  }
});
