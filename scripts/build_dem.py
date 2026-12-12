"""Normalise the MOI 2025 20 m DEMs and patch their gaps with Copernicus GLO-30.

Inputs
  data/raw/dem/moi-2025/{taiwan,penghu,kinmen}.zip       內政部 2025 不分幅 20 m DEM
  data/raw/dem/copernicus-glo30/*.tif                     Copernicus GLO-30 1°×1° tiles (EPSG:4326, EGM2008)

Outputs (data/work/dem/)
  taiwan_20m_2025.tif           EPSG:3826, MOI + Copernicus fill (see below)
  taiwan_20m_2025_fillmask.tif  uint8: 1 = cell filled from Copernicus
  penghu_20m_2025.tif           EPSG:3825
  kinmen_20m_2025.tif           EPSG:3825
  islands_cop30.tif             EPSG:4326, Copernicus only, clipped to 馬祖 / 烏坵 / 彭佳嶼群
  dem_summary.json

Why
  * The MOI files say "GCS_WGS_1984" in their WKT although they are TM projections, and
    Penghu/Kinmen use the zone-119 TM (EPSG:3825) while the main island uses zone 121 (EPSG:3826).
    We stamp the right EPSG so downstream code never has to guess.
  * MOI 2025 (and 2021) has a ~155 km² hole around 加里山/鹿場大山 and omits 龜山島, 綠島, 基隆嶼.
    The per-county sheet files have the same hole, so it is missing at source. We fill those cells
    from Copernicus, shifted by the median MOI−Copernicus difference in a ring around each region
    (Copernicus is a surface model incl. canopy; the shift removes the bulk of that bias).
"""
from __future__ import annotations

import math
import tempfile
import zipfile
from pathlib import Path

import numpy as np
import rasterio
from rasterio.crs import CRS
from rasterio.features import rasterize, shapes
from rasterio.merge import merge
from rasterio.transform import array_bounds
from rasterio.warp import Resampling, reproject, transform_bounds
from rasterio.windows import Window, from_bounds

from common import RAW, WORK, write_json

MOI = {  # name: (zip, EPSG)
    "taiwan": ("taiwan.zip", 3826),
    "penghu": ("penghu.zip", 3825),
    "kinmen": ("kinmen.zip", 3825),
}
NODATA = -32767.0
COP_DIR = RAW / "dem" / "copernicus-glo30"
OUT = WORK / "dem"

# Islands inside the main-island raster extent that MOI leaves empty (lon/lat w, s, e, n).
FILL_ISLANDS = {
    "龜山島": (121.93, 24.83, 121.97, 24.86),
    "綠島": (121.45, 22.62, 121.53, 22.70),
    "基隆嶼": (121.77, 25.18, 121.80, 25.20),
}
# Islands outside every MOI raster -> islands_cop30.tif. Boxes are tight so no mainland coast leaks in.
OUTER_ISLANDS = {
    "馬祖_南北竿": (119.88, 26.13, 120.05, 26.30),
    "馬祖_亮島": (119.97, 26.32, 120.01, 26.35),
    "馬祖_東引": (120.46, 26.34, 120.53, 26.40),
    "馬祖_莒光": (119.90, 25.92, 120.02, 26.00),
    "烏坵": (119.43, 24.96, 119.48, 25.00),
    "大膽二膽": (118.15, 24.36, 118.20, 24.40),
    "彭佳嶼群": (122.05, 25.40, 122.15, 25.65),
}
MIN_HOLE_KM2 = 0.2
RING_M = 1000
PROFILE = dict(driver="GTiff", tiled=True, blockxsize=512, blockysize=512,
               compress="deflate", predictor=3, zlevel=6)


def cop_tiles() -> list[Path]:
    tiles = sorted(COP_DIR.glob("Copernicus_DSM_COG_10_*_DEM.tif"))
    if not tiles:
        raise SystemExit(f"no Copernicus tiles in {COP_DIR}")
    return tiles


def cop_mosaic_for(bounds_lonlat):
    """Merge Copernicus tiles covering a lon/lat box. Returns (array, transform)."""
    w, s, e, n = bounds_lonlat
    srcs = [rasterio.open(p) for p in cop_tiles()]
    srcs = [d for d in srcs if not (d.bounds.right <= w or d.bounds.left >= e
                                    or d.bounds.top <= s or d.bounds.bottom >= n)]
    if not srcs:
        raise SystemExit(f"no Copernicus tile covers {bounds_lonlat}")
    arr, tr = merge(srcs, bounds=(w, s, e, n), nodata=NODATA)
    for d in srcs:
        d.close()
    return arr[0].astype(np.float32), tr


