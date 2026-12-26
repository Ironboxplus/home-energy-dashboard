import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  HITWH_PROJECTION,
  classifyLocationPresence,
  compactTrailPoints,
  haversineDistanceMeters,
  isInsideCampusBounds,
  isPointInPolygon,
  locationFreshnessStatus,
  matchCampusPlace,
  projectWgs84ToCampus,
  sampleElevation,
  type CampusMapData,
} from "@/domain/campus-location";

const campusMap = JSON.parse(
  readFileSync(resolve(process.cwd(), "public/campus/hitwh-campus-map-v1.json"), "utf8"),
) as CampusMapData;

describe("campus-location domain", () => {
  it("projects real HITWH WGS-84 landmarks onto the calibrated campus coordinate system within 5m", () => {
    // Origin (0, 0) at 主楼 H 楼
    const origin = projectWgs84ToCampus(HITWH_PROJECTION.originLat, HITWH_PROJECTION.originLon);
    expect(Math.hypot(origin.x, origin.y)).toBeLessThan(0.01);

    // Real OSM center of 哈尔滨工业大学（威海）图书馆 -> expected around (-258, 728)
    const library = projectWgs84ToCampus(37.5357548, 122.0790401, campusMap.projection);
    expect(Math.hypot(library.x - -257.99, library.y - 728.33)).toBeLessThan(5);
    expect(isInsideCampusBounds(library.x, library.y, campusMap.bounds)).toBe(true);

    // Real OSM center of 探海楼 -> expected around (-389.3, 824.0)
    const tanhai = projectWgs84ToCampus(37.5370781, 122.0782139, campusMap.projection);
    expect(Math.hypot(tanhai.x - -389.33, tanhai.y - 824.0)).toBeLessThan(5);
  });

  it("matches enclosing buildings and nearby buildings from real hitwh-campus-map-v1.json polygons", () => {
    const libraryCenter = campusMap.places.find((p) => p.name.includes("图书馆"));
    expect(libraryCenter).toBeDefined();
    const insideHit = matchCampusPlace(libraryCenter!.center[0], libraryCenter!.center[1], campusMap.places);
    expect(insideHit).not.toBeNull();
    expect(insideHit!.name).toBe(libraryCenter!.name);
    expect(insideHit!.inside).toBe(true);
    expect(insideHit!.distanceMeters).toBe(0);

    // Point just outside the library polygon (~20m west)
    const nearX = libraryCenter!.bbox[0] - 20;
    const nearY = libraryCenter!.center[1];
    const nearHit = matchCampusPlace(nearX, nearY, campusMap.places);
    expect(nearHit).not.toBeNull();
    expect(nearHit!.inside).toBe(false);
    expect(nearHit!.distanceMeters).toBeGreaterThan(0);
    expect(nearHit!.distanceMeters).toBeLessThanOrEqual(80);

    // Far out in the sea (-1250, 1100): no building within 80m
    expect(matchCampusPlace(-1250, 1100, campusMap.places)).toBeNull();
  });

  it("samples positive hillside elevation at Library and Dorm 14 and sea-level at Main Building", () => {
    const mainZ = sampleElevation(0, 0, campusMap.elevation);
    const libZ = sampleElevation(-256, 727, campusMap.elevation);
    const dorm14Z = sampleElevation(174, 521, campusMap.elevation);
    expect(mainZ).toBeCloseTo(0, 0);
    expect(libZ).toBeGreaterThan(15);
    expect(dorm14Z).toBeGreaterThan(35);
  });

  it("classifies in_campus, at_home, and off_campus states cleanly", () => {
    const inLib = classifyLocationPresence({
      inCampus: true,
      haState: "not_home",
      placeName: "图书馆",
      insideBuilding: true,
      placeDistanceMeters: 0,
      geocodedLabel: "山东省威海市环翠区",
      campusDistanceMeters: 770,
      homeDistanceMeters: 500_000,
    });
    expect(inLib).toEqual({ presence: "in_campus", headline: "在 图书馆", detail: "威海校区内" });

    const atHome = classifyLocationPresence({
      inCampus: false,
      haState: "home",
      placeName: null,
      insideBuilding: false,
      placeDistanceMeters: null,
      geocodedLabel: "某地",
      campusDistanceMeters: 600_000,
      homeDistanceMeters: 12,
    });
    expect(atHome.presence).toBe("at_home");
    expect(atHome.headline).toBe("已在家中");

    const offCampus = classifyLocationPresence({
      inCampus: false,
      haState: "not_home",
      placeName: null,
      insideBuilding: false,
      placeDistanceMeters: null,
      geocodedLabel: "威海市环翠区",
      campusDistanceMeters: 4_200,
      homeDistanceMeters: 600_000,
    });
    expect(offCampus.presence).toBe("off_campus");
    expect(offCampus.headline).toContain("威海市环翠区");
    expect(offCampus.detail).toContain("4.2 公里");
  });

  it("classifies freshness honestly and compacts jittery trail samples", () => {
    const now = new Date("2026-12-17T12:00:00.000Z");
    expect(locationFreshnessStatus("2026-12-17T11:55:00.000Z", now)).toBe("live");
    expect(locationFreshnessStatus("2026-12-17T10:30:00.000Z", now)).toBe("recent");
    expect(locationFreshnessStatus("2026-12-17T08:00:00.000Z", now)).toBe("stale");

    const compacted = compactTrailPoints(
      [
        { campus_x: 0, campus_y: 0, campus_z: 0, in_campus: true, source_updated_at: "2026-12-17T01:00:00.000Z" },
        { campus_x: 3, campus_y: 4, campus_z: 0, in_campus: true, source_updated_at: "2026-12-17T01:01:00.000Z" }, // 5m jitter -> dropped
        { campus_x: 20, campus_y: 0, campus_z: 0, in_campus: true, source_updated_at: "2026-12-17T01:02:00.000Z" }, // 20m -> kept
        { campus_x: 9999, campus_y: 9999, campus_z: 0, in_campus: false, source_updated_at: "2026-12-17T01:03:00.000Z" }, // off campus -> dropped
      ],
      12,
    );
    expect(compacted.map((p) => p.campus_x)).toEqual([0, 20]);
  });

  it("handles degenerate polygons and haversine zero distance safely", () => {
    expect(isPointInPolygon(0, 0, [])).toBe(false);
    expect(haversineDistanceMeters(37.53, 122.07, 37.53, 122.07)).toBe(0);
  });
});
