"""Export data/processed/peaks.geojson as a compact columnar JSON for the web viewer.

Output: web/public/data/peaks.json
  { "n": count, "name": [...], "alt": ["別名|別名", ...], "ele": [...m], "x": [...], "y": [...],
    "lon": [...], "lat": [...], "osm": [...], "bai": [...], "xiao": [...] }
bai / xiao: rank on the 台灣百岳 / 台灣小百岳 lists (data/lists/*.csv), 0 when not on it.
x/y are EPSG:3826 for every peak (also Penghu/Kinmen/Matsu), matching the terrain tile grid.
Sorted by elevation, highest first (the label placer relies on nothing else).
"""
from __future__ import annotations

import csv
import json
import math
import re

from pyproj import Transformer

from common import PROCESSED, ROOT

OUT = ROOT / "web" / "public" / "data" / "peaks.json"
LISTS = ROOT / "data" / "lists"

# Rough county centres, to tell apart list peaks that share a name (觀音山, 大尖山, ...).
COUNTY = {
    "台北市": (25.08, 121.56), "新北市": (25.0, 121.6), "基隆市": (25.12, 121.72), "桃園市": (24.85, 121.25),
    "新竹縣": (24.7, 121.15), "新竹市": (24.8, 120.97), "苗栗縣": (24.5, 120.9), "台中市": (24.2, 120.9),
    "彰化縣": (24.0, 120.5), "南投縣": (23.85, 120.95), "雲林縣": (23.7, 120.4), "嘉義縣": (23.45, 120.6),
    "嘉義市": (23.48, 120.45), "台南市": (23.1, 120.3), "高雄市": (22.9, 120.5), "屏東縣": (22.5, 120.6),
    "宜蘭縣": (24.6, 121.6), "花蓮縣": (23.8, 121.4), "台東縣": (22.9, 121.1), "澎湖縣": (23.57, 119.6),
    "金門縣": (24.45, 118.38), "連江縣": (26.16, 119.95),
}


def _key(s: str) -> str:
    return re.sub(r"[\s()（）]", "", s).replace("臺", "台")


def tag_list(cols: dict, path, label: str) -> list[int]:
    """Rank (1-100) in a peak list such as 百岳 for each peak, 0 when not on it.

    Each list entry goes to the peak whose name or alt name matches (exactly, or with a place
    prefix / summit suffix such as 大社觀音山, 無雙山基點峰), the closest in elevation, nearest
    its county; entries with no match within 120 m of the listed elevation are reported.
    """
    names = [[_key(cols["name"][i])] + [_key(a) for a in cols["alt"][i].split("|") if a] for i in range(len(cols["name"]))]
    with open(path, encoding="utf-8") as f:
        entries = list(csv.DictReader(f))
    pairs = []  # (score, entry, peak)
    for e, r in enumerate(entries):
        main = _key(r["name"])
        want = [main] + [_key(a) for a in r["alt"].split("|") if a]
        ele = float(r["ele"])
        centres = [COUNTY[c] for c in (_key(c) for c in r["county"].split("、")) if c in COUNTY]
        for i, ns in enumerate(names):
            if abs(cols["ele"][i] - ele) > 120:
                continue
            if ns[0] == main:
                extra = 0
            elif any(n == w for n in ns for w in want):
                extra = 8
            elif any(n.endswith(main) for n in ns):
                extra = 10  # place prefix: 大社觀音山
            elif any(n.startswith(main) for n in ns):
                extra = 12  # summit suffix: 無雙山基點峰
            else:
                continue
            km = min((math.hypot(cols["lat"][i] - la, (cols["lon"][i] - lo) * 0.91) * 111 for la, lo in centres), default=0)
            pairs.append((abs(cols["ele"][i] - ele) + extra + 3 * max(0, km - 40), e, i))
    # best pairs first, so two entries never share a peak
    out = [0] * len(names)
    done = set()
    for _, e, i in sorted(pairs):
        if e in done or out[i]:
            continue
        out[i] = int(entries[e]["rank"])
        done.add(e)
    missing = [r["name"] for e, r in enumerate(entries) if e not in done]
    print(f"{label}: {len(done)} tagged, missing {missing or 'none'}")
    return out


def main() -> None:
    feats = json.loads((PROCESSED / "peaks.geojson").read_text(encoding="utf-8"))["features"]
    to_tm = Transformer.from_crs(4326, 3826, always_xy=True)
    cols = {k: [] for k in ("name", "alt", "ele", "x", "y", "lon", "lat", "osm")}
    rows = []
    for f in feats:
        p = f["properties"]
        lon, lat = f["geometry"]["coordinates"]
        ele = p["dem_ele"] if p["dem_ele"] is not None else p["ele"]
        if ele is None:
            continue
        rows.append((ele, p, lon, lat))
    rows.sort(key=lambda r: -r[0])
    for ele, p, lon, lat in rows:
        x, y = to_tm.transform(lon, lat)
        cols["name"].append(p["name"])
        cols["alt"].append("|".join(p["alt_names"]))
        cols["ele"].append(round(ele))
        cols["x"].append(round(x))
        cols["y"].append(round(y))
        cols["lon"].append(round(lon, 5))
        cols["lat"].append(round(lat, 5))
        cols["osm"].append(p["osm_id"] or 0)
    cols["bai"] = tag_list(cols, LISTS / "baiyue.csv", "百岳")
    cols["xiao"] = tag_list(cols, LISTS / "xiaobaiyue.csv", "小百岳")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"n": len(rows), **cols}, ensure_ascii=False, separators=(",", ":")),
                   encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)}: {len(rows)} peaks, {OUT.stat().st_size / 1e3:.0f} KB")


if __name__ == "__main__":
    main()