def read_moi(name: str, zname: str, epsg: int):
    with tempfile.TemporaryDirectory(dir=WORK) as tmp:
        with zipfile.ZipFile(RAW / "dem" / "moi-2025" / zname) as z:
            z.extractall(tmp)
        with rasterio.open(next(Path(tmp).glob("*.tif"))) as s:
            got, want = s.crs.to_dict(), CRS.from_epsg(epsg).to_dict()
            for key in ("lon_0", "k", "x_0"):
                if abs(float(got.get(key, 0)) - float(want[key])) > 1e-9:
                    raise SystemExit(f"{name}: {key}={got.get(key)} but EPSG:{epsg} has {want[key]}")
            return s.read(1), s.profile


def interior_holes(data: np.ndarray, transform) -> list[dict]:
    """Nodata polygons (traced at 100 m) that do not touch the raster edge, i.e. holes inside land."""
    f = 5
    small = data[::f, ::f] == NODATA
    tr = transform * transform.scale(f, f)
    h, w = small.shape
    holes = []
    for geom, _ in shapes(small.astype(np.uint8), mask=small, transform=tr, connectivity=4):
        ring = geom["coordinates"][0]
        cols = [(x - tr.c) / tr.a for x, _ in ring]
        rows = [(y - tr.f) / tr.e for _, y in ring]
        if min(cols) <= 0 or min(rows) <= 0 or max(cols) >= w or max(rows) >= h:
            continue
        area = abs(sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(ring, ring[1:]))) / 2 / 1e6
        if area >= MIN_HOLE_KM2:
            holes.append({"geometry": geom, "area_km2": round(area, 2)})
    return holes


def fill_region(data, profile, fillmask, bounds_tm, select, label) -> dict:
    """Fill nodata cells of `data` inside bounds_tm (+ring) from Copernicus. `select(win, cop, rows, cols)`
    returns a bool array of cells to fill."""
    tr = profile["transform"]
    pad = RING_M
    w, s, e, n = bounds_tm[0] - pad, bounds_tm[1] - pad, bounds_tm[2] + pad, bounds_tm[3] + pad
    win = from_bounds(w, s, e, n, tr).round_offsets().round_lengths()
    win = win.intersection(Window(0, 0, profile["width"], profile["height"]))
    r0, c0, hh, ww = win.row_off, win.col_off, win.height, win.width
    sub = data[r0:r0 + hh, c0:c0 + ww]
    sub_tr = rasterio.windows.transform(win, tr)
    crs = profile["crs"]
    cop_src, cop_tr = cop_mosaic_for(transform_bounds(crs, "EPSG:4326", w, s, e, n, densify_pts=21))
    cop = np.full(sub.shape, NODATA, np.float32)
    reproject(cop_src, cop, src_transform=cop_tr, src_crs="EPSG:4326", src_nodata=NODATA,
              dst_transform=sub_tr, dst_crs=crs, dst_nodata=NODATA, resampling=Resampling.bilinear)
    target = select(sub, cop, sub_tr) & (sub == NODATA) & (cop != NODATA)
    # Vertical shift from the ring of cells where both models are valid.
    both = (sub != NODATA) & (cop != NODATA) & (cop > 1)
    offset = float(np.median(sub[both] - cop[both])) if both.sum() > 200 else 0.0
    sub[target] = cop[target] + offset
    fillmask[r0:r0 + hh, c0:c0 + ww][target] = 1
    return {"region": label, "cells": int(target.sum()), "km2": round(target.sum() * 400 / 1e6, 2),
            "vertical_offset_m": round(offset, 2), "ring_cells": int(both.sum())}


def write(path: Path, data, profile, **extra) -> None:
    p = {**profile, **PROFILE, **extra}
    with rasterio.open(path, "w", **p) as d:
        d.write(data, 1)


def describe(path: Path, data, profile, epsg) -> dict:
    valid = data[data != NODATA]
    west, south, east, north = array_bounds(profile["height"], profile["width"], profile["transform"])
    return {
        "file": path.name, "epsg": epsg, "width": profile["width"], "height": profile["height"],
        "res": abs(profile["transform"].a), "bounds_wsen": [west, south, east, north],
        "min_m": round(float(valid.min()), 2), "max_m": round(float(valid.max()), 2),
        "valid_pct": round(100 * valid.size / data.size, 2),
        "size_mb": round(path.stat().st_size / 1e6, 1),
    }


