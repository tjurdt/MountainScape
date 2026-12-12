// Shareable state in the URL hash: #lat,lon,eye,azimuth°,fov°

export interface AppState {
  lat: number;
  lon: number;
  eye: number;
  az: number; // degrees
  fov: number; // degrees
}

/** 合歡山主峰, looking towards 奇萊 and 中央山脈. */
export const DEFAULT_STATE: AppState = { lat: 24.14258, lon: 121.27118, eye: 1.7, az: 120, fov: 110 };

export function parseHash(hash: string): AppState | null {
  const parts = hash.replace(/^#/, "").split(",").map(Number);
  if (parts.length < 2 || parts.some((v) => !Number.isFinite(v))) return null;
  const [lat, lon, eye = 1.7, az = DEFAULT_STATE.az, fov = DEFAULT_STATE.fov] = parts;
  if (lat < 20 || lat > 27.5 || lon < 117 || lon > 123.5) return null;
  return {
    lat,
    lon,
    eye: Math.min(5000, Math.max(0, eye)),
    az: ((az % 360) + 360) % 360,
    fov: Math.min(360, Math.max(4, fov)),
  };
}

export function formatHash(s: AppState): string {
  return `#${s.lat.toFixed(5)},${s.lon.toFixed(5)},${+s.eye.toFixed(1)},${Math.round(s.az)},${Math.round(s.fov)}`;
}
