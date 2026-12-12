"""Cut ESA WorldCover 2021 into land-cover tiles on the terrain tile grid.

Input : data/raw/landcover/worldcover-2021/*.tif (from fetch_data.py)
        web/public/terrain/ (from build_tiles.py): cover is only made where a terrain tile exists,
        and its sea cells (code 0) mask the cover, so cover and terrain agree exactly
Output: web/public/landcover/{level}/{col}_{row}.gz + web/public/landcover/index.json

Same grid as build_tiles.py: EPSG:3826, level k cell = 20 * 2^k m, TILE x TILE cells per tile.
  level 0  = WorldCover (10 m) mode-resampled (majority of 3x3 points per cell), sea set to 0
  level k+1 = the class covering most of its 2x2 level-k cells, counted exactly from level 0
             (a majority of majorities would drift towards the dominant class)

Tile encoding: TILE*TILE uint8 class codes, row-major, north row first, gzip'd. Codes:
  0 none / sea   1 tree      2 shrub     3 grassland   4 cropland   5 built-up
  6 bare/sparse  7 snow/ice  8 water     9 herb. wetland  10 mangrove  11 moss/lichen
Tiles with no land cover at all are not written; the client falls back to its own estimate there.
"""
from __future__ import annotations

import gzip
import json
import shutil
from pathlib import Path

import numpy as np
import rasterio
from pyproj import Transformer
from rasterio.warp import transform_bounds
from rasterio.windows import Window

from build_tiles import CELL0, COLS0, LEVELS, ROWS0, TILE, X0, YTOP
from common import RAW, ROOT

OUT = ROOT / "web" / "public" / "landcover"
TERRAIN = ROOT / "web" / "public" / "terrain"
WC_DIR = RAW / "landcover" / "worldcover-2021"
VERSION = 1
NCLASS = 12

# WorldCover value -> code
LUT = np.zeros(256, np.uint8)
for value, code in {10: 1, 20: 2, 30: 3, 40: 4, 50: 5, 60: 6, 70: 7, 80: 8, 90: 9, 95: 10, 100: 11}.items():
    LUT[value] = code
CLASSES = ["none", "tree", "shrub", "grassland", "cropland", "built-up", "bare/sparse", "snow/ice",
           "water", "herbaceous wetland", "mangrove", "moss/lichen"]


