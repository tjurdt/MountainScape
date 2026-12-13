# 資料目錄

MountainScape 用到的所有地理資料：從哪來、怎麼處理、有哪些坑。

```
data/
├── README.md            ← 本檔
├── sources.lock.json    ← 每個原始檔的網址、大小、SHA-256、下載日（fetch_data.py 產生）
├── lists/               ← 台灣百岳 baiyue.csv、台灣小百岳 xiaobaiyue.csv（編號、名稱、別名、標高、縣市）
├── raw/                 ← 原始檔，不改動（gitignored，用 fetch_data.py 重建）
│   ├── dem/moi-2025/          內政部 2025 20m DEM：taiwan / penghu / kinmen .zip
│   ├── dem/copernicus-glo30/  Copernicus 30m DEM 圖塊 ×9（補洞、外島）
│   ├── landcover/worldcover-2021/  ESA WorldCover 10m 2021 v200 圖塊 ×4（3°×3°）
│   ├── geonames/              內政部 地名資料_自然地理實體類 CSV
│   ├── osm/                   OSM 山峰點（Overpass JSON）
│   ├── jjb-109/               109年經建版地形圖 1:25000 GIS（42 幅，本機複製）
│   └── gpx/                   私人 GPX 航點，只用來驗證，不公開
├── work/                ← 大型中間產物（gitignored，由 scripts 重建）
│   ├── dem/                   標準化後的 DEM GeoTIFF + dem_summary.json
│   └── jjb/                   經建版抽出的山名標籤 / 高程點 / 控制點
└── processed/           ← 小型最終產物（進 git）
    ├── peaks.geojson / peaks.csv   全台山峰名稱 + 峰頂座標（4959 筆）
    └── peaks_stats.json            合併統計
```

## 重建

```sh
python -m venv .venv && .venv/Scripts/python -m pip install -r requirements.txt
.venv/Scripts/python scripts/fetch_data.py    # 下載缺的檔案、寫 sources.lock.json（約 330 MB）
.venv/Scripts/python scripts/extract_jjb.py   # 經建版 → work/jjb/jjb_points.geojson
.venv/Scripts/python scripts/build_dem.py     # DEM 標準化 + 補洞（約 45 秒，峰值記憶體約 2 GB）
.venv/Scripts/python scripts/build_peaks.py   # 合併山名 → processed/peaks.*
.venv/Scripts/python scripts/build_tiles.py   # DEM → web/public/terrain/ 地形圖塊金字塔（約 10 分鐘，114 MB）
.venv/Scripts/python scripts/build_landcover.py  # WorldCover → web/public/landcover/ 土地覆蓋圖塊（需先有 terrain/）
.venv/Scripts/python scripts/build_web_data.py  # peaks (+ lists/ 百岳、小百岳編號) → web/public/data/peaks.json
```

`jjb-109/` 跟 `gpx/` 是本機檔案，無法下載，要手動放進去（清單見 `fetch_data.py` 的 `LOCAL`）。少了它們時：沒有 `jjb-109/`，`extract_jjb.py` 會失敗，山峰會少掉經建版來源；`gpx/` 只用於驗證，不影響產出。

## 來源

