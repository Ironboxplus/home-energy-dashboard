import { describe, expect, it } from "vitest";
import { HITWH_BOUNDS, HITWH_PROJECTION, type CampusElevationGrid, type CampusLandmark } from "@/domain/campus-location";
import {
  CAMPUS_FOCUS_TARGETS,
  CAMPUS_MAP_PALETTE,
  accuracyLabel,
  batteryReadout,
  boundsOfPoints,
  boxesOverlap,
  buildTerrainPixels,
  campusHeadingDeg,
  campusSunPosition,
  canvasPixelRatio,
  centreViewOn,
  clampView,
  comfortableScale,
  downloadProgressLabel,
  easeInOutCubic,
  fitBoundsView,
  fitBoundsViewInsets,
  fitOrbitRadius,
  focusPoint,
  hillshadeFactor,
  interpolateView,
  landmarkPosition,
  lerpAngle,
  locationAgeLabel,
  mapViewLimits,
  markerAppearance,
  orbitOffset,
  pickNonOverlapping,
  pulsePhase,
  rendererPixelRatio,
  sceneLighting,
  screenToWorld,
  shortPlaceName,
  spriteScaleForPixels,
  sunDirectionInScene,
  terrainRgb,
  terrainWorldRect,
  toSceneVector,
  worldToScreen,
  zoomViewAt,
  type MapView,
} from "@/features/campus/campus-ui";

// Pure presentation math behind /campus (PLAN-2026-12-17-campus-live-location.md
// §2.3 / §2.3.1). Every number the 2D canvas, the 3D scene and the readouts
// show passes through these functions, so they are pinned here rather than
// eyeballed on a phone.

const OUTLINE = { minX: -767, maxX: 335.2, minY: -413.6, maxY: 1074.5 };
const VIEW: MapView = { cx: 100, cy: -50, scale: 2 };
const LIMITS = { minScale: 0.2, maxScale: 6, bounds: HITWH_BOUNDS };
const PHONE = { width: 360, height: 660 };

const LANDMARKS: CampusLandmark[] = [
  { id: "main", short: "主楼", name: "主楼 · H 楼", xy: [0, 0] },
  { id: "library", short: "图书馆", name: "图书馆", xy: [-250, 730] },
];

function close(actual: number, expected: number, digits = 6) {
  expect(actual).toBeCloseTo(expected, digits);
}

describe("2D view transform", () => {
  it("maps the view centre to the screen centre and +y up the screen", () => {
    expect(worldToScreen(VIEW, 400, 300, 100, -50)).toEqual([200, 150]);
    const [sx, sy] = worldToScreen(VIEW, 400, 300, 110, -40);
    expect(sx).toBe(220);
    expect(sy).toBe(130);
  });

  it("round-trips screen -> world -> screen", () => {
    const [wx, wy] = screenToWorld(VIEW, 400, 300, 37, 281);
    const [sx, sy] = worldToScreen(VIEW, 400, 300, wx, wy);
    close(sx, 37);
    close(sy, 281);
  });

  it("fits bounds inside the padded viewport, limited by the tighter axis", () => {
    const view = fitBoundsView({ minX: 0, maxX: 100, minY: 0, maxY: 50 }, 248, 248, 24);
    expect(view).toEqual({ cx: 50, cy: 25, scale: 2 });
  });

  it("fits bounds into the part of the screen the header and bottom bar leave uncovered", () => {
    const bounds = { minX: -100, maxX: 100, minY: -100, maxY: 100 };
    const view = fitBoundsViewInsets(bounds, 400, 600, { top: 150, right: 0, bottom: 50, left: 0 });
    expect(view.scale).toBe(2);
    // The uncovered band is y 150..550, centred at 350: the bounds' centre lands there, not at 300.
    const [, sy] = worldToScreen(view, 400, 600, 0, 0);
    close(sy, 350);
    const [, top] = worldToScreen(view, 400, 600, 0, 100);
    close(top, 150);
  });

  it("centres a point in the uncovered area", () => {
    const view = centreViewOn(-256, 727, 3, 360, 660, { top: 120, right: 0, bottom: 80, left: 20 });
    const [sx, sy] = worldToScreen(view, 360, 660, -256, 727);
    close(sx, 20 + 340 / 2);
    close(sy, 120 + 460 / 2);
  });

  it("clamps scale and keeps the centre inside the campus envelope", () => {
    expect(clampView({ cx: 5000, cy: -5000, scale: 99 }, LIMITS)).toEqual({ cx: HITWH_BOUNDS.maxX, cy: HITWH_BOUNDS.minY, scale: 6 });
    expect(clampView({ cx: 0, cy: 0, scale: 0.01 }, LIMITS).scale).toBe(0.2);
  });

  it("zooms about the pointer: the world point under the finger stays under it", () => {
    const before = screenToWorld(VIEW, 400, 300, 90, 210);
    const zoomed = zoomViewAt(VIEW, 400, 300, 90, 210, 1.5, LIMITS);
    expect(zoomed.scale).toBe(3);
    const after = screenToWorld(zoomed, 400, 300, 90, 210);
    close(after[0], before[0]);
    close(after[1], before[1]);
  });

  it("a comfortable focus shows ~320 m across the shorter side", () => {
    expect(comfortableScale(360, 660)).toBeCloseTo(360 / 320);
    expect(comfortableScale(1200, 800)).toBeCloseTo(800 / 320);
  });

  it("zoom limits run from a bit beyond the whole campus in to street level", () => {
    const limits = mapViewLimits(OUTLINE, HITWH_BOUNDS, PHONE.width, PHONE.height);
    const fit = fitBoundsView(OUTLINE, PHONE.width, PHONE.height, 16).scale;
    close(limits.minScale, fit * 0.7);
    expect(limits.maxScale).toBe(6);
    expect(limits.bounds).toBe(HITWH_BOUNDS);
  });
});

