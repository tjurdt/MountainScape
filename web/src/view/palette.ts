// Colours shared by the panorama and the map overlay.

export type RGB = [number, number, number];

/** Distance ramp (log-interpolated) used for the map overlay and the panorama "距離" mode. */
export const DIST_STOPS: { km: number; rgb: RGB }[] = [
  { km: 0.5, rgb: [196, 36, 36] },
  { km: 2, rgb: [232, 98, 28] },
  { km: 5, rgb: [240, 168, 36] },
  { km: 15, rgb: [120, 176, 60] },
  { km: 40, rgb: [32, 150, 150] },
  { km: 100, rgb: [52, 102, 196] },
  { km: 200, rgb: [118, 72, 172] },
];

function ramp(stops: { km: number; rgb: RGB }[], km: number): RGB {
  if (km <= stops[0].km) return stops[0].rgb;
  for (let i = 1; i < stops.length; i++) {
    if (km <= stops[i].km) {
      const a = stops[i - 1];
      const b = stops[i];
      const t = Math.log(km / a.km) / Math.log(b.km / a.km);
      return [
        a.rgb[0] + (b.rgb[0] - a.rgb[0]) * t,
        a.rgb[1] + (b.rgb[1] - a.rgb[1]) * t,
        a.rgb[2] + (b.rgb[2] - a.rgb[2]) * t,
      ];
    }
  }
  return stops[stops.length - 1].rgb;
}

export function distanceColor(m: number): RGB {
  return ramp(DIST_STOPS, m / 1000);
}

/** "Natural" panorama: dark near ridges fading into pale haze with distance. */
const NATURAL: { km: number; rgb: RGB }[] = [
  { km: 0.3, rgb: [44, 60, 44] },
  { km: 3, rgb: [58, 78, 70] },
  { km: 12, rgb: [82, 104, 112] },
  { km: 40, rgb: [118, 140, 160] },
  { km: 100, rgb: [158, 176, 196] },
  { km: 220, rgb: [196, 208, 222] },
];

export function naturalColor(m: number): RGB {
  return ramp(NATURAL, m / 1000);
}

export const SKY_TOP: RGB = [120, 166, 210];
export const SKY_HORIZON: RGB = [226, 236, 244];
