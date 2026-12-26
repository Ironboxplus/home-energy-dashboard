// Pure presentation math for the /campus page (PLAN-2026-12-17-campus-live-location.md §2.3).
//
// No React, no DOM, no three: the 2D canvas, the 3D scene and the home card
// all read their numbers from here, and tests/domain/campus-ui.test.ts pins
// them under vitest's node environment.

import { HITWH_PROJECTION, type CampusBounds, type CampusElevationGrid, type CampusLandmark } from "@/domain/campus-location";
import { relativeAge } from "@/domain/presentation/time-presentation";

// ---------------------------------------------------------------------------
// 2D view transform. Campus metres, +x east-ish and +y along the campus axis
// (north-ish, rotated 27.5 deg), drawn with +y up the screen.

export type MapView = {
  /** World point at the centre of the viewport, campus metres. */
  readonly cx: number;
  readonly cy: number;
  /** CSS pixels per metre. */
  readonly scale: number;
};

export type MapViewLimits = {
  readonly minScale: number;
  readonly maxScale: number;
  readonly bounds: CampusBounds;
};

export function worldToScreen(view: MapView, width: number, height: number, x: number, y: number): [number, number] {
  return [width / 2 + (x - view.cx) * view.scale, height / 2 - (y - view.cy) * view.scale];
}

export function screenToWorld(view: MapView, width: number, height: number, sx: number, sy: number): [number, number] {
  return [view.cx + (sx - width / 2) / view.scale, view.cy - (sy - height / 2) / view.scale];
}

/** The view that shows all of `bounds` inside the viewport with `padding` CSS px on every side. */
export function fitBoundsView(bounds: CampusBounds, width: number, height: number, padding = 24): MapView {
  return fitBoundsViewInsets(bounds, width, height, { top: padding, right: padding, bottom: padding, left: padding });
}

/** Screen edges covered by floating bars, CSS px. */
export type ViewInsets = {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
};

export const NO_INSETS: ViewInsets = { top: 0, right: 0, bottom: 0, left: 0 };

/**
 * fitBoundsView for a viewport partly covered by the header and the bottom
 * bar: the bounds fill the part of the screen that is still map, and the view
 * centre moves so that part, not the whole canvas, is what is centred.
 */
