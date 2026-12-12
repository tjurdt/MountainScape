// Sun position (NOAA solar calculator equations; accurate to ~0.01° for current dates).

const DEG = Math.PI / 180;

export interface SunPos {
  /** true azimuth (rad, 0 = north, clockwise) */
  az: number;
  /** apparent elevation above the horizon (rad), including atmospheric refraction */
  el: number;
}

export function sunPosition(date: Date, lat: number, lon: number): SunPos {
  const jd = date.getTime() / 86400000 + 2440587.5;
  const T = (jd - 2451545) / 36525;
  const L0 = (((280.46646 + T * (36000.76983 + T * 0.0003032)) % 360) + 360) % 360;
  const M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
  const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  const Mr = M * DEG;
  const C =
    Math.sin(Mr) * (1.914602 - T * (0.004817 + 0.000014 * T)) +
    Math.sin(2 * Mr) * (0.019993 - 0.000101 * T) +
    Math.sin(3 * Mr) * 0.000289;
  const omega = (125.04 - 1934.136 * T) * DEG;
  const lambda = (L0 + C - 0.00569 - 0.00478 * Math.sin(omega)) * DEG;
  const eps0 = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60;
  const eps = (eps0 + 0.00256 * Math.cos(omega)) * DEG;
  const decl = Math.asin(Math.sin(eps) * Math.sin(lambda));

  const y = Math.tan(eps / 2) ** 2;
  const L0r = L0 * DEG;
  const eot =
    (4 / DEG) *
    (y * Math.sin(2 * L0r) -
      2 * e * Math.sin(Mr) +
      4 * e * y * Math.sin(Mr) * Math.cos(2 * L0r) -
      0.5 * y * y * Math.sin(4 * L0r) -
      1.25 * e * e * Math.sin(2 * Mr)); // minutes

  const utcMin = (((date.getTime() / 60000) % 1440) + 1440) % 1440;
  const tst = (((utcMin + eot + 4 * lon) % 1440) + 1440) % 1440; // true solar time (min)
  const ha = (tst / 4 - 180) * DEG;
  const phi = lat * DEG;
  const cosZ = Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(ha);
  const zen = Math.acos(Math.min(1, Math.max(-1, cosZ)));
  let az = Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(phi) - Math.tan(decl) * Math.cos(phi)) + Math.PI;
  az = ((az % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);

  const elDeg = 90 - zen / DEG;
  return { az, el: (elDeg + refraction(elDeg) / 3600) * DEG };
}

/** NOAA atmospheric refraction correction (arc-seconds) for a true elevation in degrees. */
function refraction(el: number): number {
  if (el > 85) return 0;
  const te = Math.tan(el * DEG);
  if (el > 5) return 58.1 / te - 0.07 / te ** 3 + 0.000086 / te ** 5;
  if (el > -0.575) return 1735 + el * (-518.2 + el * (103.4 + el * (-12.79 + el * 0.711)));
  return -20.772 / te;
}

/** Taiwan local time (UTC+8, no daylight saving) → Date. month 1–12, minutes since midnight. */
export function taiwanTime(year: number, month: number, day: number, minutes: number): Date {
  return new Date(Date.UTC(year, month - 1, day, 0, minutes) - 8 * 3600000);
}

/** Date → Taiwan local {year, month, day, minutes}. */
export function toTaiwanParts(d: Date): { year: number; month: number; day: number; minutes: number } {
  const t = new Date(d.getTime() + 8 * 3600000);
  return {
    year: t.getUTCFullYear(),
    month: t.getUTCMonth() + 1,
    day: t.getUTCDate(),
    minutes: t.getUTCHours() * 60 + t.getUTCMinutes(),
  };
}

/**
 * Sunrise / sunset (Taiwan local minutes) for a date and place: when the sun's upper limb
 * crosses the apparent horizon. null when it does not happen that day.
 */
export function sunTimes(
  year: number,
  month: number,
  day: number,
  lat: number,
  lon: number,
): { rise: number | null; set: number | null } {
  const limb = -0.267 * DEG;
  let rise: number | null = null;
  let set: number | null = null;
  let prev = sunPosition(taiwanTime(year, month, day, 0), lat, lon).el - limb;
  for (let m = 2; m <= 1440; m += 2) {
    const cur = sunPosition(taiwanTime(year, month, day, m), lat, lon).el - limb;
    const t = m - 2 + (2 * prev) / (prev - cur);
    if (prev < 0 && cur >= 0 && rise === null) rise = t;
    if (prev >= 0 && cur < 0 && set === null) set = t;
    prev = cur;
  }
  return { rise, set };
}