describe("fly animation", () => {
  it("eases from 0 to 1 symmetrically", () => {
    expect(easeInOutCubic(0)).toBe(0);
    expect(easeInOutCubic(1)).toBe(1);
    close(easeInOutCubic(0.5), 0.5);
    expect(easeInOutCubic(-1)).toBe(0);
    expect(easeInOutCubic(2)).toBe(1);
  });

  it("starts and ends exactly on the two views", () => {
    const from: MapView = { cx: 0, cy: 0, scale: 1 };
    const to: MapView = { cx: -760, cy: 746, scale: 2 };
    expect(interpolateView(from, to, 0, 360)).toEqual(from);
    const end = interpolateView(from, to, 1, 360);
    close(end.cx, to.cx);
    close(end.cy, to.cy);
    close(end.scale, to.scale);
  });

  it("zooms out mid-flight on a jump longer than the screen can show", () => {
    const from: MapView = { cx: 0, cy: 0, scale: 2 };
    const to: MapView = { cx: -760, cy: 746, scale: 2 };
    const mid = interpolateView(from, to, 0.5, 360);
    expect(mid.scale).toBeLessThan(2);
    // Without a viewport there is no dip, only the geometric scale path.
    close(interpolateView(from, to, 0.5).scale, 2);
  });
});

describe("shared geometry", () => {
  it("uses hitwh-campus-film's v(x, y, z) = (x, z, -y)", () => {
    expect(toSceneVector(10, 20, 3)).toEqual({ x: 10, y: 3, z: -20 });
  });

  it("turns a compass course into a heading on the rotated campus map", () => {
    close(campusHeadingDeg(HITWH_PROJECTION.rotationDeg), 0);
    close(campusHeadingDeg(0), 360 - HITWH_PROJECTION.rotationDeg);
    close(campusHeadingDeg(90, 30), 60);
  });

  it("bounds a point list, and has no bounds for none", () => {
    expect(boundsOfPoints([[1, 5], [-3, 2], [4, -7]])).toEqual({ minX: -3, maxX: 4, minY: -7, maxY: 5 });
    expect(boundsOfPoints([])).toBeNull();
  });

  it("drops the university prefix from a building name, and only that", () => {
    expect(shortPlaceName("某某工业大学（威海）图书馆")).toBe("图书馆");
    expect(shortPlaceName("十四公寓 A 栋")).toBe("十四公寓 A 栋");
    expect(shortPlaceName("某某大学（威海）")).toBe("某某大学（威海）");
  });

  it("sizes a fixed-pixel sprite so it stays N px tall at any viewport height", () => {
    // scale * cot(fov/2) is the sprite's NDC height; NDC spans 2 over the viewport height.
    const scale = spriteScaleForPixels(30, 600, 45);
    close((scale / Math.tan((45 * Math.PI) / 360)) * (600 / 2), 30);
    expect(spriteScaleForPixels(30, 0, 45)).toBe(0);
  });
});

