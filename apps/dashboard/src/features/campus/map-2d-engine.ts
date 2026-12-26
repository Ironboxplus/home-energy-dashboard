// The /campus 2D vector map's drawing and gesture engine
// (PLAN-2026-12-17-campus-live-location.md §2.3 / §2.3.1). Plain DOM, no React,
// no three.
//
// What keeps an old phone (荣耀 9X: Mali-G52, DPR 3) cool and smooth:
//
// - Every layer is one Path2D built once, in campus metres. A redraw is
//   a handful of fill/stroke calls under one transform, never a JS loop over
//   the 18 000 block vertices.
// - The still map is painted into an off-screen canvas ("base", the screen
//   plus a 120 px margin) and only copied to the screen. Measured at 6x CPU
//   throttle, a full paint is ~140 ms (road strokes and the stretched terrain
//   wash dominate) against ~9 ms for one copy.
// - So a drag, pinch, wheel or fly draws "draft" frames: the painted base
//   moved and scaled by one drawImage. It is painted again only when the
//   gesture settles, or mid-gesture when the draft would no longer cover the
//   screen (past the margin, or beyond 0.6x-1.7x of the painted scale).
// - Nothing runs while nothing moves. The one thing that moves on its own,
//   the live marker's breathing halo, ticks at ~12 fps and repaints only the
//   80 px square around the marker. Hidden page, reduced motion, or a fix
//   that is not live: no ticking at all.
// - The backing store is capped at DPR 2.

import { isPointInPolygon, type CampusBounds, type CampusMapData, type LocationFreshness } from "@/domain/campus-location";
import {
  CAMPUS_MAP_PALETTE,
  PULSE_2D_FRAME_MS,
  boundsOfPoints,
  buildTerrainPixels,
  canvasPixelRatio,
  centreViewOn,
  clampView,
  comfortableScale,
  fitBoundsViewInsets,
  focusPoint,
  interpolateView,
  mapViewLimits,
  markerAppearance,
  pickNonOverlapping,
  pulsePhase,
  screenToWorld,
  shortPlaceName,
  terrainWorldRect,
  worldToScreen,
  zoomViewAt,
  type CampusFocusId,
  type CampusTheme,
  type LabelBox,
  type MapView,
  type MapViewLimits,
  type ViewInsets,
} from "@/features/campus/campus-ui";

export type Map2DMarker = {
  readonly x: number;
  readonly y: number;
  readonly accuracyM: number | null;
  /** Campus heading, degrees clockwise from the map's up; null when standing still. */
  readonly headingDeg: number | null;
  readonly freshness: LocationFreshness;
};

export type Map2DInput = {
  readonly map: CampusMapData;
  readonly theme: CampusTheme;
  readonly marker: Map2DMarker | null;
  readonly highlight: { readonly name: string; readonly inside: boolean } | null;
  readonly trail: ReadonlyArray<readonly [number, number]>;
  readonly insets: ViewInsets;
};

/** `place` names the building a label stands for; set on a landmark too when a building shares its name. */
type LabelSeed = { readonly text: string; readonly x: number; readonly y: number; readonly landmark: boolean; place: string | null };

type MapGeometry = {
  readonly map: CampusMapData;
  readonly land: Path2D;
  readonly water: Path2D;
  readonly roads: Path2D;
  readonly blocksLarge: Path2D;
  readonly blocksSmall: Path2D;
  readonly places: Path2D;
  readonly placePaths: Map<string, Path2D>;
  readonly outline: CampusBounds;
  readonly labels: readonly LabelSeed[];
};

type Gesture =
  | { readonly kind: "pan"; readonly startView: MapView; readonly startX: number; readonly startY: number }
  | { readonly kind: "pinch"; readonly startView: MapView; readonly startDistance: number; readonly worldMid: readonly [number, number] };

/** Blocks under 1.5 m are benches and bins; under 6 m they only appear once zoomed in. */
const BLOCK_DROP_M = 1.5;
const BLOCK_SMALL_M = 6;
const SMALL_BLOCKS_FROM_SCALE = 1.6;
const BLOCK_EDGES_FROM_SCALE = 1.2;
const PLACE_LABELS_FROM_SCALE = 0.9;
const MARKER_EXTENT_PX = 40;
const FLY_MS = 900;
const FIRST_FIX_FLY_MS = 1200;
const FOLLOW_MS = 700;
const ZOOM_MS = 320;
const TAP_SLOP_PX = 8;
const DOUBLE_TAP_MS = 350;
const DOUBLE_TAP_PX = 32;
const LANDMARK_FONT_PX = 15;
const PLACE_FONT_PX = 13;
/** 中轴 sits between 主楼 and 日月湖; their own labels already say where it is. */
const HIDDEN_LANDMARKS = new Set(["axis"]);
const LANDMARK_ECHO_M = 80;
/** The painted base reaches this far past each screen edge, so a pan shows map, not a gap, until it settles. */
const BASE_MARGIN_PX = 120;
/** A draft frame may stretch the painted base this far before it is repainted mid-gesture. */
const DRAFT_MIN_RATIO = 0.6;
const DRAFT_MAX_RATIO = 1.7;
const WHEEL_SETTLE_MS = 160;

