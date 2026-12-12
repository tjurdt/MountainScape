# MountainScape

在台灣任何一點，模擬地平線上的山稜輪廓、標出山頭名稱，並把看到的那一面對應回地圖上的位置。

目前進度：**資料層**（DEM + 全台山峰名稱與峰頂座標）。網站本體還沒開始。

```
scripts/   資料管線（Python）：下載 → 經建版抽取 → DEM 標準化/補洞 → 山峰合併
data/      資料與說明，見 data/README.md
```

## 快速開始

```sh
python -m venv .venv
.venv/Scripts/python -m pip install -r requirements.txt
.venv/Scripts/python scripts/fetch_data.py
.venv/Scripts/python scripts/extract_jjb.py
.venv/Scripts/python scripts/build_dem.py
.venv/Scripts/python scripts/build_peaks.py
```

資料來源、授權（OSM 衍生資料為 ODbL）與已知問題詳見 [data/README.md](data/README.md)。
