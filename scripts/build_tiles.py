"""Cut the DEMs into a multi-resolution terrain tile pyramid for the web viewer.

Input : data/work/dem/*.tif (from build_dem.py)
Output: web/public/terrain/{level}/{col}_{row}.gz + web/public/terrain/index.json

Grid: one EPSG:3826 grid for every island (Kinmen/Matsu are resampled from their own CRS; the
TM zone-121 scale error there is ~0.1%, far below what a skyline can show).
  level k cell size = 20 * 2^k m, k = 0..LEVELS-1, tiles are TILE x TILE cells.
  level 0 cell edges coincide with the MOI main-island grid, so main-island L0 is copied verbatim.
  level k+1 = 2x2 mean of level k.

Tile encoding (TILE*TILE codes, row-major, north row first):
  code 0        -> sea / no data, height 0 m
  code c >= 1   -> height = c * 0.25 - 100 m   (0.25 m steps; 0.1 m only cost 15% more bytes for
                   detail no skyline can show)
  residual = (code - pred) mod 65536, pred = left + up - upleft (first row: left, first col: up,
  origin: 0). The payload is all residual high bytes followed by all low bytes, then gzip'd
  (byte planes deflate ~13% better than interleaved uint16).
Tiles that are entirely sea are not written; the client treats a missing tile as sea.

Processing streams one level-0 strip (TILE rows) at a time and feeds 2x2-downsampled halves to the
next level, so memory stays small.
"""
from __future__ import annotations

import gzip
import json
import shutil

import numpy as np
import rasterio
from rasterio.warp import Resampling, reproject, transform_bounds
from rasterio.windows import Window

from common import ROOT, WORK

OUT = ROOT / "web" / "public" / "terrain"
X0 = -53830.0        # west edge; == 150970 - 40*5120, aligned to the MOI main-island grid
YTOP = 2927170.0     # north edge; == 2799170 + 25*5120
CELL0 = 20.0
TILE = 256
LEVELS = 6
COLS0 = 96           # level-0 tile columns (multiple of 2^(LEVELS-1))
ROWS0 = 128          # level-0 tile rows
NODATA = -32767.0
VERSION = 1

SOURCES = ["taiwan_20m_2025", "penghu_20m_2025", "kinmen_20m_2025", "islands_cop30"]


QUANT = 0.25
OFFSET = 100.0


def to_codes(tile: np.ndarray) -> np.ndarray:
    h = np.nan_to_num(tile, nan=0.0)
    return np.where(np.isnan(tile), 0, np.clip(np.round((h + OFFSET) / QUANT), 1, 65535)).astype(np.int64)


def predict(code: np.ndarray) -> np.ndarray:
    pred = np.zeros_like(code)
    pred[1:, 1:] = code[1:, :-1] + code[:-1, 1:] - code[:-1, :-1]
    pred[0, 1:] = code[0, :-1]
    pred[1:, 0] = code[:-1, 0]
    return pred


def encode(tile: np.ndarray) -> bytes | None:
    """float32 heights (NaN = sea) -> encoded tile bytes, or None when all sea."""
    code = to_codes(tile)
    if not code.any():
        return None
    res = ((code - predict(code)) & 0xFFFF).astype(np.uint16)
    payload = (res >> 8).astype(np.uint8).tobytes() + (res & 0xFF).astype(np.uint8).tobytes()
    return gzip.compress(payload, compresslevel=9, mtime=0)


def decode(data: bytes) -> np.ndarray:
    """Inverse of encode (used by tests / checks). Returns float32 heights, sea = 0."""
    raw = np.frombuffer(gzip.decompress(data), np.uint8)
    n = TILE * TILE
    res = ((raw[:n].astype(np.int64) << 8) | raw[n:]).reshape(TILE, TILE)
    code = np.zeros_like(res)
    for r in range(TILE):
        for c in range(TILE):
            if r and c:
                p = code[r, c - 1] + code[r - 1, c] - code[r - 1, c - 1]
            elif c:
                p = code[r, c - 1]
            elif r:
                p = code[r - 1, c]
            else:
                p = 0
            code[r, c] = (res[r, c] + p) & 0xFFFF
    return np.where(code == 0, 0.0, code * QUANT - OFFSET).astype(np.float32)


