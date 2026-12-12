"""Download every remote source into data/raw/ and record what was fetched in data/sources.lock.json.

    python scripts/fetch_data.py            # fetch what is missing, re-hash everything
    python scripts/fetch_data.py --refresh  # re-download remote sources too (OSM, MOI gazetteer)

Files that already exist are kept (downloads are large and the MOI server drops connections), so
re-running is cheap. Local-only sources (經建版 sheets, GPX) cannot be fetched; they are copied
by hand from the paths listed in LOCAL and only hashed here.
"""
from __future__ import annotations

import argparse
import datetime as dt
import subprocess
import sys
import urllib.parse
from pathlib import Path

from common import DATA, RAW, sha256, write_json

TGOS = "https://www.tgos.tw:443/MDE/VirtualDir_TC/Product"
COP = "https://copernicus-dem-30m.s3.amazonaws.com"
COP_TILES = ["N22_00_E121_00", "N24_00_E118_00", "N24_00_E119_00", "N24_00_E121_00",
             "N25_00_E119_00", "N25_00_E121_00", "N25_00_E122_00", "N26_00_E119_00", "N26_00_E120_00"]
# ESA WorldCover 2021 v200, 10 m land cover, 3x3 degree tiles named by their SW corner (CC BY 4.0)
WC = "https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map"
WC_TILES = ["N21E117", "N21E120", "N24E117", "N24E120"]
OVERPASS_QUERY = ('[out:json][timeout:180];area["ISO3166-1"="TW"][admin_level=2]->.tw;'
                  '(node["natural"~"^(peak|volcano|hill|saddle)$"](area.tw););out body;')

REMOTE = [
    # (dest relative to data/raw, url, note)
    ("dem/moi-2025/taiwan.zip", f"{TGOS}/528530be-0710-431e-954e-2f2f5e98b0c5/不分幅_全台20MDEM(2025).zip",
     "內政部 2025年版全臺灣20公尺網格DTM 不分幅_全台 (data.gov.tw/dataset/176927)"),
    ("dem/moi-2025/penghu.zip", f"{TGOS}/47910269-7315-4cd2-9101-7cdf524b47f5/不分幅_澎湖20MDEM(2025).zip",
     "內政部 2025 不分幅_澎湖"),
    ("dem/moi-2025/kinmen.zip", f"{TGOS}/0e018335-80f1-4489-990c-ecf2bef1a9b6/不分幅_金門20MDEM(2025).zip",
     "內政部 2025 不分幅_金門"),
    ("dem/moi-2025/schema_hdr.zip", f"{TGOS}/342505d1-81bc-490a-8e10-9f7e1ec0ed98/schema_hdr.zip",
     "內政部 DEM 分幅檔頭欄位定義"),
    ("geonames/moi-natural-{date}.csv",
     "https://opdadm.moi.gov.tw/api/v1/no-auth/resource/api/dataset/50ACF0B4-D215-463F-8813-5164027D59D3/"
     "resource/A67A55E9-8E9D-42E1-B73E-E302A32BA8C0/download",
     "內政部 臺灣地區地名資料_自然地理實體類 (data.gov.tw/dataset/40456)"),
    ("osm/osm-peaks-{date}.json", "overpass:" + OVERPASS_QUERY,
     "OpenStreetMap natural=peak|volcano|hill|saddle in Taiwan via Overpass API (ODbL)"),
] + [
    (f"dem/copernicus-glo30/Copernicus_DSM_COG_10_{t}_DEM.tif",
     f"{COP}/Copernicus_DSM_COG_10_{t}_DEM/Copernicus_DSM_COG_10_{t}_DEM.tif",
     "Copernicus GLO-30 DEM tile (gap fill / outer islands)")
    for t in COP_TILES
] + [
    (f"landcover/worldcover-2021/ESA_WorldCover_10m_2021_v200_{t}_Map.tif",
     f"{WC}/ESA_WorldCover_10m_2021_v200_{t}_Map.tif",
     "ESA WorldCover 10 m 2021 v200 land cover tile (CC BY 4.0)")
    for t in WC_TILES
]

LOCAL = [
    # (dest relative to data/raw, origin, note) — copied by hand from the maintainer's machine
    ("jjb-109/jjb-109-25k-gis.zip", "local copy",
     "109年經建版地形圖 1:25000 GIS 資料, 42 sheets (宜蘭–花蓮東部)"),
    ("gpx/validation-waypoints.gpx", "local copy",
     "private GPX with named waypoints (validation only, never published)"),
]


def quote_url(url: str) -> str:
    head, _, tail = url.rpartition("/")
    return f"{head}/{urllib.parse.quote(tail)}"


def curl(args: list[str]) -> None:
    subprocess.run(["curl", "-sS", "-L", "-g", "--retry", "5", "--retry-all-errors", *args], check=True)


def download(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_suffix(dest.suffix + ".part")
    if url.startswith("overpass:"):
        curl(["--max-time", "600", "-A", "MountainScape-data-fetch/0.1",
              "--data-urlencode", "data=" + url[len("overpass:"):], "-o", str(part),
              "https://overpass-api.de/api/interpreter"])
    else:
        # -C - resumes: the MOI server regularly drops large transfers half way.
        for attempt in range(8):
            try:
                curl(["-C", "-", "--max-time", "1800", "-o", str(part), quote_url(url)])
                break
            except subprocess.CalledProcessError:
                print(f"  retry {attempt + 1} ({part.stat().st_size if part.exists() else 0} bytes)")
        else:
            sys.exit(f"failed: {url}")
    part.replace(dest)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--refresh", action="store_true", help="re-download dated sources (OSM, gazetteer)")
    a = ap.parse_args()
    today = dt.date.today().strftime("%Y%m%d")
    lock = []
    for rel, url, note in REMOTE:
        dated = "{date}" in rel
        existing = sorted(RAW.glob(rel.replace("{date}", "*")))
        if existing and not (dated and a.refresh):
            dest = existing[-1]
        else:
            dest = RAW / rel.replace("{date}", today)
            print("fetch", dest.relative_to(RAW))
            download(url, dest)
        lock.append({"path": dest.relative_to(DATA).as_posix(), "url": url, "note": note,
                     "bytes": dest.stat().st_size, "sha256": sha256(dest),
                     "fetched": dt.datetime.fromtimestamp(dest.stat().st_mtime).date().isoformat()})
    for rel, origin, note in LOCAL:
        dest = RAW / rel
        if not dest.exists():
            print(f"missing local source data/raw/{rel} ({note}) — copy it in by hand")
            continue
        lock.append({"path": dest.relative_to(DATA).as_posix(), "origin": origin, "note": note,
                     "bytes": dest.stat().st_size, "sha256": sha256(dest)})
    write_json(DATA / "sources.lock.json", lock)
    print(f"wrote data/sources.lock.json ({len(lock)} files)")


if __name__ == "__main__":
    main()
