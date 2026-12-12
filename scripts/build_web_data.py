"""Export data/processed/peaks.geojson as a compact columnar JSON for the web viewer.

Output: web/public/data/peaks.json
  { "n": count, "name": [...], "alt": ["別名|別名", ...], "ele": [...m], "x": [...], "y": [...],
    "lon": [...], "lat": [...], "osm": [...] }
x/y are EPSG:3826 for every peak (also Penghu/Kinmen/Matsu), matching the terrain tile grid.
Sorted by elevation, highest first (the label placer relies on nothing else).
"""
from __future__ import annotations

import json

from pyproj import Transformer

from common import PROCESSED, ROOT

OUT = ROOT / "web" / "public" / "data" / "peaks.json"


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
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"n": len(rows), **cols}, ensure_ascii=False, separators=(",", ":")),
                   encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)}: {len(rows)} peaks, {OUT.stat().st_size / 1e3:.0f} KB")


if __name__ == "__main__":
    main()
