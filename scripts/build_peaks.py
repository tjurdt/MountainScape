"""Merge peak names from OSM, MOI 地名資料 and 經建版 labels, snap each to the DEM summit.

Inputs
  data/raw/osm/osm-peaks-*.json            OSM natural=peak|volcano|hill (primary: best coverage)
  data/raw/geonames/moi-natural-*.csv       內政部 臺灣地區地名資料_自然地理實體類 (official names, county/town)
  data/work/jjb/jjb_points.geojson          109年經建版 mountain-name labels (from extract_jjb.py)
  data/work/dem/*_20m_2025.tif              DEMs (from build_dem.py)

Output
  data/processed/peaks.geojson, data/processed/peaks.csv

Snapping: every candidate moves to the highest DEM cell within a source-specific radius, because
labels and gazetteer points are rarely exactly on the summit, and the skyline renderer needs the
label to sit on the terrain it draws. The original coordinate and the snap distance are kept.

Merging (in source priority order OSM -> MOI -> 經建版), a candidate joins an existing peak when
  * a name matches (name or alt name) and summits are within NAME_MATCH_M, or
  * summits land on (almost) the same DEM cell (<= SAME_SUMMIT_M) — names then become alt names.
"""
from __future__ import annotations

import csv
import json
import math
import re
import sys
from dataclasses import dataclass, field

import numpy as np
import rasterio
from pyproj import Transformer
from rasterio.windows import Window

from common import EPSG_WGS84, PROCESSED, RAW, WORK, write_json

# (initial search radius, max hill-climb distance) per source. OSM summits are usually within tens of
# metres; MOI gazetteer points are off by a median 67 m (p75 215 m) vs OSM; 經建版 labels sit
# beside the summit symbol (median 72 m, p90 204 m).
SNAP_RADIUS_M = {"osm": (60, 200), "moi": (150, 600), "jjb": (200, 600)}
NAME_MATCH_M = 1500
SAME_SUMMIT_M = 45
PEAK_SUFFIX = re.compile(r"(山|峰|嶺|岳|崙|尖|嶂|岡|崗|頂)$")
NOT_PEAK = re.compile(r"(山脈|山系|山地|山區|斷崖|露岩|丘陵|台地|臺地)$")
PUA = re.compile("[-]")  # Big5 extension glyphs that no web font can render


def latest(pattern: str):
    files = sorted(RAW.glob(pattern))
    if not files:
        sys.exit(f"missing input: data/raw/{pattern}")
    return files[-1]


def norm(name: str) -> str:
    name = re.sub(r"\s+", "", name or "")
    return name.replace("（", "(").replace("）", ")").strip("()")


class Dems:
    """Point sampling / summit search over the DEMs (main island first, Copernicus islands last)."""

    FILES = ("taiwan_20m_2025", "penghu_20m_2025", "kinmen_20m_2025", "islands_cop30")

    def __init__(self) -> None:
        self.dems = []
        for stem in self.FILES:
            ds = rasterio.open(WORK / "dem" / f"{stem}.tif")
            fwd = Transformer.from_crs(EPSG_WGS84, ds.crs, always_xy=True)
            inv = Transformer.from_crs(ds.crs, EPSG_WGS84, always_xy=True)
            self.dems.append((stem.split("_")[0], ds, fwd, inv, ds.crs.to_epsg()))

    @staticmethod
    def cell_m(ds, lat: float) -> tuple[float, float]:
        if ds.crs.is_geographic:
            return ds.res[0] * 111_320 * math.cos(math.radians(lat)), ds.res[1] * 110_574
        return ds.res[0], ds.res[1]

    def snap(self, lon: float, lat: float, radius_m: float, climb_m: float):
        """Summit search: highest cell within radius_m, then steepest-ascent hill-climb to a local
        maximum. Returns (dem, epsg, x, y, lon, lat, ele, ok); ok=False when the climb would leave
        climb_m (the point is not near any summit) — the source location is then kept."""
        for name, ds, fwd, inv, epsg in self.dems:
            x, y = fwd.transform(lon, lat)
            b = ds.bounds
            if not (b.left <= x < b.right and b.bottom <= y < b.top):
                continue
            row, col = ds.index(x, y)
            cx, cy = self.cell_m(ds, lat)
            R = int(math.ceil(climb_m / min(cx, cy))) + 1
            r0, c0 = max(row - R, 0), max(col - R, 0)
            r1, c1 = min(row + R + 1, ds.height), min(col + R + 1, ds.width)
            win = ds.read(1, window=Window(c0, r0, c1 - c0, r1 - r0)).astype(np.float64)
            win[win == ds.nodata] = -np.inf
            rr, cc = np.mgrid[r0:r1, c0:c1]
            dist = np.hypot((rr - row) * cy, (cc - col) * cx)
            start = np.where(dist <= radius_m, win, -np.inf)
            if not np.isfinite(start).any():
                continue
            i, j = np.unravel_index(int(np.argmax(start)), start.shape)
            ok = True
            while True:  # hill-climb on the 8-neighbourhood
                if i in (0, win.shape[0] - 1) or j in (0, win.shape[1] - 1) or dist[i, j] > climb_m:
                    ok = False
                    break
                nb = win[i - 1:i + 2, j - 1:j + 2]
                di, dj = np.unravel_index(int(np.argmax(nb)), nb.shape)
                if nb[di, dj] <= win[i, j]:
                    break
                i, j = i + di - 1, j + dj - 1
            if not ok:
                si, sj = row - r0, col - c0
                ele = win[si, sj]
                ele = None if not np.isfinite(ele) else float(ele)
                return name, epsg, x, y, lon, lat, ele, False
            sx, sy = ds.xy(r0 + i, c0 + j)
            slon, slat = inv.transform(sx, sy)
            return name, epsg, sx, sy, slon, slat, float(win[i, j]), True
        return None