def downsample(strip: np.ndarray) -> np.ndarray:
    """2x2 mean, sea counted as 0 m (it is sea level); all-sea blocks stay NaN."""
    h, w = strip.shape
    s = strip.reshape(h // 2, 2, w // 2, 2)
    sea = np.isnan(s).all(axis=(1, 3))
    m = np.nan_to_num(s, nan=0.0).mean(axis=(1, 3), dtype=np.float64).astype(np.float32)
    m[sea] = np.nan
    return m


class Level:
    def __init__(self, k: int, index: dict) -> None:
        self.k = k
        self.cell = CELL0 * 2 ** k
        self.cols = COLS0 >> k
        self.pending: list[np.ndarray] = []
        self.row = 0
        self.index = index
        self.bytes = 0
        (OUT / str(k)).mkdir(parents=True, exist_ok=True)

    def emit(self, strip: np.ndarray) -> np.ndarray:
        """Write the tiles of one full strip; return its 2x2-downsampled version."""
        names = []
        for c in range(self.cols):
            data = encode(strip[:, c * TILE:(c + 1) * TILE])
            if data is None:
                continue
            (OUT / str(self.k) / f"{c}_{self.row}.gz").write_bytes(data)
            names.append(c)
            self.bytes += len(data)
        if names:
            self.index.setdefault(str(self.k), {})[str(self.row)] = names
        self.row += 1
        return downsample(strip)


def read_strip(srcs, row: int) -> np.ndarray:
    """Level-0 strip `row` (TILE rows x COLS0*TILE cols) in EPSG:3826, NaN = sea."""
    width = COLS0 * TILE
    top = YTOP - row * TILE * CELL0
    tr = rasterio.Affine(CELL0, 0, X0, 0, -CELL0, top)
    out = np.full((TILE, width), np.nan, np.float32)
    bottom = top - TILE * CELL0
    for name, ds, b in srcs:
        if b[1] >= top or b[3] <= bottom:
            continue
        if name == "taiwan_20m_2025":
            # Same grid: copy cells directly, no resampling.
            col_off = round((X0 - ds.transform.c) / CELL0)
            row_off = round((ds.transform.f - top) / CELL0)
            a = ds.read(1, window=Window(col_off, row_off, width, TILE), boundless=True, fill_value=NODATA)
            a = np.where(a == NODATA, np.nan, a).astype(np.float32)
        else:
            a = np.full((TILE, width), np.nan, np.float32)
            reproject(rasterio.band(ds, 1), a, src_nodata=NODATA, dst_transform=tr, dst_crs="EPSG:3826",
                      dst_nodata=np.nan, resampling=Resampling.bilinear)
        fill = np.isnan(out) & ~np.isnan(a)
        out[fill] = a[fill]
    return out


def main() -> None:
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)
    srcs = []
    for stem in SOURCES:
        ds = rasterio.open(WORK / "dem" / f"{stem}.tif")
        srcs.append((stem, ds, transform_bounds(ds.crs, "EPSG:3826", *ds.bounds, densify_pts=21)))
    index: dict = {}
    levels = [Level(k, index) for k in range(LEVELS)]
    for r in range(ROWS0):
        strip = read_strip(srcs, r)
        k = 0
        while True:
            half = levels[k].emit(strip)
            if k + 1 == LEVELS:
                break
            levels[k + 1].pending.append(half)
            if len(levels[k + 1].pending) < 2:
                break
            strip = np.vstack(levels[k + 1].pending)
            levels[k + 1].pending = []
            k += 1
        if r % 16 == 15:
            print(f"  strip {r + 1}/{ROWS0}")
    manifest = {
        "version": VERSION, "crs": "EPSG:3826", "x0": X0, "ytop": YTOP, "cell0": CELL0,
        "tile": TILE, "levels": LEVELS,
        "encoding": "gzip(hi-plane+lo-plane of (code - (left+up-upleft)) mod 2^16); h = c==0 ? 0 : c*q-offset",
        "quant": QUANT, "offset": OFFSET,
        "tiles": index,  # level -> row -> [cols]
        "attribution": [
            "內政部 2025年版全臺灣20公尺網格數值地形模型 (政府資料開放授權條款第1版)",
            "Copernicus GLO-30 DEM: © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 "
            "provided under COPERNICUS by the European Union and ESA",
        ],
    }
    (OUT / "index.json").write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")),
                                    encoding="utf-8")
    for lv in levels:
        n = sum(len(v) for v in index.get(str(lv.k), {}).values())
        print(f"level {lv.k} ({lv.cell:.0f} m): {n} tiles, {lv.bytes / 1e6:.1f} MB")
    print(f"total {sum(lv.bytes for lv in levels) / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
