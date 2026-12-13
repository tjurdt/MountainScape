# MountainScape

在台灣任何一點，模擬地平線上的山稜輪廓、標出山頭名稱，並把看到的那一面對應回地圖上的位置。

**網站：<https://tjurdt.github.io/MountainScape/>**

- 點地圖（或拖曳藍點、搜尋山名、輸入座標）換觀察位置。
- 上方全景：拖曳平移、滾輪或雙指縮放；點山名會在地圖上標出那座山。
- 下方地圖：依距離著色的區域就是從觀察點看得到的地面；滑過全景時，地圖會畫出對應的視線。
- 「自然」著色依海拔、坡度與季節推估地表（平原稻田、闊葉林、雲霧林、針葉林、高山箭竹草原、陡坡裸岩），海面分台灣海峽與太平洋色調，並有樹冠紋理與大氣透視。
- 「光影」模式：輸入日期與 24 小時制時間（可直接打 `0630`、`18:30`，‹ › 每次 15 分鐘、按住連續，一鍵跳到日出／日落），依太陽位置計算光照、山的陰影（含遠方山的投影）、天色與海面反光。
- 山名標籤優先順序：★ 從這裡看起來最高的山（仰角最大）→ 百 台灣百岳 → 小 台灣小百岳 → 其他稜線上的山。
- 點山名會顯示海拔、距離、方位、仰角與百岳／小百岳編號。
- 全景右側工具列：依距離著色、光影、自動巡航（自己轉 360°，慢／中／快、可反向）、錄一圈影片（MP4 或 WebM，自動存檔，手機可直接分享）、全螢幕。快速鍵 F 全螢幕、C 巡航、R 錄影、L 光影、Esc 停止。
- 可安裝成 App（Android／電腦 Chrome 的「安裝」，iPhone 用 Safari「加入主畫面」），看過的地形可離線使用。
- 網址列會記住位置與視角（`#緯度,經度,視高m,方位度,視角度[,YYYYMMDDHHmm]`，最後一項是光影模式的台灣時間，例如 `#24.14258,121.27118,1.7,245,110,202612121655` 是合歡山冬天的夕陽），可以直接分享。

```
scripts/   資料管線（Python）：下載 → 經建版抽取 → DEM 標準化/補洞 → 山峰合併 → 網頁圖塊
data/      資料與說明，見 data/README.md
web/       網站（Vite + TypeScript + Leaflet），計算全在瀏覽器的 Web Worker 裡跑
```

## 資料管線

```sh
python -m venv .venv
.venv/Scripts/python -m pip install -r requirements.txt
.venv/Scripts/python scripts/fetch_data.py
.venv/Scripts/python scripts/extract_jjb.py
.venv/Scripts/python scripts/build_dem.py
.venv/Scripts/python scripts/build_peaks.py
.venv/Scripts/python scripts/build_tiles.py      # → web/public/terrain/（不進 git）
.venv/Scripts/python scripts/build_web_data.py   # → web/public/data/peaks.json
```

資料來源、授權（OSM 衍生資料為 ODbL）與已知問題詳見 [data/README.md](data/README.md)。

## 網站開發

```sh
cd web
npm install
npm run dev      # http://localhost:5173/
npm test         # 有 public/terrain/ 時會多跑真實地形的檢查
npm run build
```

`web/public/terrain/` 約 114 MB，不放進 git。它發布在 GitHub Release
[`terrain-v1`](https://github.com/tjurdt/MountainScape/releases/tag/terrain-v1)，
推到 `main` 時 [Pages workflow](.github/workflows/deploy.yml) 會下載它、跑測試、建置並部署。

重建地形圖塊後要重新上傳（tar 不帶本機使用者名稱）：

```sh
cd web/public/terrain
tar --owner=0 --group=0 --numeric-owner --sort=name -cf ../../../terrain.tar .
cd ../../..
gh release upload terrain-v1 terrain.tar --clobber
```

格式若有不相容的變動，改發 `terrain-v2`，並更新 workflow 裡的 `TERRAIN_RELEASE`，
同時把 [web/public/sw.js](web/public/sw.js) 的 `TERRAIN` 快取名稱改版（圖塊在 App 裡是永久快取）。

土地覆蓋圖塊 `web/public/landcover/`（約 9 MB，由 `scripts/build_landcover.py` 產生）同樣發布在
[`landcover-v1`](https://github.com/tjurdt/MountainScape/releases/tag/landcover-v1)，打包方式相同：

```sh
cd web/public/landcover
tar --owner=0 --group=0 --numeric-owner --sort=name -cf ../../../landcover.tar .
cd ../../..
gh release upload landcover-v1 landcover.tar --clobber
```

## 計算方式（簡述）

- 地形：內政部 20 m DEM（缺漏處以 Copernicus GLO-30 補），切成 EPSG:3826 的 6 層圖塊金字塔（20–640 m）。
- 視線：從觀察點沿 3600 個方位（每 0.1°）射線取樣，步距隨距離加大（約距離的 0.25%），
  並依步距選用對應精度的圖塊；地球曲率與大氣折射（k = 0.13）都有算進去。最遠 300 km。
- 每條射線上仰角創新高的取樣點就是看得到的地面，它們同時用來畫全景與地圖上的可見區域。
- 放大到射線間距超過約 1.5 個像素時，停下來後會針對畫面範圍重新密集投射（約每像素一條），稜線不再呈階梯狀。
- 山名：山頂在射線上且沒有被擋住才標，稜線上的山優先，再依海拔排序並避開重疊。
- 光影：太陽位置用 NOAA 公式；每個看得到的地面點朝太陽方向步進檢查有沒有被地形擋住（軟陰影邊緣），
  再以沿太陽方向的高度上界格網與相鄰取樣共用結果加速。
- 地表：ESA WorldCover 2021（10 m）土地覆蓋分類，以眾數重採樣到地形的 20 m 格網、各層取多數類別，
  每個取樣點依類別配色，再依海拔、坡度與月份細分（林帶、高山草原、稻田季節、河床礫石、峭壁岩壁）。
  沒有分類資料的地方依台灣植被帶推估。