describe("quick-focus targets", () => {
  it("offers 我的位置 first and 全校俯瞰 last, every one with a label", () => {
    expect(CAMPUS_FOCUS_TARGETS[0]?.id).toBe("me");
    expect(CAMPUS_FOCUS_TARGETS[CAMPUS_FOCUS_TARGETS.length - 1]?.id).toBe("overview");
    expect(CAMPUS_FOCUS_TARGETS.every((target) => target.label.length > 0)).toBe(true);
  });

  it("reads a landmark from the map and falls back to the v1 position when it is missing", () => {
    expect(landmarkPosition("library", LANDMARKS)).toEqual([-250, 730]);
    expect(landmarkPosition("coast", LANDMARKS)).toEqual([-760, 746]);
  });

  it("knows where each target is, and that 我的位置 needs a position", () => {
    expect(focusPoint("main", LANDMARKS, null)).toEqual([0, 0]);
    expect(focusPoint("me", LANDMARKS, { x: 12, y: -34 })).toEqual([12, -34]);
    expect(focusPoint("me", LANDMARKS, null)).toBeNull();
    expect(focusPoint("overview", LANDMARKS, { x: 1, y: 1 })).toBeNull();
  });
});

describe("readouts", () => {
  it("accuracy in metres, kilometres past 1 km, nothing when unknown", () => {
    expect(accuracyLabel(18.4)).toBe("±18米");
    expect(accuracyLabel(0.2)).toBe("±1米");
    expect(accuracyLabel(1500)).toBe("±1.5公里");
    expect(accuracyLabel(null)).toBeNull();
    expect(accuracyLabel(undefined)).toBeNull();
    expect(accuracyLabel(-3)).toBeNull();
    expect(accuracyLabel(Number.NaN)).toBeNull();
  });

  it("battery: clamped percent, charging from either HA state, low only when not charging", () => {
    expect(batteryReadout(83.6, "discharging")).toEqual({ label: "84%", charging: false, low: false, level: "full" });
    expect(batteryReadout(15, "Charging")).toEqual({ label: "15%", charging: true, low: false, level: "low" });
    expect(batteryReadout(15, "discharging")).toEqual({ label: "15%", charging: false, low: true, level: "low" });
    expect(batteryReadout(100, "full")?.charging).toBe(true);
    expect(batteryReadout(140, null)?.label).toBe("100%");
    expect(batteryReadout(45, null)?.level).toBe("medium");
    expect(batteryReadout(null, "charging")).toBeNull();
  });

  it("says a stale fix is stale instead of passing it off as current", () => {
    const now = new Date("2026-12-17T12:00:00Z");
    expect(locationAgeLabel("2026-12-17T11:59:40Z", "live", now)).toBe("刚刚");
    expect(locationAgeLabel("2026-12-17T11:57:00Z", "live", now)).toBe("3分钟前");
    expect(locationAgeLabel("2026-12-07T08:46:39Z", "stale", now)).toBe("10天前 · 暂未更新");
  });

  it("download progress as a percent while the size is known, megabytes while it is not", () => {
    expect(downloadProgressLabel(1_944_020, 3_888_040)).toBe("50%");
    expect(downloadProgressLabel(5, 3)).toBe("100%");
    expect(downloadProgressLabel(1_258_291, null)).toBe("1.2 MB");
    expect(downloadProgressLabel(10, 0)).toBe("0.0 MB");
  });
});