def counts_of(codes: np.ndarray) -> np.ndarray:
    """(h, w) codes -> (h/2, w/2, NCLASS) uint16 counts of each class in every 2x2 block."""
    h, w = codes.shape
    blocks = codes.reshape(h // 2, 2, w // 2, 2)
    out = np.zeros((h // 2, w // 2, NCLASS), np.uint16)
    for c in range(1, NCLASS):
        out[..., c] = (blocks == c).sum(axis=(1, 3), dtype=np.uint16)
    return out


def majority(counts: np.ndarray) -> np.ndarray:
    """(h, w, NCLASS) counts -> (h, w) codes; 0 where there is no land cover at all."""
    land = counts[..., 1:]
    code = (land.argmax(axis=-1) + 1).astype(np.uint8)
    code[land.sum(axis=-1) == 0] = 0
    return code


class Level:
    def __init__(self, k: int, index: dict, terrain: dict) -> None:
        self.k = k
        self.cols = COLS0 >> k
        self.pending: list[np.ndarray] = []
        self.row = 0
        self.index = index
        self.terrain = terrain.get(str(k), {})
        self.bytes = 0
        (OUT / str(k)).mkdir(parents=True, exist_ok=True)

    def emit(self, codes: np.ndarray) -> None:
        names = []
        have = set(self.terrain.get(str(self.row), []))
        for c in range(self.cols):
            t = codes[:, c * TILE:(c + 1) * TILE]
            if c not in have or not t.any():
                continue
            data = gzip.compress(np.ascontiguousarray(t).tobytes(), compresslevel=9, mtime=0)
            (OUT / str(self.k) / f"{c}_{self.row}.gz").write_bytes(data)
            names.append(c)
            self.bytes += len(data)
        if names:
            self.index.setdefault(str(self.k), {})[str(self.row)] = names
        self.row += 1


def terrain_land(level0_tile: Path) -> np.ndarray:
    """Land mask of a level-0 terrain tile. Its predictor (left + up - upleft) inverts to a 2D
    cumulative sum of the residuals, so this needs no per-cell loop (see build_tiles.decode)."""
    raw = np.frombuffer(gzip.decompress(level0_tile.read_bytes()), np.uint8)
    n = TILE * TILE
    res = ((raw[:n].astype(np.int64) << 8) | raw[n:]).reshape(TILE, TILE)
    code = res.cumsum(axis=0).cumsum(axis=1) & 0xFFFF
    return code != 0


SUB = 3  # sample points per cell edge: 3 x 3 points cover the ~2 x 2 source pixels of a 20 m cell
_TO_LL = Transformer.from_crs("EPSG:3826", "EPSG:4326", always_xy=True)


def read_cover(wcs, col: int, row: int) -> np.ndarray:
    """Level-0 tile (col, row) of WorldCover codes on the terrain grid: per cell, the most common
    class among SUB x SUB evenly spaced points (a mode resampling, done in numpy: GDAL's mode
    takes ~1.5 s per tile)."""
    left = X0 + col * TILE * CELL0
    top = YTOP - row * TILE * CELL0
    f = (np.arange(TILE * SUB) + 0.5) / SUB * CELL0
    lon, lat = _TO_LL.transform(*np.meshgrid(left + f, top - f))
    pts = np.zeros(lon.shape, np.uint8)
    for ds, _ in wcs:
        t = ds.transform
        ci = np.floor((lon - t.c) / t.a).astype(np.int64)
        ri = np.floor((lat - t.f) / t.e).astype(np.int64)
        inside = (ci >= 0) & (ci < ds.width) & (ri >= 0) & (ri < ds.height) & (pts == 0)
        if not inside.any():
            continue
        c0, c1 = ci[inside].min(), ci[inside].max()
        r0, r1 = ri[inside].min(), ri[inside].max()
        src = ds.read(1, window=Window(c0, r0, c1 - c0 + 1, r1 - r0 + 1))
        pts[inside] = src[ri[inside] - r0, ci[inside] - c0]
    codes = LUT[pts].reshape(TILE, SUB, TILE, SUB)
    counts = np.stack([(codes == c).sum(axis=(1, 3)) for c in range(1, NCLASS)], axis=-1)
    out = (counts.argmax(axis=-1) + 1).astype(np.uint8)
    out[counts.sum(axis=-1) == 0] = 0
    return out


def main() -> None:
    terrain = json.loads((TERRAIN / "index.json").read_text(encoding="utf-8"))["tiles"]
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)
    wcs = []
    for path in sorted(WC_DIR.glob("ESA_WorldCover_10m_2021_v200_*_Map.tif")):
        ds = rasterio.open(path)
        wcs.append((ds, transform_bounds(ds.crs, "EPSG:3826", *ds.bounds, densify_pts=21)))
    if not wcs:
        raise SystemExit("no WorldCover tiles in data/raw/landcover/worldcover-2021 (run fetch_data.py)")

    index: dict = {}
    levels = [Level(k, index, terrain) for k in range(LEVELS)]
    hist = np.zeros(NCLASS, np.int64)
    for r in range(ROWS0):
        codes = np.zeros((TILE, COLS0 * TILE), np.uint8)
        for c in terrain.get("0", {}).get(str(r), []):
            t = read_cover(wcs, c, r)
            t[~terrain_land(TERRAIN / "0" / f"{c}_{r}.gz")] = 0
            codes[:, c * TILE:(c + 1) * TILE] = t
        hist += np.bincount(codes.ravel(), minlength=NCLASS)
        levels[0].emit(codes)
        counts = counts_of(codes)
        k = 1
        # every level-k strip yields a half-height strip of counts for level k+1; two make a row
        while True:
            lv = levels[k]
            lv.pending.append(counts)
            if len(lv.pending) < 2:
                break
            strip = np.concatenate(lv.pending, axis=0)
            lv.pending = []
            lv.emit(majority(strip))
            if k + 1 == LEVELS:
                break
            h, w, _ = strip.shape
            counts = strip.reshape(h // 2, 2, w // 2, 2, NCLASS).sum(axis=(1, 3), dtype=np.uint32).astype(np.uint16)
            k += 1
        if r % 16 == 15:
            print(f"  strip {r + 1}/{ROWS0}")

    manifest = {
        "version": VERSION, "crs": "EPSG:3826", "x0": X0, "ytop": YTOP, "cell0": CELL0,
        "tile": TILE, "levels": LEVELS, "encoding": "gzip(uint8 class code per cell)",
        "classes": CLASSES, "tiles": index,
        "attribution": [
            "© ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021) "
            "processed by ESA WorldCover consortium (CC BY 4.0)",
        ],
    }
    (OUT / "index.json").write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")),
                                    encoding="utf-8")
    land = hist[1:].sum()
    print("land cells by class:", ", ".join(f"{CLASSES[c]} {hist[c] / land:.1%}" for c in range(1, NCLASS) if hist[c]))
    for lv in levels:
        n = sum(len(v) for v in index.get(str(lv.k), {}).values())
        print(f"level {lv.k}: {n} tiles, {lv.bytes / 1e6:.1f} MB")
    print(f"total {sum(lv.bytes for lv in levels) / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