@dataclass
class Peak:
    name: str
    lon: float
    lat: float
    src_lon: float
    src_lat: float
    snap_m: float | None
    dem: str | None = None
    snap_ok: bool = True
    epsg: int | None = None
    x: float | None = None
    y: float | None = None
    dem_ele: float | None = None
    ele: float | None = None
    name_en: str | None = None
    alt_names: list[str] = field(default_factory=list)
    sources: list[str] = field(default_factory=list)
    osm_id: int | None = None
    wikidata: str | None = None
    county: str | None = None
    town: str | None = None

    def names(self) -> set[str]:
        return {self.name, *self.alt_names}

    def add_alt(self, *names: str) -> None:
        for n in names:
            n = norm(n)
            if n and n not in self.names():
                self.alt_names.append(n)


def dist_m(a_lon, a_lat, b_lon, b_lat) -> float:
    k = math.cos(math.radians((a_lat + b_lat) / 2))
    return math.hypot((a_lon - b_lon) * k, a_lat - b_lat) * 111_320


def make(dems: Dems, name: str, lon: float, lat: float, src: str) -> Peak:
    s = dems.snap(lon, lat, *SNAP_RADIUS_M[src])
    if s is None:  # outside every DEM
        return Peak(norm(name), lon, lat, lon, lat, None, snap_ok=False, sources=[src])
    dem, epsg, x, y, slon, slat, ele, ok = s
    nd = 6 if epsg == EPSG_WGS84 else 1
    return Peak(name=norm(name), lon=slon, lat=slat, src_lon=lon, src_lat=lat,
                snap_m=round(dist_m(lon, lat, slon, slat), 1) if ok else None,
                dem=dem, snap_ok=ok, epsg=epsg, x=round(x, nd), y=round(y, nd),
                dem_ele=None if ele is None else round(ele, 1), sources=[src])


