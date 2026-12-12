import "./styles.css";
import { MapView } from "./ui/map";
import { Panorama, PanoView } from "./ui/panorama";
import { pointAt, toCastResult } from "./ui/result";
import { searchPeaks, SearchHit } from "./ui/search";
import { AppState, DEFAULT_STATE, formatHash, parseHash } from "./ui/state";
import { DIST_STOPS } from "./view/palette";
import type { CastResult, VisiblePeak } from "./view/raycast";
import type { FromWorker, PeaksData, ResultMsg } from "./worker/protocol";

const DEG = Math.PI / 180;
const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

const status = $<HTMLSpanElement>("#status");
const tip = $<HTMLDivElement>("#tip");
const eyeInput = $<HTMLInputElement>("#eye");
const q = $<HTMLInputElement>("#q");
const suggest = $<HTMLUListElement>("#suggest");

let state: AppState = parseHash(location.hash) ?? { ...DEFAULT_STATE };
let peaksData: PeaksData | null = null;
let current: { r: CastResult; msg: ResultMsg } | null = null;
let visible: VisiblePeak[] = [];
let reqId = 0;
let fittedFor = -1;

// ---- worker ---------------------------------------------------------------------------------

const worker = new Worker(new URL("./worker/worker.ts", import.meta.url), { type: "module" });
const tileWaiters = new Map<number, (px: Uint8ClampedArray | null) => void>();
let tileSeq = 0;

worker.onmessage = (ev: MessageEvent<FromWorker>) => {
  const m = ev.data;
  switch (m.type) {
    case "progress":
      if (m.id !== reqId) return;
      status.textContent =
        m.stage === "tiles"
          ? `${m.preview ? "載入地形" : "載入細部地形"} ${m.done}/${m.total}`
          : m.preview
            ? "計算中…"
            : "細部計算中…";
      status.dataset.busy = "1";
      break;
    case "result":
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
      tip.innerHTML = `<b>${escapeHtml(info.peak.name)}</b> ${peaksData.ele[i].toLocaleString()} m<br>${fmtKm(info.peak.dist)} · 方位 ${az}°`;
      map.highlightPeak(peaksData.lon[i], peaksData.lat[i]);
      map.showHover(obs, [peaksData.lon[i], peaksData.lat[i]]);
    } else if (info.ground) {
      const g = info.ground;
      tip.innerHTML = `${fmtKm(g.d)} · 海拔 ${Math.round(g.h).toLocaleString()} m<br>方位 ${az}° · 仰角 ${fmtAngle(info.elev)}`;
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
  },
  onPeakClick: (i) => focusPeak(i, false),
  onLabels: (placed) => {
    if (peaksData) map.setPeaks(placed, peaksData.lon, peaksData.lat, peaksData.ele);
  },
});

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
  status.textContent = "載入地形…";
  status.dataset.busy = "1";
  worker.postMessage({ type: "compute", id: reqId, lon: state.lon, lat: state.lat, eye: state.eye });
}

function setObserver(lon: number, lat: number, pan: boolean): void {
  state = { ...state, lon, lat };
  map.setObserver(lon, lat, pan);
  writeHash();
  compute();
}

function onResult(m: ResultMsg): void {
  const r = toCastResult(m);
  current = { r, msg: m };
  visible = m.peaks;
  // Fit on the first (preview) result, and again on the final one unless the user tilted meanwhile.
  pano.setResult(r, visible, fittedFor !== m.id || (!m.preview && !pano.userTilted));
  fittedFor = m.id;
  map.refreshOverlay();
  updateWedge(pano.view);
  if (m.preview) {
    status.textContent = "載入細部地形…";
    return;
  }
  delete status.dataset.busy;
  const nearest = nearestPeakName(m.lon, m.lat);
  status.textContent = `${nearest ? `${nearest}附近 · ` : ""}地面 ${Math.round(m.ground).toLocaleString()} m · 看得到 ${visible.length} 座山 · ${(m.ms / 1000).toFixed(1)} 秒`;
}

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

for (const b of document.querySelectorAll<HTMLButtonElement>("[data-mode]")) {
  b.addEventListener("click", () => {
    pano.setMode(b.dataset.mode as "natural" | "distance");
    for (const o of document.querySelectorAll<HTMLButtonElement>("[data-mode]")) o.setAttribute("aria-pressed", String(o === b));
  });
}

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
  state = s;
  eyeInput.value = String(s.eye);
  pano.setView({ az: s.az * DEG, fov: s.fov * DEG }, false);
  if (moved) {
    map.setObserver(s.lon, s.lat, true);
    compute();
  }
});