def build_taiwan(summary: dict) -> None:
    data, profile = read_moi("taiwan", *MOI["taiwan"])
    profile.update(crs=CRS.from_epsg(3826), nodata=NODATA)
    fillmask = np.zeros(data.shape, np.uint8)
    fills = []
    for i, hole in enumerate(interior_holes(data, profile["transform"])):
        xs = [x for x, _ in hole["geometry"]["coordinates"][0]]
        ys = [y for _, y in hole["geometry"]["coordinates"][0]]
        geom = hole["geometry"]

        def select(sub, cop, sub_tr, geom=geom):
            # the traced polygon is coarse (100 m); dilate by including every nodata cell in its bbox
            inside = rasterize([geom], out_shape=sub.shape, transform=sub_tr, all_touched=True).astype(bool)
            return inside | (sub == NODATA) & (cop > 1)
        fills.append(fill_region(data, profile, fillmask, (min(xs), min(ys), max(xs), max(ys)),
                                 select, f"interior_hole_{i}") | {"traced_km2": hole["area_km2"]})
    from pyproj import Transformer
    to_tm = Transformer.from_crs(4326, 3826, always_xy=True)
    for label, (w, s, e, n) in FILL_ISLANDS.items():
        x0, y0 = to_tm.transform(w, s)
        x1, y1 = to_tm.transform(e, n)
        box = (x0 + RING_M, y0 + RING_M, x1 - RING_M, y1 - RING_M)  # fill_region pads by RING_M again
        box = (min(box[0], (x0 + x1) / 2), min(box[1], (y0 + y1) / 2),
               max(box[2], (x0 + x1) / 2), max(box[3], (y0 + y1) / 2))

        def select(sub, cop, sub_tr, b=(x0, y0, x1, y1)):
            rows, cols = np.mgrid[0:sub.shape[0], 0:sub.shape[1]]
            xs = sub_tr.c + (cols + 0.5) * sub_tr.a
            ys = sub_tr.f + (rows + 0.5) * sub_tr.e
            return (xs >= b[0]) & (xs <= b[2]) & (ys >= b[1]) & (ys <= b[3]) & (cop > 0.5)
        fills.append(fill_region(data, profile, fillmask, (x0, y0, x1, y1), select, label))
    for f in fills:
        print("  fill", f)
    path = OUT / "taiwan_20m_2025.tif"
    write(path, data, profile)
    write(OUT / "taiwan_20m_2025_fillmask.tif", fillmask, profile, dtype="uint8", nodata=None, predictor=1)
    summary["taiwan"] = describe(path, data, profile, 3826) | {"filled_from_copernicus": fills}


def build_moi_plain(name: str, summary: dict) -> None:
    zname, epsg = MOI[name]
    data, profile = read_moi(name, zname, epsg)
    profile.update(crs=CRS.from_epsg(epsg), nodata=NODATA)
    path = OUT / f"{name}_20m_2025.tif"
    write(path, data, profile)
    summary[name] = describe(path, data, profile, epsg)


def build_outer_islands(summary: dict) -> None:
    w = min(b[0] for b in OUTER_ISLANDS.values())
    s = min(b[1] for b in OUTER_ISLANDS.values())
    e = max(b[2] for b in OUTER_ISLANDS.values())
    n = max(b[3] for b in OUTER_ISLANDS.values())
    # Global grid aligned to the Copernicus pixel grid; each island box is merged and pasted in.
    with rasterio.open(cop_tiles()[0]) as t0:
        res, ox, oy = t0.res[0], t0.transform.c, t0.transform.f
    c0 = math.floor((w - ox) / res)
    r0 = math.floor((oy - n) / res)
    tr = rasterio.Affine(res, 0, ox + c0 * res, 0, -res, oy - r0 * res)
    width = math.ceil((e - tr.c) / res)
    height = math.ceil((tr.f - s) / res)
    arr = np.full((height, width), NODATA, np.float32)
    for bw, bs, be, bn in OUTER_ISLANDS.values():
        col = math.floor((bw - tr.c) / res)
        row = math.floor((tr.f - bn) / res)
        win = Window(col, row, math.ceil((be - tr.c) / res) - col, math.ceil((tr.f - bs) / res) - row)
        wb = rasterio.windows.bounds(win, tr)
        srcs = [rasterio.open(p) for p in cop_tiles()]
        srcs = [d for d in srcs if not (d.bounds.right <= wb[0] or d.bounds.left >= wb[2]
                                        or d.bounds.top <= wb[1] or d.bounds.bottom >= wb[3])]
        part, _ = merge(srcs, bounds=wb, res=(res, res), nodata=NODATA)
        for d in srcs:
            d.close()
        part = part[0, :win.height, :win.width]
        dst = arr[win.row_off:win.row_off + part.shape[0], win.col_off:win.col_off + part.shape[1]]
        land = part > 0.5
        dst[land] = part[land]
    profile = {"driver": "GTiff", "dtype": "float32", "count": 1, "width": arr.shape[1],
               "height": arr.shape[0], "crs": CRS.from_epsg(4326), "transform": tr, "nodata": NODATA}
    path = OUT / "islands_cop30.tif"
    write(path, arr, profile)
    summary["islands"] = describe(path, arr, profile, 4326) | {
        "source": "Copernicus GLO-30 (EGM2008 heights, surface model)", "regions": list(OUTER_ISLANDS)}


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    summary: dict = {}
    build_taiwan(summary)
    build_moi_plain("penghu", summary)
    build_moi_plain("kinmen", summary)
    build_outer_islands(summary)
    for k, v in summary.items():
        print(k, {kk: vv for kk, vv in v.items() if kk != "filled_from_copernicus"})
    write_json(OUT / "dem_summary.json", summary)


if __name__ == "__main__":
    main()