class Index:
    """Grid bucket index (~0.02°) for neighbour lookup."""

    def __init__(self) -> None:
        self.cells: dict[tuple[int, int], list[Peak]] = {}
        self.all: list[Peak] = []

    @staticmethod
    def key(lon, lat):
        return int(lon // 0.02), int(lat // 0.02)

    def add(self, p: Peak) -> None:
        self.cells.setdefault(self.key(p.lon, p.lat), []).append(p)
        self.all.append(p)

    def near(self, lon, lat):
        kx, ky = self.key(lon, lat)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                yield from self.cells.get((kx + dx, ky + dy), [])

    def match(self, c: Peak, alt: list[str]) -> Peak | None:
        names = {c.name, *alt}
        best, best_d = None, None
        for p in self.near(c.lon, c.lat):
            d = dist_m(p.lon, p.lat, c.lon, c.lat)
            if (names & p.names() and d <= NAME_MATCH_M) or d <= SAME_SUMMIT_M:
                if best_d is None or d < best_d:
                    best, best_d = p, d
        return best


def merge(idx: Index, c: Peak, alt: list[str], **extra) -> None:
    p = idx.match(c, alt)
    if p is None:
        c.add_alt(*alt)
        for k, v in extra.items():
            setattr(c, k, v)
        idx.add(c)
        return
    if c.sources[0] not in p.sources:
        p.sources.append(c.sources[0])
    p.add_alt(c.name, *alt)
    for k, v in extra.items():
        if getattr(p, k) in (None, ""):
            setattr(p, k, v)


def to_float(v):
    try:
        return round(float(str(v).replace("m", "").strip()), 1)
    except (TypeError, ValueError):
        return None


def main() -> None:
    dems = Dems()
    idx = Index()
    stats = {}

    # 1. OSM
    osm = json.loads(latest("osm/osm-peaks-*.json").read_text(encoding="utf-8"))["elements"]
    n = 0
    for e in osm:
        t = e.get("tags", {})
        name = t.get("name:zh-Hant") or t.get("name:zh") or t.get("name")
        if not name or t.get("natural") not in ("peak", "volcano", "hill"):
            continue
        c = make(dems, name, e["lon"], e["lat"], "osm")
        alt = [norm(t[k]) for k in ("name", "name:zh", "old_name", "alt_name:zh") if t.get(k)]
        alt += [norm(a) for a in re.split(r"[;；、]", t.get("alt_name", "")) if a.strip()]
        alt = [a for a in alt if a and a != c.name]
        merge(idx, c, alt, osm_id=e["id"], wikidata=t.get("wikidata"),
              ele=to_float(t.get("ele")), name_en=t.get("name:en"))
        n += 1
    stats["osm_in"] = n

    # 2. MOI gazetteer
    rows = list(csv.DictReader(open(latest("geonames/moi-natural-*.csv"), encoding="utf-8-sig")))
    n = skipped = 0
    for r in rows:
        name = norm(r["PlaceName"])
        if not PEAK_SUFFIX.search(name) or NOT_PEAK.search(name):
            continue
        if not r["Longitude"] or not r["Latitude"]:
            skipped += 1
            continue
        c = make(dems, name, float(r["Longitude"]), float(r["Latitude"]), "moi")
        alt = [norm(a) for a in re.split(r"[、,，;；/]", r.get("AnotherName", "")) if a.strip()]
        merge(idx, c, alt, county=r["County"] or None, town=r["Town"] or None,
              name_en=r.get("CommonPhonetic") or None)
        n += 1
    stats["moi_in"], stats["moi_no_coords"] = n, skipped

    # 3. 經建版 labels
    jjb = json.loads((WORK / "jjb" / "jjb_points.geojson").read_text(encoding="utf-8"))["features"]
    n = pua = 0
    for f in jjb:
        pr = f["properties"]
        if pr["kind"] != "name":
            continue
        name = norm(pr["name"])
        if not PEAK_SUFFIX.search(name) or NOT_PEAK.search(name):
            continue
        lon, lat = f["geometry"]["coordinates"]
        c = make(dems, name, lon, lat, "jjb")
        if PUA.search(name):
            # Only usable as an alt name of an already-known peak; never as a display name.
            p = idx.match(c, [])
            if p is not None and "jjb" not in p.sources:
                p.sources.append("jjb")
            pua += 1
            continue
        merge(idx, c, [])
        n += 1
    stats["jjb_in"], stats["jjb_pua_skipped"] = n, pua

    peaks = sorted(idx.all, key=lambda p: -(p.dem_ele or p.ele or 0))
    for i, p in enumerate(peaks):
        p.alt_names = [a for a in p.alt_names if not PUA.search(a)]
    stats["peaks_out"] = len(peaks)
    stats["no_dem"] = sum(1 for p in peaks if p.dem is None)
    stats["snap_failed"] = {}
    for p in peaks:
        if p.dem is not None and not p.snap_ok:
            stats["snap_failed"][p.sources[0]] = stats["snap_failed"].get(p.sources[0], 0) + 1
    stats["by_sources"] = {}
    for p in peaks:
        k = "+".join(p.sources)
        stats["by_sources"][k] = stats["by_sources"].get(k, 0) + 1

    feats, cols = [], ["id", "name", "name_en", "alt_names", "ele", "dem_ele", "lon", "lat",
                       "dem", "epsg", "x", "y", "src_lon", "src_lat", "snap_m", "snap_ok", "sources",
                       "osm_id", "wikidata", "county", "town"]
    PROCESSED.mkdir(parents=True, exist_ok=True)
    with open(PROCESSED / "peaks.csv", "w", encoding="utf-8-sig", newline="") as fcsv:
        w = csv.writer(fcsv)
        w.writerow(cols)
        for i, p in enumerate(peaks, 1):
            d = {**p.__dict__, "id": f"pk{i:05d}"}
            d["lon"], d["lat"] = round(p.lon, 6), round(p.lat, 6)
            props = {k: d[k] for k in cols if k not in ("lon", "lat")}
            feats.append({"type": "Feature", "properties": props,
                          "geometry": {"type": "Point", "coordinates": [d["lon"], d["lat"]]}})
            w.writerow(["|".join(v) if isinstance(v := d[k], list) else ("" if v is None else v) for k in cols])
    write_json(PROCESSED / "peaks.geojson", {"type": "FeatureCollection", "features": feats})
    write_json(PROCESSED / "peaks_stats.json", stats)
    print(json.dumps(stats, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