describe("sun and sky over 小石岛湾", () => {
  it("stands high and due south at solar noon in June", () => {
    // Solar noon at 122.08 E is ~11:52 Beijing time = 03:52 UTC.
    const sun = campusSunPosition(new Date("2026-06-21T03:52:00Z"));
    expect(sun.phase).toBe("day");
    expect(sun.elevationDeg).toBeGreaterThan(73);
    expect(sun.elevationDeg).toBeLessThan(77);
    expect(Math.abs(sun.azimuthDeg - 180)).toBeLessThan(5);
  });

  it("is low in December noon, dusk before 5 pm, night by 6 pm, rises in the east", () => {
    const noon = campusSunPosition(new Date("2026-12-17T03:55:00Z"));
    expect(noon.phase).toBe("day");
    expect(noon.elevationDeg).toBeGreaterThan(26);
    expect(noon.elevationDeg).toBeLessThan(31);
    expect(campusSunPosition(new Date("2026-12-17T08:50:00Z")).phase).toBe("dusk");
    expect(campusSunPosition(new Date("2026-12-17T10:00:00Z")).phase).toBe("night");
    const morning = campusSunPosition(new Date("2026-12-17T00:30:00Z"));
    expect(morning.azimuthDeg).toBeGreaterThan(90);
    expect(morning.azimuthDeg).toBeLessThan(150);
  });

  it("points the scene light at the sun as a unit vector, and keeps it above the ground at night", () => {
    const day = sunDirectionInScene({ elevationDeg: 30, azimuthDeg: 180, phase: "day" }, 0);
    close(Math.hypot(day.x, day.y, day.z), 1);
    close(day.y, Math.sin(Math.PI / 6));
    // Due south on an unrotated campus is -y in campus metres, i.e. +z in the scene.
    expect(day.z).toBeGreaterThan(0.8);
    close(day.x, 0);
    const night = sunDirectionInScene({ elevationDeg: -40, azimuthDeg: 0, phase: "night" }, 0);
    close(night.y, Math.sin((35 * Math.PI) / 180));
  });

  it("lights each phase differently and darkens the sky at night", () => {
    const day = sceneLighting("day");
    const dusk = sceneLighting("dusk");
    const night = sceneLighting("night");
    expect(new Set([day.sky, dusk.sky, night.sky]).size).toBe(3);
    const luminance = (hex: number) => ((hex >> 16) & 255) + ((hex >> 8) & 255) + (hex & 255);
    expect(luminance(night.sky)).toBeLessThan(luminance(day.sky));
    expect(night.sunIntensity).toBeLessThan(day.sunIntensity);
    // Still bright enough to read the buildings at night.
    expect(night.hemisphereIntensity).toBeGreaterThan(1);
  });
});

describe("device budget for the 荣耀 9X", () => {
  it("caps the 2D backing store at DPR 2, and survives a missing DPR", () => {
    expect(canvasPixelRatio(3)).toBe(2);
    expect(canvasPixelRatio(1.5)).toBe(1.5);
    expect(canvasPixelRatio(undefined)).toBe(1);
    expect(canvasPixelRatio(0)).toBe(1);
    expect(canvasPixelRatio(Number.NaN)).toBe(1);
  });

  it("draws WebGL at <= 1.25 on a phone and <= 1.5 on a desktop, never above the device", () => {
    expect(rendererPixelRatio(3, 360, true)).toBe(1.25);
    expect(rendererPixelRatio(3, 1280, true)).toBe(1.25);
    expect(rendererPixelRatio(2, 780, false)).toBe(1.25);
    expect(rendererPixelRatio(2, 1920, false)).toBe(1.5);
    expect(rendererPixelRatio(1, 1920, false)).toBe(1);
    expect(rendererPixelRatio(undefined, 360, true)).toBe(1);
  });

  it("breathes only on a live fix and greys out a stale one", () => {
    expect(markerAppearance("live")).toEqual({ pulse: true, muted: false });
    expect(markerAppearance("recent")).toEqual({ pulse: false, muted: false });
    expect(markerAppearance("stale")).toEqual({ pulse: false, muted: true });
  });

  it("walks the breath phase from 0 to 1 once per period", () => {
    expect(pulsePhase(0, 1800)).toBe(0);
    close(pulsePhase(900, 1800), 0.5);
    close(pulsePhase(2700, 1800), 0.5);
    expect(pulsePhase(-450, 1800)).toBeCloseTo(0.75);
  });
});

