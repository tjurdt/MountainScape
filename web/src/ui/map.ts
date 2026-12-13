import L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { PlacedLabel } from "./labels";
import type { PanoView } from "./panorama";

export type TileRequester = (z: number, x: number, y: number, size: number) => Promise<Uint8ClampedArray | null>;

export interface MapEvents {
  onPick(lon: number, lat: number): void;
  onPeakClick(index: number): void;
}

const BASEMAPS: Record<string, L.TileLayer> = {
  "通用版電子地圖": L.tileLayer("https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}", {
    className: "basemap",
    maxZoom: 19,
    maxNativeZoom: 19,
    attribution: '© <a href="https://maps.nlsc.gov.tw/">內政部國土測繪中心</a>',
  }),
  "等高線地形圖": L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", {
    className: "basemap",
    maxZoom: 17,
    subdomains: "abc",
    attribution:
      '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, SRTM · style © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
  }),
  "正射影像": L.tileLayer("https://wmts.nlsc.gov.tw/wmts/PHOTO2/default/GoogleMapsCompatible/{z}/{y}/{x}", {
    className: "basemap",
    maxZoom: 19,
    attribution: '© <a href="https://maps.nlsc.gov.tw/">內政部國土測繪中心</a>',
  }),
  OpenStreetMap: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    className: "basemap",
    maxZoom: 19,
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }),
};

/** Grid layer whose tiles are rendered by the terrain worker. */
function overlayLayer(request: () => TileRequester): L.GridLayer {
  const Layer = L.GridLayer.extend({
    createTile(this: L.GridLayer, coords: L.Coords, done: L.DoneCallback) {
      const size = this.getTileSize();
      const canvas = document.createElement("canvas");
      canvas.width = size.x;
      canvas.height = size.y;
      request()(coords.z, coords.x, coords.y, size.x)
        .then((px) => {
          if (px) canvas.getContext("2d")!.putImageData(new ImageData(px, size.x, size.y), 0, 0);
          done(undefined, canvas);
        })
        .catch((e) => done(e, canvas));
      return canvas;
    },
  });
  const Ctor = Layer as unknown as new (o: L.GridLayerOptions) => L.GridLayer;
  return new Ctor({ opacity: 0.85, zIndex: 300, updateWhenZooming: false, keepBuffer: 1 });
}

const observerIcon = L.divIcon({
  className: "observer-icon",
  html: '<div class="observer-dot"></div>',
  iconSize: [20, 20],
  iconAnchor: [10, 10],
});

export class MapView {
  readonly map: L.Map;
  private observer: L.Marker;
  private wedge = L.polygon([], { className: "fov-wedge", interactive: false });
  private ray = L.polyline([], { className: "hover-ray", interactive: false });
  private hoverDot = L.circleMarker([0, 0], { radius: 6, className: "hover-dot", interactive: false });
  private peaksLayer = L.layerGroup();
  private highlight = L.circleMarker([0, 0], { radius: 9, className: "peak-highlight", interactive: false });
  readonly overlay: L.GridLayer;
  private requester: TileRequester = async () => null;

  constructor(host: HTMLElement, ev: MapEvents, center: [number, number] = [23.7, 121], zoom = 8) {
    this.map = L.map(host, { zoomControl: true, attributionControl: true, worldCopyJump: false }).setView(center, zoom);
    BASEMAPS["通用版電子地圖"].addTo(this.map);
    this.overlay = overlayLayer(() => this.requester);
    this.overlay.addTo(this.map);
    this.peaksLayer.addTo(this.map);
    L.control
      .layers(BASEMAPS, { "看得到的地面（依距離著色）": this.overlay, "全景中標示的山": this.peaksLayer }, { position: "topright" })
      .addTo(this.map);
    L.control.scale({ imperial: false }).addTo(this.map);

    this.observer = L.marker([23.7, 121], { icon: observerIcon, draggable: true, keyboard: true, title: "觀察點（可拖曳）" });
    this.observer.addTo(this.map);
    this.observer.on("dragend", () => {
      const p = this.observer.getLatLng();
      ev.onPick(p.lng, p.lat);
    });
    this.map.on("click", (e: L.LeafletMouseEvent) => ev.onPick(e.latlng.lng, e.latlng.lat));
    this.wedge.addTo(this.map);
    this.ray.addTo(this.map);
    this.peakClick = ev.onPeakClick;
  }

  private peakClick: (i: number) => void;

  setRequester(r: TileRequester): void {
    this.requester = r;
  }

  refreshOverlay(): void {
    this.overlay.redraw();
  }

  setObserver(lon: number, lat: number, pan: boolean): void {
    this.observer.setLatLng([lat, lon]);
    if (pan && !this.map.getBounds().pad(-0.15).contains([lat, lon])) this.map.panTo([lat, lon]);
  }

  /** Field-of-view wedge of the panorama; `pointAt(az, d)` gives lon/lat. */
  setWedge(view: PanoView, reach: number, pointAt: (az: number, d: number) => [number, number], lon: number, lat: number): void {
    if (view.fov >= 2 * Math.PI - 1e-6) {
      this.wedge.setLatLngs([]);
      return;
    }
    const pts: L.LatLngExpression[] = [[lat, lon]];
    const n = 24;
    for (let i = 0; i <= n; i++) {
      const az = view.az - view.fov / 2 + (view.fov * i) / n;
      const [plon, plat] = pointAt(az, reach);
      pts.push([plat, plon]);
    }
    this.wedge.setLatLngs(pts);
  }

  showHover(observer: [number, number] | null, ground: [number, number] | null): void {
    if (!observer || !ground) {
      this.ray.setLatLngs([]);
      this.hoverDot.remove();
      return;
    }
    this.ray.setLatLngs([
      [observer[1], observer[0]],
      [ground[1], ground[0]],
    ]);
    this.hoverDot.setLatLng([ground[1], ground[0]]);
    if (!this.map.hasLayer(this.hoverDot)) this.hoverDot.addTo(this.map);
  }

  setPeaks(placed: PlacedLabel[], lon: number[], lat: number[], ele: number[]): void {
    this.peaksLayer.clearLayers();
    for (const l of placed) {
      const tier = l.tier ?? 3;
      const m = L.circleMarker([lat[l.index], lon[l.index]], { radius: tier < 3 ? 5 : 4, className: `peak-dot tier-${tier}` });
      m.bindTooltip(`${l.name} ${ele[l.index]} m`, { direction: "top", offset: [0, -4] });
      m.on("click", (e) => {
        L.DomEvent.stopPropagation(e);
        this.peakClick(l.index);
      });
      m.addTo(this.peaksLayer);
    }
  }

  highlightPeak(lon: number | null, lat: number | null): void {
    if (lon === null || lat === null) {
      this.highlight.remove();
      return;
    }
    this.highlight.setLatLng([lat, lon]);
    if (!this.map.hasLayer(this.highlight)) this.highlight.addTo(this.map);
  }

  flyTo(lon: number, lat: number, zoom?: number): void {
    this.map.flyTo([lat, lon], zoom ?? Math.max(this.map.getZoom(), 11), { duration: 0.6 });
  }
}