| 資料 | 來源 / 版本 | 授權 | 座標 | 用途 |
|---|---|---|---|---|
| 本島 20m DEM | 內政部 2025年版全臺灣20公尺網格DTM，不分幅_全台（[data.gov.tw/176927](https://data.gov.tw/dataset/176927)） | 政府資料開放授權條款第1版 | TWD97 TM2 121（EPSG:3826），高程 TWVD2001 | 稜線模擬主資料 |
| 澎湖、金門 20m DEM | 同上，不分幅_澎湖、不分幅_金門 | 同上 | **TM2 119（EPSG:3825）** | 離島 |
| 補洞 / 外島 DEM | Copernicus GLO-30（AWS `copernicus-dem-30m`） | 免費，須標示 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA | EPSG:4326，高程 EGM2008 | 加里山破洞、龜山島、綠島、基隆嶼、馬祖、烏坵、大膽二膽、彭佳嶼群 |
| 山峰（主） | OpenStreetMap `natural=peak/volcano/hill`，Overpass 2026-12-12 | **ODbL**：衍生的 peaks.* 若公開須標示 © OpenStreetMap contributors，且同樣以 ODbL 釋出 | WGS84 | 4871 個有名稱的點 |
| 山峰（官方） | 內政部 臺灣地區地名資料_自然地理實體類 20261021（[data.gov.tw/40456](https://data.gov.tw/dataset/40456)） | 政府資料開放授權條款第1版 | WGS84（4 位小數） | 官方名稱、縣市鄉鎮 |
| 山峰（經建版） | 109年經建版地形圖數值資料 1:25000，「第八類註記_黑色」圖層 | 政府資料開放授權條款第1版 | 註記層 WGS84；ElevP、ControlP 依各層 .prj | 宜蘭–花蓮東部 42 幅的補充山名 |
| 土地覆蓋 | ESA WorldCover 10m 2021 v200（AWS `esa-worldcover`，N21E117、N21E120、N24E117、N24E120） | **CC BY 4.0**，須標示 © ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium | EPSG:4326，10 m（1/12000°） | 全景的地表配色 |
| 百岳、小百岳名單 | 維基百科「台灣百岳」「台灣小百岳」條目的列表（2026-12-13 取得；小百岳只取現行 100 座，不含已除名） | CC BY-SA 4.0 | 無座標，依名稱＋標高＋縣市對應 | 山名標籤的優先順序與標記 |
| 驗證用 | 私人 GPX（南湖群峰一帶的山名航點） | 私人，不公開 | WGS84 | 抽查山名位置 |

不再使用的資料：
- 2021 年版 DEM（內政部 `不分幅_全台及澎湖`，`DEM_20m.tif`）已被 2025 版取代。和 2025 版比，重疊處高差中位數 -0.01 m，加里山同樣有破洞。
- 分縣分幅 DEM（2025 年苗栗縣、新竹縣）已下載確認：內容和不分幅拼接檔逐格相同，沒有多出破洞區的資料，已刪除。

## 處理後的 DEM（work/dem/）

| 檔案 | EPSG | 大小 | 說明 |
|---|---|---|---|
| `taiwan_20m_2025.tif` | 3826 | 10035×18852，226 MB | 內政部資料加 Copernicus 補洞，DEFLATE 壓縮，512 像素分塊 |
| `taiwan_20m_2025_fillmask.tif` | 3826 | | 1 = 該格由 Copernicus 補入 |
| `penghu_20m_2025.tif` | 3825 | 2105×3456 | |
| `kinmen_20m_2025.tif` | 3825 | 1400×840 | |
| `islands_cop30.tif` | 4326 | 1 弧秒 | 只含 `OUTER_ISLANDS` 範圍框內的陸地，不含中國沿岸 |

nodata 一律是 `-32767`，高程單位公尺。各檔統計和補洞紀錄在 `dem_summary.json`。

## peaks.geojson 欄位

| 欄位 | 說明 |
|---|---|
| `id` | `pk00001`…，依 `dem_ele` 由高到低排序。**每次重建可能變動，不是穩定 ID**；要穩定的參照請用 `osm_id` |
| `name` | 顯示名稱（OSM 優先用 `name:zh-Hant`，其次官方地名，最後經建版） |
| `alt_names` | 別名，來自各來源合併（例：秀姑巒山 → 馬霍拉斯山） |
| `name_en` | 英文名稱或拼音 |
| `ele` | 來源記載的標高（OSM `ele`） |
| `dem_ele` | 峰頂那格的 DEM 高程。稜線渲染用這個值，標籤才會貼在畫出來的地形上 |
| geometry、`x`、`y` | 峰頂座標。`x`、`y` 是該點所在 DEM 的座標系（看 `epsg` 欄位） |
| `dem` | `taiwan` / `penghu` / `kinmen` / `islands` |
| `src_lon`、`src_lat` | 來源原始座標 |
| `snap_m` | 從原始座標移到峰頂的距離 |
| `snap_ok` | `false` = 原始點附近沒有局部最高點，保留原座標（見下方說明） |
| `sources` | `osm` / `moi` / `jjb` 的組合 |
| `osm_id`、`wikidata`、`county`、`town` | 可得時才有 |

合併結果：OSM 4220 筆、OSM+官方 234 筆、OSM+經建版 248 筆、三者都有 66 筆、只有官方 119 筆、只有經建版 64 筆、官方+經建版 8 筆。總計 4959 筆，每一筆都有 DEM。

## 百岳、小百岳的對應（peaks.json 的 `bai`、`xiao`）

名單沒有座標，`build_web_data.py` 依序用這些條件替每座名單上的山找山峰資料裡的一筆，再依分數由好到差分配（同一筆山峰不會被兩座名單山搶到）：

- 名稱（或別名）相同；其次是加了地名前綴（大社觀音山）或峰頂後綴（無雙山基點峰）的名稱
- DEM 標高和名單標高差 120 m 以內，越接近越好
- 離名單縣市中心 40 km 以上開始扣分（分辨各地的觀音山、大尖山）

結果：小百岳 100/100、百岳 99/100。**巴巴山**沒有對到：山峰資料裡「巴巴山」只是南湖大山南峰的別名，沒有獨立的 3448 m 峰頂。
其他名稱和名單不同的對應（依標高與位置判斷）：雪山→雪山主峰、北合歡山→合歡山北峰、西合歡山→合歡山西峰、萬東山西峰→火山、駒盆山→盆駒山、
大棟山→大凍山、白雲山→廍亭山、福德坑山→鳶山、中坑山→飛鳳山（山峰資料把兩者合成一筆）、太武山（金門）、觀音山（高雄）→大社觀音山。

## 已知問題與陷阱

**座標系統**
- 內政部 DEM 內嵌的 WKT 名稱寫 `GCS_WGS_1984`，但實際是 TM 投影。`build_dem.py` 會先比對投影參數，再寫入正確的 EPSG；參數對不上就中止。
- 澎湖、金門用 **119 分帶**（EPSG:3825），本島用 121 分帶（EPSG:3826），兩邊的 x 座標不能直接比較。
- 經建版 zip 內的檔名是 Big5，被存成 cp437。讀取時要先解碼（見 `common.zip_name`）。

**DEM 缺漏與補洞**
- 內政部 2021、2025 兩版都缺約 155 km²，範圍是加里山、鹿場大山、榛山一帶（TM2 x 250870–263470、y 2704670–2718170），分縣分幅檔也一樣缺，判斷是原始資料就沒有。
- 這一區用 Copernicus 補入。Copernicus 是含樹冠的地表模型，補入時用周圍 1 km 環帶的高差中位數校正（-19.0 m）。補完後：加里山 2189 m（OSM 2220）、鹿場大山 2594 m（OSM 2587）、榛山 2452 m（OSM 2486）。30m 資料會削平尖峰，近距離看會略低。
- 接縫處相鄰格高差比周圍略大（中位數 10 m 對 8 m，p95 35 m 對 22 m）。只有很近的距離才看得出來。
- 龜山島、綠島、基隆嶼由 Copernicus 補入，沒有做高程校正。這幾個島的範圍框附近沒有官方資料可以比對，基隆嶼除外。
- 馬祖、烏坵、大膽二膽、彭佳嶼群只有 Copernicus 資料，內政部沒有提供 DEM。
- 2025 版涵蓋蘭嶼、小琉球、七美。
- **不含中國大陸地形。** 從金門、馬祖看出去，稜線主體是對岸的山，目前畫不出來。要做時可以用 `copernicus-glo30` 裡現有的 N24E118、N25E119、N26E119 圖塊。

**山名**
- 官方地名資料 2844 筆裡，約 1222 筆是山名，其中 **724 筆沒有座標**，南湖大山、奇萊主山、北大武山都不在有座標的那批裡。有座標的部分，和 OSM 同名點比：中位數偏 67 m，p75 215 m，p90 677 m。所以官方資料只能當補充。
- 經建版的山名是**文字標籤的位置**，不是峰頂。和 OSM 比：中位數偏 72 m，p90 204 m。
- 經建版有 3 筆名稱含 Big5 造字（Unicode 私用區，網頁字型無法顯示），只拿來當別名比對，不會當顯示名稱。「露岩」「海岸山脈」「清水斷崖」等不是山峰的名稱已排除。
- **對位方式**：先找搜尋半徑內的最高格，再往高處爬到局部最高點（OSM 搜尋 60 m、最多爬 200 m；官方和經建版搜尋 150–200 m、最多爬 600 m）。`snap_ok=false` 共 231 筆，絕大多數是 OSM 的肩部或支稜點：原座標上 DEM 和 OSM 標高只差約 4 m，表示位置正確，只是那裡不是局部最高點，硬往上爬會跑到另一座山。
- 同名不同山很常見（例：玉山 3952 m 和南投的玉山／赤柯山 502 m）。合併時只有在 1.5 km 內才視為同一座山。
- OSM 和 DEM 標高差超過 50 m 的有 31 筆，多半是 OSM 自己的 `ele` 寫錯（例：初音山東峰 OSM 731 m，DEM 435 m）。

**驗證（GPX 南湖群峰）**：15 個山名航點中，11 個在 55 m 內對到同名山峰（大多 25 m 內）。其餘是名稱差異，例如巴巴山被當成南湖大山南峰的別名；或是任何資料庫都沒收錄的點，例如五岩峰、松楓嶺。

## 還沒做
- 計算山峰的顯著度（prominence），用來決定稜線上要優先標哪些山名。