describe("2D palette and terrain wash", () => {
  it("gives the canvas plain hex colours, which Chrome 74's canvas can parse", () => {
    for (const theme of ["light", "dark"] as const) {
      for (const value of Object.values(CAMPUS_MAP_PALETTE[theme])) expect(value).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(CAMPUS_MAP_PALETTE.light.accent).toBe("#00948c");
  });

  it("colours the bay as sea and blends up through lowland to the hills", () => {
    expect(terrainRgb(-5, "light")).toEqual([191, 229, 245]);
    expect(terrainRgb(0.3, "light")).toEqual([191, 229, 245]);
    expect(terrainRgb(1.5, "light")).toEqual([238, 240, 230]);
    expect(terrainRgb(500, "light")).toEqual([194, 212, 178]);
    expect(terrainRgb(Number.NaN, "dark")).toEqual([14, 37, 48]);
    const mid = terrainRgb(30, "light");
    expect(mid[0]).toBeLessThan(226);
    expect(mid[0]).toBeGreaterThan(211);
  });

  it("leaves flat ground unshaded and lights slopes facing the upper left", () => {
    close(hillshadeFactor(0, 0), 1);
    // Ground rising toward +x faces -x (west), the side the light comes from.
    expect(hillshadeFactor(0.5, 0)).toBeGreaterThan(1);
    expect(hillshadeFactor(-0.5, 0)).toBeLessThan(1);
    expect(hillshadeFactor(-50, -50)).toBeGreaterThanOrEqual(0.72);
    expect(hillshadeFactor(50, 50)).toBeLessThanOrEqual(1.12);
  });

  it("writes the elevation grid north-up, one opaque pixel per grid point", () => {
    // 2 x 2 grid: the south row (row 0) is sea, the north row (row 1) is a 60 m hill.
    const grid: CampusElevationGrid = { x0: 0, y0: 0, step: 20, nx: 2, ny: 2, scale: 0.1, values: [0, 0, 600, 600] };
    const pixels = buildTerrainPixels(grid, "light");
    expect(pixels.length).toBe(16);
    // Image row 0 = north = the hill; image row 1 = south = the sea.
    expect(Array.from(pixels.slice(8, 12))).toEqual([191, 229, 245, 255]);
    expect(pixels[0]).toBeLessThan(220);
    expect(pixels[3]).toBe(255);
    expect(terrainWorldRect(grid)).toEqual({ minX: -10, maxX: 30, minY: -10, maxY: 30 });
  });
});

describe("label placement", () => {
  it("detects overlap but not boxes that merely touch", () => {
    expect(boxesOverlap({ x: 0, y: 0, width: 10, height: 10 }, { x: 5, y: 5, width: 10, height: 10 })).toBe(true);
    expect(boxesOverlap({ x: 0, y: 0, width: 10, height: 10 }, { x: 10, y: 0, width: 10, height: 10 })).toBe(false);
  });

  it("keeps candidates in priority order and drops any that would cover a kept one", () => {
    const kept = pickNonOverlapping([
      { id: "主楼", x: 0, y: 0, width: 40, height: 20 },
      { id: "H楼", x: 10, y: 5, width: 40, height: 20 },
      { id: "南门", x: 0, y: 40, width: 40, height: 20 },
      { id: "校训石", x: 30, y: 45, width: 40, height: 20 },
    ]);
    expect(kept.map((box) => box.id)).toEqual(["主楼", "南门"]);
  });
});

describe("3D camera framing", () => {
  it("follows three's Spherical convention", () => {
    const above = orbitOffset(10, 0, 0);
    close(above.x, 0);
    close(above.y, 10);
    close(above.z, 0);
    const south = orbitOffset(10, Math.PI / 2, 0);
    close(south.z, 10);
    close(south.y, 0);
    const east = orbitOffset(10, Math.PI / 2, Math.PI / 2);
    close(east.x, 10);
  });

  it("turns the short way round", () => {
    const deg = Math.PI / 180;
    close(lerpAngle(350 * deg, 10 * deg, 0.5), 360 * deg);
    close(lerpAngle(10 * deg, 350 * deg, 0.5), 0);
    close(lerpAngle(0, 90 * deg, 0.5), 45 * deg);
  });

  it("backs off far enough for a span to fit the narrower field of view", () => {
    const portrait = fitOrbitRadius(1000, 45, 0.5);
    const landscape = fitOrbitRadius(1000, 45, 2);
    expect(portrait).toBeGreaterThan(landscape);
    close(landscape, 500 / Math.tan((22.5 * Math.PI) / 180));
  });
});
