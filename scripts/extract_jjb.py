"""Extract mountain names, spot heights and control points from the 109年經建版 1:25000 map sheets.

Reads straight from the zip (no unpacking). Output: data/work/jjb/jjb_points.geojson
  kind = "name"    第八類註記_黑色 — mountain-name labels (label position, NOT the summit)
  kind = "elev"    ElevP          — spot heights (zv2), no name
  kind = "control" ControlP       — triangulation / control points (zv2), names are empty
"""
from __future__ import annotations

import io
import re
import zipfile

import shapefile
from pyproj import Transformer

from common import EPSG_TM2, EPSG_WGS84, RAW, WORK, write_json, zip_name

SRC = RAW / "jjb-109" / "jjb-109-25k-gis.zip"
OUT = WORK / "jjb" / "jjb_points.geojson"
LAYERS = {"註記/第八類註記_黑色": "name", "向量/ElevP": "elev", "向量/ControlP": "control"}
to_wgs = Transformer.from_crs(EPSG_TM2, EPSG_WGS84, always_xy=True)


def main() -> None:
    z = zipfile.ZipFile(SRC)
    entries = {zip_name(i): i for i in z.infolist()}
    feats = []
    for name in sorted(entries):
        m = re.search(r"/SHP/([^/]+)/(.+)\.shp$", name)
        if not m or m.group(2) not in LAYERS:
            continue
        sheet, layer = m.groups()
        kind = LAYERS[layer]
        base = name[:-4]
        read = lambda ext: io.BytesIO(z.read(entries[base + ext]))
        prj = z.read(entries[base + ".prj"]).decode("ascii", "replace")
        geographic = prj.startswith("GEOGCS")
        r = shapefile.Reader(shp=read(".shp"), shx=read(".shx"), dbf=read(".dbf"), encoding="utf-8")
        for shape, rec in zip(r.shapes(), r.records()):
            rec = rec.as_dict()
            if shape.shapeType == shapefile.NULL:
                continue
            if kind == "name":
                x0, y0, x1, y1 = shape.bbox
                x, y = (x0 + x1) / 2, (y0 + y1) / 2
                text = re.sub(r"\s+", "", rec.get("TextString") or "")
                if not text:
                    continue
                props = {"kind": kind, "name": text}
            else:
                x, y = shape.points[0]
                props = {"kind": kind, "ele": rec.get("zv2")}
                if rec.get("nam"):
                    props["name"] = rec["nam"]
            lon, lat = (x, y) if geographic else to_wgs.transform(x, y)
            props["sheet"] = sheet
            feats.append({"type": "Feature", "properties": props,
                          "geometry": {"type": "Point", "coordinates": [round(lon, 6), round(lat, 6)]}})
    write_json(OUT, {"type": "FeatureCollection", "features": feats})
    counts = {}
    for f in feats:
        counts[f["properties"]["kind"]] = counts.get(f["properties"]["kind"], 0) + 1
    print(f"wrote {OUT.relative_to(WORK.parent.parent)}: {counts}")


if __name__ == "__main__":
    main()
