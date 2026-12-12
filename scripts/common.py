"""Shared paths and helpers for the data pipeline."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
RAW = DATA / "raw"          # untouched downloads / copies (gitignored)
WORK = DATA / "work"        # large intermediate products (gitignored)
PROCESSED = DATA / "processed"  # small, final products (committed)

# TWD97 / TM2 zone 121 — the CRS of every MOI DEM and 經建版 map sheet.
EPSG_TM2 = 3826
EPSG_WGS84 = 4326


def sha256(path: Path, chunk: int = 1 << 20) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while block := f.read(chunk):
            h.update(block)
    return h.hexdigest()


def write_json(path: Path, obj) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


def zip_name(info) -> str:
    """Zip entries made on Traditional-Chinese Windows store Big5 names without the UTF-8 flag."""
    if info.flag_bits & 0x800:
        return info.filename
    raw = info.filename.encode("cp437")
    try:
        return raw.decode("cp950")
    except UnicodeDecodeError:
        return raw.decode("cp950", "replace")
