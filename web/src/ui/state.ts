// Shareable state in the URL hash: #lat,lon,eye,azimuth°,fov°[,YYYYMMDDHHmm]
// The optional last field turns the lighting mode on at that Taiwan local time.

export interface AppState {
  lat: number;
  lon: number;
  eye: number;
  az: number; // degrees
  fov: number; // degrees
  /** lighting mode time (Taiwan local), or null = lighting mode off */
  light: LightTime | null;
}

export interface LightTime {
  year: number;
  month: number; // 1–12
  day: number;
  minutes: number; // since local midnight
}

/** 合歡山主峰, looking towards 奇萊 and 中央山脈. */
export const DEFAULT_STATE: AppState = { lat: 24.14258, lon: 121.27118, eye: 1.7, az: 120, fov: 110, light: null };

export function parseHash(hash: string): AppState | null {
  const raw = hash.replace(/^#/, "").split(",");
  const parts = raw.slice(0, 5).map(Number);
  if (parts.length < 2 || parts.some((v) => !Number.isFinite(v))) return null;
  const [lat, lon, eye = 1.7, az = DEFAULT_STATE.az, fov = DEFAULT_STATE.fov] = parts;
  if (lat < 20 || lat > 27.5 || lon < 117 || lon > 123.5) return null;
  return {
    lat,
    lon,
    eye: Math.min(5000, Math.max(0, eye)),
    az: ((az % 360) + 360) % 360,
    fov: Math.min(360, Math.max(4, fov)),
    light: parseLight(raw[5]),
  };
}

function parseLight(s: string | undefined): LightTime | null {
  const m = s?.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  if (!m) return null;
  const [year, month, day, hh, mm] = m.slice(1).map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hh > 23 || mm > 59) return null;
  return { year, month, day, minutes: hh * 60 + mm };
}

/**
 * A typed 24-hour time as minutes since midnight: "18:30", "18：30", "18.30", "1830", "630", "6".
 * Null when it is not a valid time.
 */
export function parseClock(text: string): number | null {
  const t = text.trim().replace(/[：.\s]/g, ":");
  const m = t.match(/^(\d{1,2}):(\d{1,2})$/) ?? t.match(/^(\d{1,2})(\d{2})$/) ?? t.match(/^(\d{1,2})()$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = m[2] === "" ? 0 : Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min > 0)) return null;
  return Math.min(h * 60 + min, 1439);
}

export function formatHash(s: AppState): string {
  const base = `#${s.lat.toFixed(5)},${s.lon.toFixed(5)},${+s.eye.toFixed(1)},${Math.round(s.az)},${Math.round(s.fov)}`;
  if (!s.light) return base;
  const l = s.light;
  const p2 = (v: number) => String(v).padStart(2, "0");
  return `${base},${l.year}${p2(l.month)}${p2(l.day)}${p2(Math.floor(l.minutes / 60))}${p2(l.minutes % 60)}`;
}