function addRing(path: Path2D, points: ReadonlyArray<readonly [number, number]>, close: boolean) {
  const first = points[0];
  if (!first || points.length < 2) return;
  path.moveTo(first[0], first[1]);
  for (let i = 1; i < points.length; i += 1) {
    const point = points[i]!;
    path.lineTo(point[0], point[1]);
  }
  if (close) path.closePath();
}

function buildGeometry(map: CampusMapData): MapGeometry {
  const land = new Path2D();
  addRing(land, map.outline, true);
  const water = new Path2D();
  for (const ring of map.water) addRing(water, ring, true);
  const roads = new Path2D();
  for (const line of map.roads) addRing(roads, line, false);
  const blocksLarge = new Path2D();
  const blocksSmall = new Path2D();
  for (const ring of map.blocks) {
    const box = boundsOfPoints(ring);
    if (!box) continue;
    const size = Math.max(box.maxX - box.minX, box.maxY - box.minY);
    if (size < BLOCK_DROP_M) continue;
    // The footprint list includes the lake surfaces themselves; drawn as blocks they would cover 日月湖 in beige.
    const cx = (box.minX + box.maxX) / 2;
    const cy = (box.minY + box.maxY) / 2;
    if (map.water.some((lake) => isPointInPolygon(cx, cy, lake))) continue;
    addRing(size >= BLOCK_SMALL_M ? blocksLarge : blocksSmall, ring, true);
  }
  const places = new Path2D();
  for (const place of map.places) addRing(places, place.polygon, true);

  const labels: LabelSeed[] = [];
  const taken = new Set<string>();
  const landmarkSeeds: Array<{ seed: LabelSeed; xy: readonly [number, number]; short: string; name: string }> = [];
  for (const landmark of map.landmarks) {
    if (HIDDEN_LANDMARKS.has(landmark.id)) continue;
    const seed: LabelSeed = { text: landmark.short, x: landmark.xy[0], y: landmark.xy[1], landmark: true, place: null };
    labels.push(seed);
    landmarkSeeds.push({ seed, xy: landmark.xy, short: landmark.short, name: landmark.name });
    taken.add(landmark.short);
    taken.add(landmark.name);
  }
  // Bigger buildings first, so the greedy placement keeps the names a reader looks for.
  const bySize = [...map.places].sort((a, b) => (b.bbox[2] - b.bbox[0]) * (b.bbox[3] - b.bbox[1]) - (a.bbox[2] - a.bbox[0]) * (a.bbox[3] - a.bbox[1]));
  for (const place of bySize) {
    const text = shortPlaceName(place.name);
    // A place that repeats a landmark ("图书馆", or "主楼（H楼）" a few metres from 主楼) gets no
    // second label; the landmark's label stands for it, including when it is where the person is.
    const echoed = landmarkSeeds.find(
      (landmark) =>
        text === landmark.short ||
        text === landmark.name ||
        (text.includes(landmark.short) && Math.hypot(landmark.xy[0] - place.center[0], landmark.xy[1] - place.center[1]) < LANDMARK_ECHO_M),
    );
    if (echoed) {
      if (echoed.seed.place === null) echoed.seed.place = place.name;
      continue;
    }
    if (taken.has(text)) continue;
    taken.add(text);
    labels.push({ text, x: place.center[0], y: place.center[1], landmark: false, place: place.name });
  }

  return {
    map,
    land,
    water,
    roads,
    blocksLarge,
    blocksSmall,
    places,
    placePaths: new Map(),
    outline: boundsOfPoints(map.outline) ?? map.bounds,
    labels,
  };
}

function sameMarkerSpot(a: Map2DMarker | null, b: Map2DMarker | null): boolean {
  if (!a || !b) return a === b;
  return a.x === b.x && a.y === b.y;
}