export function fitBoundsViewInsets(bounds: CampusBounds, width: number, height: number, insets: ViewInsets): MapView {
  const spanX = Math.max(1, bounds.maxX - bounds.minX);
  const spanY = Math.max(1, bounds.maxY - bounds.minY);
  const usableW = Math.max(1, width - insets.left - insets.right);
  const usableH = Math.max(1, height - insets.top - insets.bottom);
  const scale = Math.min(usableW / spanX, usableH / spanY);
  return centreViewOn((bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2, scale, width, height, insets);
}

/** The view that puts world point (x, y) at the centre of the uncovered part of the screen. */
export function centreViewOn(x: number, y: number, scale: number, width: number, height: number, insets: ViewInsets): MapView {
  const visibleCx = insets.left + (width - insets.left - insets.right) / 2;
  const visibleCy = insets.top + (height - insets.top - insets.bottom) / 2;
  return {
    cx: x - (visibleCx - width / 2) / scale,
    cy: y + (visibleCy - height / 2) / scale,
    scale,
  };
}

/** About 320 m across the shorter side: one building and its neighbours, the scale a quick-focus lands on. */
export function comfortableScale(width: number, height: number): number {
  return Math.max(0.05, Math.min(width, height) / 320);
}

/** Zoom limits for the 2D map: out to a little more than the whole campus, in to ~6 px per metre. */
export function mapViewLimits(outline: CampusBounds, bounds: CampusBounds, width: number, height: number): MapViewLimits {
  const fit = fitBoundsView(outline, width, height, 16).scale;
  return { minScale: fit * 0.7, maxScale: Math.max(fit * 2, 6), bounds };
}

/** Keeps the scale within limits and the centre inside the campus bounds. */
export function clampView(view: MapView, limits: MapViewLimits): MapView {
  const scale = Math.min(limits.maxScale, Math.max(limits.minScale, view.scale));
  const cx = Math.min(limits.bounds.maxX, Math.max(limits.bounds.minX, view.cx));
  const cy = Math.min(limits.bounds.maxY, Math.max(limits.bounds.minY, view.cy));
  return { cx, cy, scale };
}

/** Zooms by `factor` keeping the world point under screen point (sx, sy) fixed (wheel / pinch). */
export function zoomViewAt(
  view: MapView,
  width: number,
  height: number,
  sx: number,
  sy: number,
  factor: number,
  limits: MapViewLimits,
): MapView {
  const scale = Math.min(limits.maxScale, Math.max(limits.minScale, view.scale * factor));
  const [wx, wy] = screenToWorld(view, width, height, sx, sy);
  // After zooming, (wx, wy) must still land on (sx, sy).
  const cx = wx - (sx - width / 2) / scale;
  const cy = wy + (sy - height / 2) / scale;
  return clampView({ cx, cy, scale }, limits);
}

export function easeInOutCubic(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return c < 0.5 ? 4 * c * c * c : 1 - (-2 * c + 2) ** 3 / 2;
}

/**
 * A "fly" between two views: the centre glides on an eased path while the
 * scale moves geometrically, dipping out mid-way when the two centres are
 * further apart than the screen can show at either end -- so the eye keeps
 * its bearings on a long jump (主楼 -> 金海滩) instead of a blur of streets.
 */
export function interpolateView(from: MapView, to: MapView, t: number, viewportMin = 0): MapView {
  const e = easeInOutCubic(t);
  const logFrom = Math.log(from.scale);
  const logTo = Math.log(to.scale);
  let logScale = logFrom + (logTo - logFrom) * e;
  if (viewportMin > 0) {
    const distance = Math.hypot(to.cx - from.cx, to.cy - from.cy);
    if (distance > 0) {
      const fitBoth = Math.log((viewportMin * 0.8) / distance);
      const dip = Math.max(0, Math.min(logFrom, logTo) - fitBoth);
      logScale -= dip * Math.sin(Math.PI * e);
    }
  }
  return {
    cx: from.cx + (to.cx - from.cx) * e,
    cy: from.cy + (to.cy - from.cy) * e,
    scale: Math.exp(logScale),
  };
}

// ---------------------------------------------------------------------------
// Geometry shared by 2D and 3D.

/** hitwh-campus-film's world convention: v(x, y, z) = new THREE.Vector3(x, z, -y). */
export function toSceneVector(x: number, y: number, z: number): { x: number; y: number; z: number } {
  return { x, y: z, z: -y };
}

/**
 * A compass course (deg clockwise from true north) as a heading on the campus
 * map, whose "up" is the campus axis rotated `rotationDeg` CCW from north.
 */
export function campusHeadingDeg(courseDeg: number, rotationDeg: number = HITWH_PROJECTION.rotationDeg): number {
  const heading = (courseDeg - rotationDeg) % 360;
  return heading < 0 ? heading + 360 : heading;
}

/** The campus outline's bounding box, used for 全校俯瞰. */
export function boundsOfPoints(points: ReadonlyArray<readonly [number, number]>): CampusBounds | null {
  if (points.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { minX, maxX, minY, maxY };
}

/** Building names carry the university's full name on a few entries; the map only needs the building. */
export function shortPlaceName(name: string): string {
  const stripped = name.replace(/^.*?大学（威海）\s*/, "").trim();
  return stripped.length > 0 ? stripped : name;
}

/**
 * Pixel size -> Sprite scale for a `sizeAttenuation: false` sprite under a
 * perspective camera: NDC height = scale * cot(fov/2), so a label stays the
 * same number of CSS pixels tall at any distance and any viewport height.
 */
export function spriteScaleForPixels(pixels: number, viewportHeight: number, fovDeg: number): number {
  if (viewportHeight <= 0) return 0;
  return (pixels * 2 * Math.tan((fovDeg * Math.PI) / 360)) / viewportHeight;
}

// ---------------------------------------------------------------------------
// Quick-focus targets for the bottom bar.

export type CampusFocusId = "me" | "main" | "south_gate" | "library" | "dorms" | "stadium" | "coast" | "overview";

export type CampusFocusTarget = {
  readonly id: CampusFocusId;
  readonly label: string;
};

export const CAMPUS_FOCUS_TARGETS: readonly CampusFocusTarget[] = [
  { id: "me", label: "我的位置" },
  { id: "main", label: "主楼" },
  { id: "south_gate", label: "南门" },
  { id: "library", label: "图书馆" },
  { id: "dorms", label: "公寓区" },
  { id: "stadium", label: "体育场" },
  { id: "coast", label: "金海滩" },
  { id: "overview", label: "全校俯瞰" },
];

/** Fallback positions if the map JSON's landmark list is ever missing an id (same values as v1). */
const LANDMARK_FALLBACK: Readonly<Record<Exclude<CampusFocusId, "me" | "overview">, readonly [number, number]>> = {
  main: [0, 0],
  south_gate: [0, -378],
  library: [-256, 727],
  dorms: [-349, 328],
  stadium: [-265, -146],
  coast: [-760, 746],
};

export function landmarkPosition(id: Exclude<CampusFocusId, "me" | "overview">, landmarks: readonly CampusLandmark[]): readonly [number, number] {
  return landmarks.find((landmark) => landmark.id === id)?.xy ?? LANDMARK_FALLBACK[id];
}

/**
 * Where a quick-focus target is on the campus, or null for 全校俯瞰 -- and
 * for 我的位置 while there is no position inside the campus to go to.
 */
export function focusPoint(
  target: CampusFocusId,
  landmarks: readonly CampusLandmark[],
  me: { readonly x: number; readonly y: number } | null,
): readonly [number, number] | null {
  if (target === "overview") return null;
  if (target === "me") return me ? [me.x, me.y] : null;
  return landmarkPosition(target, landmarks);
}

/** Monotonic command objects: a new `seq` re-triggers the same target. */
export type CampusFocusCommand = { readonly target: CampusFocusId; readonly seq: number };
export type CampusZoomCommand = { readonly direction: 1 | -1; readonly seq: number };

// ---------------------------------------------------------------------------
// Readouts.

/** "±18米"; null when the phone did not report an accuracy. */
export function accuracyLabel(meters: number | null | undefined): string | null {
  if (meters === null || meters === undefined || !Number.isFinite(meters) || meters < 0) return null;
  if (meters >= 1000) return `±${(meters / 1000).toFixed(1)}公里`;
  return `±${Math.max(1, Math.round(meters))}米`;
}

export type BatteryReadout = {
  readonly label: string;
  readonly charging: boolean;
  readonly low: boolean;
  readonly level: "full" | "medium" | "low";
};

/** HA Companion reports battery_state as charging / discharging / full / not_charging. */
export function batteryReadout(pct: number | null | undefined, state: string | null | undefined): BatteryReadout | null {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return null;
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  const normalized = (state ?? "").toLowerCase();
  const charging = normalized === "charging" || normalized === "full";
  const low = !charging && clamped <= 20;
  return {
    label: `${clamped}%`,
    charging,
    low,
    level: clamped >= 70 ? "full" : clamped > 20 ? "medium" : "low",
  };
}

/** "刚刚" / "3分钟前" / "10天前 · 暂未更新" -- a stale fix says so instead of passing as current. */
export function locationAgeLabel(sourceUpdatedAt: string, freshness: "live" | "recent" | "stale", now: Date = new Date()): string {
  const age = relativeAge(sourceUpdatedAt, now);
  return freshness === "stale" ? `${age} · 暂未更新` : age;
}

// ---------------------------------------------------------------------------
// Time of day at Weihai, for the 3D sky and sun.

export type AmbientPhase = "day" | "dusk" | "night";

export type SunPosition = {
  /** Degrees above the horizon (negative below). */
  readonly elevationDeg: number;
  /** Compass bearing, degrees clockwise from true north. */
  readonly azimuthDeg: number;
  readonly phase: AmbientPhase;
};

const WEIHAI_LAT = 37.5288678;
const WEIHAI_LON = 122.0778166;
const DAY_ABOVE_DEG = 8;
const NIGHT_BELOW_DEG = -6;

/**
 * Approximate solar position at the campus (NOAA-style declination plus the
 * equation of time; within ~1 deg, ample for choosing a sky). Using the sun
 * itself rather than fixed clock hours means 黄昏 lands at 16:50 in December
 * and 19:10 in June, as it does over 小石岛湾.
 */
export function campusSunPosition(at: Date, lat = WEIHAI_LAT, lon = WEIHAI_LON): SunPosition {
  const rad = Math.PI / 180;
  const startOfYear = Date.UTC(at.getUTCFullYear(), 0, 1);
  const dayOfYear = Math.floor((at.getTime() - startOfYear) / 86_400_000) + 1;
  const utcHours = at.getUTCHours() + at.getUTCMinutes() / 60 + at.getUTCSeconds() / 3600;
  const declination = 23.44 * Math.sin(((2 * Math.PI) / 365) * (284 + dayOfYear)) * rad;
  const b = ((2 * Math.PI) / 364) * (dayOfYear - 81);
  const equationOfTimeMin = 9.87 * Math.sin(2 * b) - 7.53 * Math.cos(b) - 1.5 * Math.sin(b);
  const solarHours = utcHours + lon / 15 + equationOfTimeMin / 60;
  const hourAngle = (solarHours - 12) * 15 * rad;
  const phi = lat * rad;
  const sinElevation = Math.sin(phi) * Math.sin(declination) + Math.cos(phi) * Math.cos(declination) * Math.cos(hourAngle);
  const elevationDeg = Math.asin(Math.max(-1, Math.min(1, sinElevation))) / rad;
  const azimuth = Math.atan2(-Math.sin(hourAngle), Math.tan(declination) * Math.cos(phi) - Math.sin(phi) * Math.cos(hourAngle)) / rad;
  const azimuthDeg = (azimuth + 360) % 360;
  const phase: AmbientPhase = elevationDeg > DAY_ABOVE_DEG ? "day" : elevationDeg > NIGHT_BELOW_DEG ? "dusk" : "night";
  return { elevationDeg, azimuthDeg, phase };
}

/**
 * Unit vector toward the sun in three.js world space (x, up, -y of campus
 * metres). Below the horizon the light is lifted to a low moon-like angle so
 * the scene is still lit from above rather than through the ground.
 */
export function sunDirectionInScene(sun: SunPosition, rotationDeg: number = HITWH_PROJECTION.rotationDeg): { x: number; y: number; z: number } {
  const rad = Math.PI / 180;
  const elevation = Math.max(sun.elevationDeg, sun.phase === "night" ? 35 : 6) * rad;
  // At night the light stands opposite the (hidden) sun, the way the moon roughly does.
  const bearing = (sun.phase === "night" ? sun.azimuthDeg + 180 : sun.azimuthDeg) - rotationDeg;
  const horizontal = Math.cos(elevation);
  const campusX = horizontal * Math.sin(bearing * rad);
  const campusY = horizontal * Math.cos(bearing * rad);
  return { x: campusX, y: Math.sin(elevation), z: -campusY };
}

/**
 * Night and dusk light, as numbers a WebGL scene can take directly. Lit
 * enough at night that a grandparent can still find the library: the sky
 * darkens, the buildings stay legible.
 */
export type SceneLighting = {
  readonly sky: number;
  readonly hemisphereSky: number;
  readonly hemisphereGround: number;
  readonly hemisphereIntensity: number;
  readonly sunColor: number;
  readonly sunIntensity: number;
};

export function sceneLighting(phase: AmbientPhase): SceneLighting {
  if (phase === "night") {
    return { sky: 0x1b2638, hemisphereSky: 0xa9bde0, hemisphereGround: 0x2c3444, hemisphereIntensity: 1.5, sunColor: 0xc4d2ff, sunIntensity: 0.9 };
  }
  if (phase === "dusk") {
    return { sky: 0xe9c3a4, hemisphereSky: 0xffe2c8, hemisphereGround: 0x5d5a52, hemisphereIntensity: 1.6, sunColor: 0xffb877, sunIntensity: 1.7 };
  }
  return { sky: 0xb7d9ee, hemisphereSky: 0xffffff, hemisphereGround: 0x7d8a6e, hemisphereIntensity: 1.9, sunColor: 0xfff3df, sunIntensity: 2.3 };
}

// ---------------------------------------------------------------------------
// Device budget (PLAN §2.3.1, 荣耀 9X: 1080x2340 at DPR 3 on a Mali-G52 MP6).

/** 2D canvas backing-store ratio: sharp text up to DPR 2, never the 9 px per CSS px of DPR 3. */
export function canvasPixelRatio(devicePixelRatio: number | undefined): number {
  const dpr = devicePixelRatio && Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return Math.min(dpr, 2);
}

/**
 * WebGL drawing-buffer ratio. Fill rate, not geometry, is what a Mali-G52
 * runs out of on a 1080x2340 panel, so a phone (narrow or touch-first) draws
 * at most 1.25 device px per CSS px and a desktop at most 1.5.
 */
export function rendererPixelRatio(devicePixelRatio: number | undefined, viewportWidth: number, coarsePointer: boolean): number {
  const dpr = devicePixelRatio && Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const cap = coarsePointer || viewportWidth <= 820 ? 1.25 : 1.5;
  return Math.min(dpr, cap);
}

/** The breathing marker is the only thing that moves on a still map; it ticks at ~12 fps in 2D, ~10 fps in 3D. */
export const PULSE_2D_FRAME_MS = 83;
export const PULSE_3D_FRAME_MS = 100;
export const PULSE_PERIOD_MS = 1800;

/** 0..1 through one breath of the marker's halo. */
export function pulsePhase(timeMs: number, periodMs: number = PULSE_PERIOD_MS): number {
  const phase = (timeMs % periodMs) / periodMs;
  return phase < 0 ? phase + 1 : phase;
}

/** Only a live fix breathes; a fix minutes or days old sits still, and an old one goes grey. */
export function markerAppearance(freshness: "live" | "recent" | "stale"): { readonly pulse: boolean; readonly muted: boolean } {
  return { pulse: freshness === "live", muted: freshness === "stale" };
}

/** "42%" while the size is known, "1.2 MB" while it is not (a proxy that strips Content-Length). */
export function downloadProgressLabel(loaded: number, total: number | null): string {
  if (total !== null && total > 0) return `${Math.max(0, Math.min(100, Math.floor((loaded / total) * 100)))}%`;
  return `${(Math.max(0, loaded) / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// 2D map palette. Canvas takes colours as strings the browser's own parser
// reads, and Chrome 74 reads no oklch(): these are tokens.css's campus and
// surface values resolved to sRGB, plus the map's own land / sea / road tones.

export type CampusTheme = "light" | "dark";

export type CampusMapPalette = {
  readonly outside: string;
  readonly land: string;
  readonly landEdge: string;
  readonly water: string;
  readonly waterEdge: string;
  readonly road: string;
  readonly roadCasing: string;
  readonly block: string;
  readonly blockEdge: string;
  readonly place: string;
  readonly placeEdge: string;
  readonly label: string;
  readonly landmark: string;
  readonly halo: string;
  readonly accent: string;
  readonly markerRing: string;
  readonly muted: string;
};

export const CAMPUS_MAP_PALETTE: Readonly<Record<CampusTheme, CampusMapPalette>> = {
  light: {
    outside: "#eef0e6",
    land: "#fbfaf5",
    landEdge: "#5fb3ac",
    water: "#9fd4e6",
    waterEdge: "#7cbcd3",
    road: "#ffffff",
    roadCasing: "#d6d1c4",
    block: "#dcd8ce",
    blockEdge: "#c3beb1",
    place: "#cdc5b6",
    placeEdge: "#a89e8b",
    label: "#18222b",
    landmark: "#004e4d",
    halo: "#fbfaf5",
    accent: "#00948c",
    markerRing: "#ffffff",
    muted: "#8a949c",
  },
  dark: {
    outside: "#1f2522",
    land: "#1b2226",
    landEdge: "#2f8079",
    water: "#133b49",
    waterEdge: "#1e5568",
    road: "#4c545a",
    roadCasing: "#2a3136",
    block: "#353d43",
    blockEdge: "#434c53",
    place: "#465159",
    placeEdge: "#5d6a74",
    label: "#f2f0ec",
    landmark: "#a2e7e0",
    halo: "#12171b",
    accent: "#43c1b8",
    markerRing: "#0e1318",
    muted: "#7d878f",
  },
};

type Rgb = readonly [number, number, number];

/** Elevation stops (metres) for the terrain wash under the campus: the bay, then lowland, then the hills. */
const TERRAIN_STOPS: Readonly<Record<CampusTheme, ReadonlyArray<readonly [number, Rgb]>>> = {
  light: [
    [0.3, [191, 229, 245]],
    [1.5, [238, 240, 230]],
    [15, [226, 234, 214]],
    [45, [211, 224, 196]],
    [90, [194, 212, 178]],
  ],
  dark: [
    [0.3, [14, 37, 48]],
    [1.5, [31, 37, 34]],
    [15, [35, 44, 37]],
    [45, [39, 50, 40]],
    [90, [45, 57, 45]],
  ],
};

/** The terrain wash colour at an elevation: sea at or below 0.3 m, blended stop to stop above it. */
export function terrainRgb(elevationM: number, theme: CampusTheme): Rgb {
  const stops = TERRAIN_STOPS[theme];
  const first = stops[0]!;
  if (!Number.isFinite(elevationM) || elevationM <= first[0]) return first[1];
  for (let i = 1; i < stops.length; i += 1) {
    const [z1, c1] = stops[i]!;
    if (elevationM <= z1) {
      const [z0, c0] = stops[i - 1]!;
      const t = (elevationM - z0) / (z1 - z0);
      return [
        Math.round(c0[0] + (c1[0] - c0[0]) * t),
        Math.round(c0[1] + (c1[1] - c0[1]) * t),
        Math.round(c0[2] + (c1[2] - c0[2]) * t),
      ];
    }
  }
  return stops[stops.length - 1]![1];
}

/** Light from the upper left of the screen (campus west-north), as a map reader expects hills lit. */
const HILLSHADE_LIGHT = (() => {
  const x = -0.55;
  const y = 0.55;
  const z = 0.63;
  const length = Math.hypot(x, y, z);
  return { x: x / length, y: y / length, z: z / length };
})();

/** Brightness factor for a slope: 1 on flat ground, brighter facing the light, darker facing away. */
export function hillshadeFactor(dzdx: number, dzdy: number): number {
  const length = Math.hypot(dzdx, dzdy, 1);
  const lit = (-dzdx * HILLSHADE_LIGHT.x - dzdy * HILLSHADE_LIGHT.y + HILLSHADE_LIGHT.z) / length / HILLSHADE_LIGHT.z;
  return Math.max(0.72, Math.min(1.12, 0.78 + 0.22 * lit));
}

/**
 * RGBA pixels for the 20 m elevation grid, one pixel per grid point, top row
 * = northernmost (largest y). Drawn once per theme into a tiny canvas and
 * stretched under the map with smoothing on, it gives the bay its coastline
 * and the hills their shading for the price of a single drawImage.
 */
export function buildTerrainPixels(grid: CampusElevationGrid, theme: CampusTheme): Uint8ClampedArray {
  const { nx, ny, step } = grid;
  const pixels = new Uint8ClampedArray(nx * ny * 4);
  const at = (col: number, row: number) => {
    const c = Math.max(0, Math.min(nx - 1, col));
    const r = Math.max(0, Math.min(ny - 1, row));
    return (grid.values[r * nx + c] ?? 0) * grid.scale;
  };
  for (let row = 0; row < ny; row += 1) {
    for (let col = 0; col < nx; col += 1) {
      const z = at(col, row);
      const [r, g, b] = terrainRgb(z, theme);
      const shade = z > 0.3 ? hillshadeFactor((at(col + 1, row) - at(col - 1, row)) / (2 * step), (at(col, row + 1) - at(col, row - 1)) / (2 * step)) : 1;
      const offset = ((ny - 1 - row) * nx + col) * 4;
      pixels[offset] = r * shade;
      pixels[offset + 1] = g * shade;
      pixels[offset + 2] = b * shade;
      pixels[offset + 3] = 255;
    }
  }
  return pixels;
}

/** The world rectangle the terrain image covers: each grid point is the centre of its pixel. */
export function terrainWorldRect(grid: CampusElevationGrid): CampusBounds {
  const half = grid.step / 2;
  return {
    minX: grid.x0 - half,
    maxX: grid.x0 + (grid.nx - 1) * grid.step + half,
    minY: grid.y0 - half,
    maxY: grid.y0 + (grid.ny - 1) * grid.step + half,
  };
}

// ---------------------------------------------------------------------------
// Labels.

export type LabelBox = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export function boxesOverlap(a: LabelBox, b: LabelBox): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/**
 * Greedy label placement: candidates arrive in priority order (landmarks
 * first) and each is kept only if it overlaps nothing already kept, so a
 * zoomed-out map shows 主楼 rather than a pile of overlapping 公寓 names.
 */
export function pickNonOverlapping<T extends LabelBox>(candidates: readonly T[]): T[] {
  const kept: T[] = [];
  for (const candidate of candidates) {
    let clear = true;
    for (const placed of kept) {
      if (boxesOverlap(candidate, placed)) {
        clear = false;
        break;
      }
    }
    if (clear) kept.push(candidate);
  }
  return kept;
}

// ---------------------------------------------------------------------------
// 3D camera framing.

/**
 * Camera offset from its target, three.js Spherical convention: polar angle
 * from straight up, azimuth around +y from +z.
 */
export function orbitOffset(radius: number, polar: number, azimuth: number): { x: number; y: number; z: number } {
  const sinPolar = Math.sin(polar);
  return { x: radius * sinPolar * Math.sin(azimuth), y: radius * Math.cos(polar), z: radius * sinPolar * Math.cos(azimuth) };
}

/** Interpolates an angle the short way round (350 deg -> 10 deg passes through 0, not 180). */
export function lerpAngle(from: number, to: number, t: number): number {
  const full = Math.PI * 2;
  let delta = (to - from) % full;
  if (delta > Math.PI) delta -= full;
  if (delta < -Math.PI) delta += full;
  return from + delta * t;
}

/** Orbit radius at which a span of `span` metres fills the narrower side of a `fovDeg` perspective view. */
export function fitOrbitRadius(span: number, fovDeg: number, aspect: number): number {
  const halfV = (fovDeg * Math.PI) / 360;
  const halfH = Math.atan(Math.tan(halfV) * Math.max(0.1, aspect));
  const half = Math.min(halfV, halfH);
  return (Math.max(1, span) / 2) / Math.tan(half);
}