export class CampusMap2DEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly base: HTMLCanvasElement;
  private readonly baseCtx: CanvasRenderingContext2D;
  private input: Map2DInput;
  private geometry: MapGeometry;
  private terrain: { readonly canvas: HTMLCanvasElement; readonly rect: CampusBounds; readonly theme: CampusTheme; readonly map: CampusMapData } | null = null;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private view: MapView | null = null;
  private baseView: MapView | null = null;
  private baseDirty = true;
  private needsFull = true;
  private fly: { readonly from: MapView; readonly to: MapView; readonly start: number; readonly duration: number } | null = null;
  private raf = 0;
  private pulseTimer = 0;
  private wheelTimer = 0;
  private markerRect: readonly [number, number, number, number] | null = null;
  private following = true;
  private centredOnMarker = false;
  private readonly pointers = new Map<number, { x: number; y: number }>();
  private gesture: Gesture | null = null;
  private tap: { x: number; y: number; time: number; moved: boolean } | null = null;
  private lastTap: { x: number; y: number; time: number } | null = null;
  private readonly reducedMotion: MediaQueryList | null;
  private readonly resizeObserver: ResizeObserver | null;
  private readonly fontFamily: string;
  private readonly textWidths = new Map<string, number>();
  private baseRenders = 0;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, input: Map2DInput) {
    this.canvas = canvas;
    const ctx = canvas.getContext("2d", { alpha: false });
    const base = document.createElement("canvas");
    const baseCtx = base.getContext("2d", { alpha: false });
    if (!ctx || !baseCtx) throw new Error("canvas 2d unavailable");
    this.ctx = ctx;
    this.base = base;
    this.baseCtx = baseCtx;
    this.input = input;
    this.geometry = buildGeometry(input.map);
    this.fontFamily = window.getComputedStyle(canvas).fontFamily || "sans-serif";
    this.reducedMotion = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

    canvas.addEventListener("pointerdown", this.onPointerDown);
    canvas.addEventListener("pointermove", this.onPointerMove);
    canvas.addEventListener("pointerup", this.onPointerUp);
    canvas.addEventListener("pointercancel", this.onPointerUp);
    canvas.addEventListener("wheel", this.onWheel, { passive: false });
    canvas.addEventListener("dblclick", this.onDoubleClick);
    document.addEventListener("visibilitychange", this.onVisibility);
    this.reducedMotion?.addEventListener?.("change", this.onVisibility);

    const container = canvas.parentElement ?? canvas;
    this.resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => this.resize()) : null;
    this.resizeObserver?.observe(container);
    if (!this.resizeObserver) window.addEventListener("resize", this.onWindowResize);
    this.resize();
    this.updatePulse();
  }

  // -------------------------------------------------------------------------
  // Public API.

  setInput(next: Map2DInput): void {
    if (this.disposed) return;
    const previous = this.input;
    this.input = next;
    if (next.map !== previous.map) {
      this.geometry = buildGeometry(next.map);
      this.terrain = null;
    }
    if (
      next.map !== previous.map ||
      next.theme !== previous.theme ||
      next.trail !== previous.trail ||
      next.highlight?.name !== previous.highlight?.name ||
      next.highlight?.inside !== previous.highlight?.inside ||
      !sameMarkerSpot(next.marker, previous.marker) ||
      next.marker?.accuracyM !== previous.marker?.accuracyM ||
      // The trail and the accuracy circle are painted into the base in the freshness colour (muted once stale).
      next.marker?.freshness !== previous.marker?.freshness
    ) {
      this.baseDirty = true;
    }
    if (next.marker && !sameMarkerSpot(next.marker, previous.marker)) this.onMarkerMoved();
    this.updatePulse();
    this.requestFull();
  }

  /** Flies to a quick-focus target; false when 我的位置 has nowhere in the campus to go. */
  focus(target: CampusFocusId): boolean {
    if (this.disposed || this.width === 0) return false;
    const to = this.viewFor(target);
    if (!to) return false;
    this.following = target === "me";
    this.flyTo(to, FLY_MS);
    return true;
  }

  zoom(direction: 1 | -1): void {
    if (this.disposed || !this.view) return;
    const from = this.fly?.to ?? this.view;
    const { insets } = this.input;
    const sx = insets.left + (this.width - insets.left - insets.right) / 2;
    const sy = insets.top + (this.height - insets.top - insets.bottom) / 2;
    this.flyTo(zoomViewAt(from, this.width, this.height, sx, sy, direction > 0 ? 2 : 0.5, this.limits()), ZOOM_MS);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.raf) window.cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.pulseTimer) window.clearInterval(this.pulseTimer);
    this.pulseTimer = 0;
    if (this.wheelTimer) window.clearTimeout(this.wheelTimer);
    this.wheelTimer = 0;
    const canvas = this.canvas;
    canvas.removeEventListener("pointerdown", this.onPointerDown);
    canvas.removeEventListener("pointermove", this.onPointerMove);
    canvas.removeEventListener("pointerup", this.onPointerUp);
    canvas.removeEventListener("pointercancel", this.onPointerUp);
    canvas.removeEventListener("wheel", this.onWheel);
    canvas.removeEventListener("dblclick", this.onDoubleClick);
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.reducedMotion?.removeEventListener?.("change", this.onVisibility);
    window.removeEventListener("resize", this.onWindowResize);
    this.resizeObserver?.disconnect();
    // An old WebView frees a canvas's backing store sooner at 0x0 than at GC.
    this.base.width = 0;
    this.base.height = 0;
    if (this.terrain) {
      this.terrain.canvas.width = 0;
      this.terrain.canvas.height = 0;
    }
    this.terrain = null;
  }

  // -------------------------------------------------------------------------
  // Views.

  private limits(): MapViewLimits {
    return mapViewLimits(this.geometry.outline, this.input.map.bounds, this.width, this.height);
  }

  private paddedInsets(): ViewInsets {
    const { insets } = this.input;
    return { top: insets.top + 12, right: insets.right + 12, bottom: insets.bottom + 12, left: insets.left + 12 };
  }

  private overviewView(): MapView {
    return clampView(fitBoundsViewInsets(this.geometry.outline, this.width, this.height, this.paddedInsets()), this.limits());
  }

  private viewFor(target: CampusFocusId): MapView | null {
    const marker = this.input.marker;
    const point = focusPoint(target, this.input.map.landmarks, marker);
    if (!point) return target === "overview" ? this.overviewView() : null;
    const scale = comfortableScale(this.width, this.height);
    return clampView(centreViewOn(point[0], point[1], scale, this.width, this.height, this.input.insets), this.limits());
  }

  private flyTo(to: MapView, duration: number): void {
    if (!this.view || this.reducedMotion?.matches || duration <= 0) {
      this.fly = null;
      this.view = to;
    } else {
      this.fly = { from: this.view, to, start: performance.now(), duration };
    }
    this.requestFull();
  }

  private onMarkerMoved(): void {
    const marker = this.input.marker;
    if (!marker || !this.view) return;
    if (!this.centredOnMarker) {
      // The first fix after opening the page: glide from 全校俯瞰 down to it.
      this.centredOnMarker = true;
      this.following = true;
      const to = this.viewFor("me");
      if (to) this.flyTo(to, FIRST_FIX_FLY_MS);
      return;
    }
    if (this.following && !this.gesture) {
      const scale = (this.fly?.to ?? this.view).scale;
      this.flyTo(clampView(centreViewOn(marker.x, marker.y, scale, this.width, this.height, this.input.insets), this.limits()), FOLLOW_MS);
    }
  }

  // -------------------------------------------------------------------------
  // Size.

  private onWindowResize = () => this.resize();

  private resize(): void {
    if (this.disposed) return;
    const container = this.canvas.parentElement ?? this.canvas;
    const rect = container.getBoundingClientRect();
    const width = Math.round(rect.width);
    const height = Math.round(rect.height);
    const dpr = canvasPixelRatio(window.devicePixelRatio);
    if (width <= 0 || height <= 0) return;
    if (width === this.width && height === this.height && dpr === this.dpr) return;
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.base.width = Math.round((width + 2 * BASE_MARGIN_PX) * dpr);
    this.base.height = Math.round((height + 2 * BASE_MARGIN_PX) * dpr);
    this.view = this.view ? clampView(this.view, this.limits()) : this.overviewView();
    if (this.fly) this.fly = { ...this.fly, to: clampView(this.fly.to, this.limits()) };
    this.baseDirty = true;
    this.markerRect = null;
    if (this.input.marker && !this.centredOnMarker) this.onMarkerMoved();
    this.requestFull();
  }

  // -------------------------------------------------------------------------
  // Frames.

  private requestFull(): void {
    this.needsFull = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.raf || this.disposed) return;
    this.raf = window.requestAnimationFrame(this.frame);
  }

  private frame = (time: number) => {
    this.raf = 0;
    if (this.disposed || !this.view || this.width === 0) return;
    let again = false;
    if (this.fly) {
      const t = (time - this.fly.start) / this.fly.duration;
      if (t >= 1) {
        this.view = this.fly.to;
        this.fly = null;
      } else {
        this.view = interpolateView(this.fly.from, this.fly.to, Math.max(0, t), Math.min(this.width, this.height));
        again = true;
      }
      this.needsFull = true;
    }

    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const settled = this.baseView === this.view && !this.baseDirty;
    if (this.needsFull || (this.markerRect && !settled)) {
      const interacting = this.gesture !== null || this.fly !== null || this.wheelTimer !== 0;
      // Moving: re-use the painted base under a transform (one drawImage). Still: paint it properly.
      if (this.baseDirty || !this.baseView || (this.baseView !== this.view && !(interacting && this.canDraft(this.view)))) this.renderBase(this.view);
      this.blitBase(this.view);
      this.needsFull = false;
    } else if (this.markerRect) {
      const [x, y, w, h] = this.markerRect;
      const margin = BASE_MARGIN_PX * this.dpr;
      ctx.drawImage(this.base, x + margin, y + margin, w, h, x, y, w, h);
    } else {
      // A pulse tick with the marker off screen: nothing on screen changes.
      return;
    }
    this.markerRect = this.drawMarker(this.view, time);
    if (again) this.schedule();
  };

  /** Where the painted base lands on screen for `view`, in device px: [x, y, width, height]. */
  private baseRectFor(view: MapView): readonly [number, number, number, number] {
    const base = this.baseView!;
    const k = view.scale / base.scale;
    const { dpr } = this;
    const dw = this.base.width * k;
    const dh = this.base.height * k;
    const dx = dpr * (this.width / 2 + (base.cx - view.cx) * view.scale) - dw / 2;
    const dy = dpr * (this.height / 2 - (base.cy - view.cy) * view.scale) - dh / 2;
    return [dx, dy, dw, dh];
  }

  /** A draft frame is fine while the painted base still covers the whole screen at a not-too-blurry scale. */
  private canDraft(view: MapView): boolean {
    if (!this.baseView) return false;
    const k = view.scale / this.baseView.scale;
    if (k < DRAFT_MIN_RATIO || k > DRAFT_MAX_RATIO) return false;
    const [dx, dy, dw, dh] = this.baseRectFor(view);
    return dx <= 0 && dy <= 0 && dx + dw >= this.canvas.width && dy + dh >= this.canvas.height;
  }

  private blitBase(view: MapView): void {
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (this.baseView === view) {
      const margin = BASE_MARGIN_PX * this.dpr;
      ctx.drawImage(this.base, margin, margin, this.canvas.width, this.canvas.height, 0, 0, this.canvas.width, this.canvas.height);
      return;
    }
    const [dx, dy, dw, dh] = this.baseRectFor(view);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.base, dx, dy, dw, dh);
  }

  private ensureTerrain() {
    const { map, theme } = this.input;
    const grid = map.elevation;
    if (!grid || grid.nx < 2 || grid.ny < 2) return null;
    if (this.terrain && this.terrain.theme === theme && this.terrain.map === map) return this.terrain;
    const canvas = this.terrain?.canvas ?? document.createElement("canvas");
    canvas.width = grid.nx;
    canvas.height = grid.ny;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const image = ctx.createImageData(grid.nx, grid.ny);
    image.data.set(buildTerrainPixels(grid, theme));
    ctx.putImageData(image, 0, 0);
    this.terrain = { canvas, rect: terrainWorldRect(grid), theme, map };
    return this.terrain;
  }

  /**
   * The elevation image, plus its edge pixels stretched out to the canvas
   * edges (what a GPU calls clamp-to-edge), so zooming out past the 20 m grid
   * shows the coast and hills running on instead of a hard seam.
   */
  private drawTerrain(ctx: CanvasRenderingContext2D, view: MapView, terrain: { readonly canvas: HTMLCanvasElement; readonly rect: CampusBounds }): void {
    const { dpr } = this;
    const w = this.width + 2 * BASE_MARGIN_PX;
    const h = this.height + 2 * BASE_MARGIN_PX;
    const image = terrain.canvas;
    const iw = image.width;
    const ih = image.height;
    const [sx0, sy0] = worldToScreen(view, w, h, terrain.rect.minX, terrain.rect.maxY);
    const [sx1, sy1] = worldToScreen(view, w, h, terrain.rect.maxX, terrain.rect.minY);
    const x0 = sx0 * dpr;
    const y0 = sy0 * dpr;
    const x1 = sx1 * dpr;
    const y1 = sy1 * dpr;
    const right = this.base.width;
    const bottom = this.base.height;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(image, x0, y0, x1 - x0, y1 - y0);
    // Edges: [source rect] -> [destination rect], skipped when that side is off screen anyway.
    const strips: Array<[number, number, number, number, number, number, number, number]> = [];
    if (y0 > 0) strips.push([0, 0, iw, 1, x0, 0, x1 - x0, y0]);
    if (y1 < bottom) strips.push([0, ih - 1, iw, 1, x0, y1, x1 - x0, bottom - y1]);
    if (x0 > 0) strips.push([0, 0, 1, ih, 0, y0, x0, y1 - y0]);
    if (x1 < right) strips.push([iw - 1, 0, 1, ih, x1, y0, right - x1, y1 - y0]);
    if (x0 > 0 && y0 > 0) strips.push([0, 0, 1, 1, 0, 0, x0, y0]);
    if (x1 < right && y0 > 0) strips.push([iw - 1, 0, 1, 1, x1, 0, right - x1, y0]);
    if (x0 > 0 && y1 < bottom) strips.push([0, ih - 1, 1, 1, 0, y1, x0, bottom - y1]);
    if (x1 < right && y1 < bottom) strips.push([iw - 1, ih - 1, 1, 1, x1, y1, right - x1, bottom - y1]);
    for (const [sx, sy, sw, sh, dx, dy, dw, dh] of strips) {
      if (dw > 0 && dh > 0) ctx.drawImage(image, sx, sy, sw, sh, dx, dy, dw, dh);
    }
  }

  private placePath(name: string): Path2D | null {
    const cached = this.geometry.placePaths.get(name);
    if (cached) return cached;
    const place = this.input.map.places.find((candidate) => candidate.name === name);
    if (!place) return null;
    const path = new Path2D();
    addRing(path, place.polygon, true);
    this.geometry.placePaths.set(name, path);
    return path;
  }

  private measure(font: string, text: string): number {
    const key = `${font}|${text}`;
    const known = this.textWidths.get(key);
    if (known !== undefined) return known;
    this.baseCtx.font = font;
    const width = this.baseCtx.measureText(text).width;
    this.textWidths.set(key, width);
    return width;
  }

  private renderBase(view: MapView): void {
    const ctx = this.baseCtx;
    const { dpr } = this;
    // The base is the screen plus BASE_MARGIN_PX all round, centred on the same view.
    const w = this.width + 2 * BASE_MARGIN_PX;
    const h = this.height + 2 * BASE_MARGIN_PX;
    const { theme, marker, highlight, trail } = this.input;
    const palette = CAMPUS_MAP_PALETTE[theme];
    const g = this.geometry;
    const s = view.scale;
    const px = 1 / s;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = palette.outside;
    ctx.fillRect(0, 0, this.base.width, this.base.height);

    // The bay and the hills: one stretched 95x104 image.
    const terrain = this.ensureTerrain();
    if (terrain) this.drawTerrain(ctx, view, terrain);

    // Campus metres from here on; +y up the screen.
    const k = s * dpr;
    ctx.setTransform(k, 0, 0, -k, dpr * (w / 2 - view.cx * s), dpr * (h / 2 + view.cy * s));
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    ctx.fillStyle = palette.land;
    ctx.fill(g.land);
    ctx.lineWidth = 2 * px;
    ctx.strokeStyle = palette.landEdge;
    ctx.stroke(g.land);

    ctx.fillStyle = palette.water;
    ctx.fill(g.water);
    ctx.lineWidth = 1 * px;
    ctx.strokeStyle = palette.waterEdge;
    ctx.stroke(g.water);

    const roadPx = Math.max(2, Math.min(12, s * 7));
    ctx.strokeStyle = palette.roadCasing;
    ctx.lineWidth = (roadPx + 2) * px;
    ctx.stroke(g.roads);
    ctx.strokeStyle = palette.road;
    ctx.lineWidth = roadPx * px;
    ctx.stroke(g.roads);

    ctx.fillStyle = palette.block;
    ctx.fill(g.blocksLarge);
    if (s >= SMALL_BLOCKS_FROM_SCALE) ctx.fill(g.blocksSmall);
    if (s >= BLOCK_EDGES_FROM_SCALE) {
      ctx.lineWidth = 1 * px;
      ctx.strokeStyle = palette.blockEdge;
      ctx.stroke(g.blocksLarge);
    }

    ctx.fillStyle = palette.place;
    ctx.fill(g.places);
    ctx.lineWidth = 1.2 * px;
    ctx.strokeStyle = palette.placeEdge;
    ctx.stroke(g.places);

    const highlightPath = highlight ? this.placePath(highlight.name) : null;
    if (highlightPath && highlight) {
      ctx.globalAlpha = highlight.inside ? 0.45 : 0.25;
      ctx.fillStyle = palette.accent;
      ctx.fill(highlightPath);
      ctx.globalAlpha = 1;
      ctx.lineWidth = 2.5 * px;
      ctx.strokeStyle = palette.accent;
      ctx.stroke(highlightPath);
    }

    if (trail.length >= 2) {
      const path = new Path2D();
      addRing(path, trail, false);
      ctx.strokeStyle = palette.markerRing;
      ctx.lineWidth = 7 * px;
      ctx.stroke(path);
      ctx.globalAlpha = 0.9;
      ctx.strokeStyle = marker && markerAppearance(marker.freshness).muted ? palette.muted : palette.accent;
      ctx.lineWidth = 4 * px;
      ctx.stroke(path);
      ctx.globalAlpha = 1;
    }

    if (marker && marker.accuracyM !== null && marker.accuracyM > 0) {
      const color = markerAppearance(marker.freshness).muted ? palette.muted : palette.accent;
      ctx.beginPath();
      ctx.arc(marker.x, marker.y, Math.max(marker.accuracyM, 4 * px), 0, Math.PI * 2);
      ctx.globalAlpha = 0.14;
      ctx.fillStyle = color;
      ctx.fill();
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 1.5 * px;
      ctx.strokeStyle = color;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    const drawn = this.drawLabels(ctx, view, palette);

    this.baseView = view;
    this.baseDirty = false;
    this.baseRenders += 1;
    const data = this.canvas.dataset;
    data.state = "ready";
    data.labels = drawn.join("|");
    data.renders = String(this.baseRenders);
    data.view = `${Math.round(view.cx)},${Math.round(view.cy)},${view.scale.toFixed(3)}`;
  }

  private drawLabels(ctx: CanvasRenderingContext2D, view: MapView, palette: (typeof CAMPUS_MAP_PALETTE)[CampusTheme]): string[] {
    const { width: w, height: h, dpr } = this;
    const { marker, highlight } = this.input;
    const landmarkFont = `700 ${LANDMARK_FONT_PX}px ${this.fontFamily}`;
    const placeFont = `600 ${PLACE_FONT_PX}px ${this.fontFamily}`;
    const showPlaces = view.scale >= PLACE_LABELS_FROM_SCALE;

    type Candidate = LabelBox & { readonly seed: LabelSeed | null; readonly sx: number; readonly sy: number; readonly font: string; readonly current: boolean };
    const candidates: Candidate[] = [];
    const markerAt = marker ? worldToScreen(view, w, h, marker.x, marker.y) : null;
    if (markerAt) {
      // The marker itself is an obstacle no label may cover.
      const [mx, my] = markerAt;
      candidates.push({ x: mx - 16, y: my - 16, width: 32, height: 32, seed: null, sx: mx, sy: my, font: "", current: false });
    }
    const seeds = highlight
      ? [...this.geometry.labels].sort((a, b) => Number(b.place === highlight.name) - Number(a.place === highlight.name))
      : this.geometry.labels;
    for (const seed of seeds) {
      const current = highlight !== null && seed.place === highlight.name;
      if (!seed.landmark && !showPlaces && !current) continue;
      // Where the person is, the building's name goes just under the marker rather than under it.
      const [sx, sy] = current && markerAt ? [markerAt[0], markerAt[1] + 30] : worldToScreen(view, w, h, seed.x, seed.y);
      if (sx < -80 || sx > w + 80 || sy < -20 || sy > h + 20) continue;
      const font = seed.landmark || current ? landmarkFont : placeFont;
      const fontPx = seed.landmark || current ? LANDMARK_FONT_PX : PLACE_FONT_PX;
      const textWidth = this.measure(font, seed.text);
      const box = { x: sx - textWidth / 2 - 4, y: sy - fontPx / 2 - 4, width: textWidth + 8, height: fontPx + 8 };
      // Half a name at the screen edge ("海滩") reads as a different word; whole names only.
      if (box.x < 0 || box.y < 0 || box.x + box.width > w || box.y + box.height > h) continue;
      candidates.push({ ...box, seed, sx, sy, font, current });
    }

    // Labels are laid out in screen px (whole names on screen only), then painted shifted into the margined base.
    ctx.setTransform(dpr, 0, 0, dpr, BASE_MARGIN_PX * dpr, BASE_MARGIN_PX * dpr);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    const drawn: string[] = [];
    for (const label of pickNonOverlapping(candidates)) {
      if (!label.seed) continue;
      ctx.font = label.font;
      ctx.lineWidth = 4;
      ctx.strokeStyle = palette.halo;
      ctx.strokeText(label.seed.text, label.sx, label.sy);
      ctx.fillStyle = label.seed.landmark || label.current ? palette.landmark : palette.label;
      ctx.fillText(label.seed.text, label.sx, label.sy);
      drawn.push(label.seed.text);
    }
    return drawn;
  }

  /** Draws the position marker; returns the device-pixel square it may touch, for the next pulse tick. */
  private drawMarker(view: MapView, time: number): readonly [number, number, number, number] | null {
    const marker = this.input.marker;
    if (!marker) return null;
    const { width: w, height: h, dpr } = this;
    const [sx, sy] = worldToScreen(view, w, h, marker.x, marker.y);
    if (sx < -MARKER_EXTENT_PX || sx > w + MARKER_EXTENT_PX || sy < -MARKER_EXTENT_PX || sy > h + MARKER_EXTENT_PX) return null;
    const palette = CAMPUS_MAP_PALETTE[this.input.theme];
    const appearance = markerAppearance(marker.freshness);
    const color = appearance.muted ? palette.muted : palette.accent;
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (appearance.pulse) {
      const breathing = this.pulseTimer !== 0;
      const phase = breathing ? pulsePhase(time) : 0.45;
      ctx.beginPath();
      ctx.arc(sx, sy, 11 + 22 * phase, 0, Math.PI * 2);
      ctx.globalAlpha = 0.5 * (1 - phase);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    if (marker.headingDeg !== null) {
      const angle = (marker.headingDeg * Math.PI) / 180;
      const tip: [number, number] = [sx + Math.sin(angle) * 23, sy - Math.cos(angle) * 23];
      const left: [number, number] = [sx + Math.sin(angle - 0.55) * 12, sy - Math.cos(angle - 0.55) * 12];
      const right: [number, number] = [sx + Math.sin(angle + 0.55) * 12, sy - Math.cos(angle + 0.55) * 12];
      ctx.beginPath();
      ctx.moveTo(tip[0], tip[1]);
      ctx.lineTo(left[0], left[1]);
      ctx.lineTo(right[0], right[1]);
      ctx.closePath();
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = palette.markerRing;
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.arc(sx, sy, 11, 0, Math.PI * 2);
    ctx.fillStyle = palette.markerRing;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(sx, sy, 7.5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();

    const x = Math.max(0, Math.floor((sx - MARKER_EXTENT_PX) * dpr));
    const y = Math.max(0, Math.floor((sy - MARKER_EXTENT_PX) * dpr));
    const right = Math.min(this.canvas.width, Math.ceil((sx + MARKER_EXTENT_PX) * dpr));
    const bottom = Math.min(this.canvas.height, Math.ceil((sy + MARKER_EXTENT_PX) * dpr));
    return right > x && bottom > y ? [x, y, right - x, bottom - y] : null;
  }

  // -------------------------------------------------------------------------
  // Breathing.

  private onVisibility = () => {
    this.updatePulse();
    if (document.visibilityState !== "hidden") this.requestFull();
  };

  private updatePulse(): void {
    const marker = this.input.marker;
    const want =
      !this.disposed &&
      marker !== null &&
      markerAppearance(marker.freshness).pulse &&
      !this.reducedMotion?.matches &&
      document.visibilityState !== "hidden";
    if (want && !this.pulseTimer) {
      this.pulseTimer = window.setInterval(() => {
        if (this.markerRect || this.needsFull) this.schedule();
      }, PULSE_2D_FRAME_MS);
    } else if (!want && this.pulseTimer) {
      window.clearInterval(this.pulseTimer);
      this.pulseTimer = 0;
      this.requestFull();
    }
  }

  // -------------------------------------------------------------------------
  // Gestures.

  private localPoint(event: PointerEvent | WheelEvent | MouseEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  private beginGesture(): void {
    const view = this.view;
    if (!view) return;
    const points = Array.from(this.pointers.values());
    const a = points[0];
    const b = points[1];
    if (a && b) {
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      this.gesture = {
        kind: "pinch",
        startView: view,
        startDistance: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)),
        worldMid: screenToWorld(view, this.width, this.height, midX, midY),
      };
    } else if (a) {
      this.gesture = { kind: "pan", startView: view, startX: a.x, startY: a.y };
    } else {
      this.gesture = null;
    }
  }

  private onPointerDown = (event: PointerEvent) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    try {
      this.canvas.setPointerCapture(event.pointerId);
    } catch {
      // A pointer that already ended cannot be captured; the gesture still works without it.
    }
    const point = this.localPoint(event);
    this.pointers.set(event.pointerId, point);
    if (this.fly) {
      this.view = interpolateView(this.fly.from, this.fly.to, Math.max(0, Math.min(1, (performance.now() - this.fly.start) / this.fly.duration)), Math.min(this.width, this.height));
      this.fly = null;
    }
    this.tap = this.pointers.size === 1 ? { x: point.x, y: point.y, time: event.timeStamp, moved: false } : null;
    this.beginGesture();
  };

  private onPointerMove = (event: PointerEvent) => {
    if (!this.pointers.has(event.pointerId)) return;
    const point = this.localPoint(event);
    this.pointers.set(event.pointerId, point);
    const gesture = this.gesture;
    if (!gesture || !this.view) return;
    const limits = this.limits();
    if (gesture.kind === "pan") {
      const dx = point.x - gesture.startX;
      const dy = point.y - gesture.startY;
      if (this.tap && !this.tap.moved) {
        if (Math.hypot(dx, dy) < TAP_SLOP_PX) return;
        this.tap.moved = true;
      }
      const start = gesture.startView;
      this.view = clampView({ cx: start.cx - dx / start.scale, cy: start.cy + dy / start.scale, scale: start.scale }, limits);
    } else {
      const points = Array.from(this.pointers.values());
      const a = points[0];
      const b = points[1];
      if (!a || !b) return;
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      const scale = Math.min(limits.maxScale, Math.max(limits.minScale, (gesture.startView.scale * Math.hypot(a.x - b.x, a.y - b.y)) / gesture.startDistance));
      this.view = clampView(
        { cx: gesture.worldMid[0] - (midX - this.width / 2) / scale, cy: gesture.worldMid[1] + (midY - this.height / 2) / scale, scale },
        limits,
      );
    }
    this.following = false;
    this.requestFull();
  };

  private onPointerUp = (event: PointerEvent) => {
    if (!this.pointers.has(event.pointerId)) return;
    this.pointers.delete(event.pointerId);
    try {
      this.canvas.releasePointerCapture(event.pointerId);
    } catch {
      // Already released.
    }
    if (this.pointers.size > 0) {
      // Lifting one finger of a pinch: the other carries on panning from here.
      this.tap = null;
      this.beginGesture();
      return;
    }
    this.gesture = null;
    // The gesture is over: repaint the base properly for where it ended.
    this.requestFull();
    const tap = this.tap;
    this.tap = null;
    if (!tap || tap.moved || event.type !== "pointerup" || event.pointerType === "mouse") return;
    if (event.timeStamp - tap.time > 300) return;
    const last = this.lastTap;
    if (last && event.timeStamp - last.time < DOUBLE_TAP_MS && Math.hypot(tap.x - last.x, tap.y - last.y) < DOUBLE_TAP_PX) {
      this.lastTap = null;
      this.zoomAt(tap.x, tap.y, 2);
    } else {
      this.lastTap = { x: tap.x, y: tap.y, time: event.timeStamp };
    }
  };

  private onDoubleClick = (event: MouseEvent) => {
    event.preventDefault();
    const point = this.localPoint(event);
    this.zoomAt(point.x, point.y, 2);
  };

  private zoomAt(sx: number, sy: number, factor: number): void {
    if (!this.view) return;
    this.following = false;
    this.flyTo(zoomViewAt(this.view, this.width, this.height, sx, sy, factor, this.limits()), ZOOM_MS);
  }

  private onWheel = (event: WheelEvent) => {
    if (!this.view) return;
    event.preventDefault();
    this.fly = null;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.height : 1;
    const delta = Math.max(-400, Math.min(400, event.deltaY * unit));
    const point = this.localPoint(event);
    this.view = zoomViewAt(this.view, this.width, this.height, point.x, point.y, Math.exp(-delta * 0.0018), this.limits());
    this.following = false;
    // Wheel ticks have no "end" event; the base is repainted once they stop arriving.
    if (this.wheelTimer) window.clearTimeout(this.wheelTimer);
    this.wheelTimer = window.setTimeout(() => {
      this.wheelTimer = 0;
      this.requestFull();
    }, WHEEL_SETTLE_MS);
    this.requestFull();
  };
}
