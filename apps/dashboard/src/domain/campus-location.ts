// Pure campus-location domain math & presentation (PLAN-2026-12-17-campus-live-location.md).
// Zero I/O and zero server-only imports so both the Node ingestion pipeline and
// the 2D/3D browser views share a single projection, building matcher, and
// freshness classification.

export type CampusProjection = {
  readonly originLat: number;
  readonly originLon: number;
  readonly rotationDeg: number;
  readonly scale: number;
};

export type CampusBounds = {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
};

export type CampusPlace = {
  readonly name: string;
  readonly center: readonly [number, number];
  readonly bbox: readonly [number, number, number, number];
  readonly polygon: ReadonlyArray<readonly [number, number]>;
};

export type CampusElevationGrid = {
  readonly x0: number;
  readonly y0: number;
  readonly step: number;
  readonly nx: number;
  readonly ny: number;
  readonly scale: number;
  readonly values: readonly number[];
};

export type CampusLandmark = {
  readonly id: string;
  readonly short: string;
  readonly name: string;
  readonly xy: readonly [number, number];
};

export type CampusMapData = {
  readonly version: number;
  readonly campusName: string;
  readonly projection: CampusProjection;
  readonly bounds: CampusBounds;
  readonly outline: ReadonlyArray<readonly [number, number]>;
  readonly roads: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
  readonly blocks: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
  readonly water: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
  readonly places: readonly CampusPlace[];
  readonly landmarks: readonly CampusLandmark[];
  readonly elevation: CampusElevationGrid | null;
};

/**
 * Calibrated from 36/40 exact OpenStreetMap building bbox matches against
 * hitwh-campus-film v1.0.0 DATA.places (RMSE 2.44 m, median 1.46 m).
 * Origin (0, 0) sits at 主楼 · H 楼; the campus axis is rotated 27.5 deg CCW.
 */
export const HITWH_PROJECTION: CampusProjection = {
  originLat: 37.5288678,
  originLon: 122.0778166,
  rotationDeg: 27.4998,
  scale: 0.997338,
};

/** Exterior campus bounds matching hitwh-campus-film's allowed(x, y) envelope. */
export const HITWH_BOUNDS: CampusBounds = {
  minX: -1318,
  maxX: 541,
  minY: -873,
  maxY: 1162,
};

const EARTH_RADIUS_M = 6_378_137;
const DEG_TO_RAD = Math.PI / 180;
const NEARBY_PLACE_MAX_M = 80;
const LIVE_FRESHNESS_MS = 15 * 60_000;
const RECENT_FRESHNESS_MS = 2 * 60 * 60_000;

/**
 * Projects WGS-84 (lat, lon) into hitwh-campus-film local metric coordinates (x, y).
 * In Three.js world space this maps via v(x, y, z) = (x, z, -y).
 */
export function projectWgs84ToCampus(
  lat: number,
  lon: number,
  projection: CampusProjection = HITWH_PROJECTION,
): { x: number; y: number } {
  const cosOrigin = Math.cos(projection.originLat * DEG_TO_RAD);
  const east = (lon - projection.originLon) * DEG_TO_RAD * EARTH_RADIUS_M * cosOrigin;
  const north = (lat - projection.originLat) * DEG_TO_RAD * EARTH_RADIUS_M;
  const rad = projection.rotationDeg * DEG_TO_RAD;
  const c = Math.cos(rad) * projection.scale;
  const s = Math.sin(rad) * projection.scale;
  return {
    x: c * east - s * north,
    y: s * east + c * north,
  };
}

export function haversineDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

export function isInsideCampusBounds(x: number, y: number, bounds: CampusBounds = HITWH_BOUNDS): boolean {
  return x >= bounds.minX && x <= bounds.maxX && y >= bounds.minY && y <= bounds.maxY;
}

/** Bilinear terrain elevation lookup in meters from the 20 m campus DEM grid. */
export function sampleElevation(x: number, y: number, grid: CampusElevationGrid | null): number {
  if (!grid || grid.nx < 2 || grid.ny < 2 || grid.step <= 0) return 0;
  const fx = (x - grid.x0) / grid.step;
  const fy = (y - grid.y0) / grid.step;
  const ix = Math.max(0, Math.min(grid.nx - 2, Math.floor(fx)));
  const iy = Math.max(0, Math.min(grid.ny - 2, Math.floor(fy)));
  const tx = Math.max(0, Math.min(1, fx - ix));
  const ty = Math.max(0, Math.min(1, fy - iy));
  const at = (col: number, row: number) => (grid.values[row * grid.nx + col] ?? 0) * grid.scale;
  const z00 = at(ix, iy);
  const z10 = at(ix + 1, iy);
  const z01 = at(ix, iy + 1);
  const z11 = at(ix + 1, iy + 1);
  return (z00 * (1 - tx) + z10 * tx) * (1 - ty) + (z01 * (1 - tx) + z11 * tx) * ty;
}

/** Standard ray-casting point-in-polygon test in 2D campus meters. */
export function isPointInPolygon(x: number, y: number, polygon: ReadonlyArray<readonly [number, number]>): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i]![0];
    const yi = polygon[i]![1];
    const xj = polygon[j]![0];
    const yj = polygon[j]![1];
    const intersects = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointToSegmentDistance(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function distanceToPolygonMeters(x: number, y: number, polygon: ReadonlyArray<readonly [number, number]>): number {
  if (polygon.length === 0) return Number.POSITIVE_INFINITY;
  if (isPointInPolygon(x, y, polygon)) return 0;
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const d = pointToSegmentDistance(x, y, polygon[j]![0], polygon[j]![1], polygon[i]![0], polygon[i]![1]);
    if (d < best) best = d;
  }
  return best;
}

export type MatchedCampusPlace = {
  readonly name: string;
  readonly inside: boolean;
  readonly distanceMeters: number;
};

export function matchCampusPlace(
  x: number,
  y: number,
  places: readonly CampusPlace[],
  maxNearbyMeters: number = NEARBY_PLACE_MAX_M,
): MatchedCampusPlace | null {
  let nearest: MatchedCampusPlace | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const place of places) {
    const [minX, minY, maxX, maxY] = place.bbox;
    if (
      x < minX - maxNearbyMeters ||
      x > maxX + maxNearbyMeters ||
      y < minY - maxNearbyMeters ||
      y > maxY + maxNearbyMeters
    ) {
      continue;
    }
    if (isPointInPolygon(x, y, place.polygon)) {
      return { name: place.name, inside: true, distanceMeters: 0 };
    }
    const dist = distanceToPolygonMeters(x, y, place.polygon);
    if (dist <= maxNearbyMeters && dist < bestDist) {
      bestDist = dist;
      nearest = { name: place.name, inside: false, distanceMeters: Math.round(dist) };
    }
  }
  return nearest;
}

export type LocationPresence = "in_campus" | "at_home" | "off_campus";
export type LocationFreshness = "live" | "recent" | "stale";

export function locationFreshnessStatus(sourceUpdatedAt: string, now: Date = new Date()): LocationFreshness {
  const updatedMs = Date.parse(sourceUpdatedAt);
  if (!Number.isFinite(updatedMs)) return "stale";
  const ageMs = Math.max(0, now.getTime() - updatedMs);
  if (ageMs <= LIVE_FRESHNESS_MS) return "live";
  if (ageMs <= RECENT_FRESHNESS_MS) return "recent";
  return "stale";
}

export function formatDistanceLabel(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return "";
  if (meters < 1000) return `${Math.round(meters)} 米`;
  if (meters < 10_000) return `${(meters / 1000).toFixed(1)} 公里`;
  return `${Math.round(meters / 1000)} 公里`;
}

export type LocationPresenceSummary = {
  readonly presence: LocationPresence;
  readonly headline: string;
  readonly detail: string | null;
};

export function classifyLocationPresence(input: {
  readonly inCampus: boolean;
  readonly haState: string;
  readonly placeName: string | null;
  readonly insideBuilding: boolean;
  readonly placeDistanceMeters: number | null;
  readonly geocodedLabel: string | null;
  readonly campusDistanceMeters: number;
  readonly homeDistanceMeters: number | null;
}): LocationPresenceSummary {
  if (input.inCampus) {
    if (input.placeName) {
      return {
        presence: "in_campus",
        headline: input.insideBuilding ? `在 ${input.placeName}` : `在 ${input.placeName} 附近`,
        detail:
          !input.insideBuilding && input.placeDistanceMeters !== null && input.placeDistanceMeters > 0
            ? `距 ${input.placeName} 约 ${Math.round(input.placeDistanceMeters)} 米`
            : "威海校区内",
      };
    }
    return {
      presence: "in_campus",
      headline: "在威海校区内",
      detail: input.geocodedLabel || null,
    };
  }

  const isHome = input.haState === "home" || (input.homeDistanceMeters !== null && input.homeDistanceMeters <= 150);
  if (isHome) {
    return {
      presence: "at_home",
      headline: "已在家中",
      detail: input.geocodedLabel || null,
    };
  }

  const distText = `距威海校区 ${formatDistanceLabel(input.campusDistanceMeters)}`;
  return {
    presence: "off_campus",
    headline: input.geocodedLabel ? `不在校内 · ${input.geocodedLabel}` : "目前不在威海校内",
    detail: distText,
  };
}

export type TrailCandidate = {
  readonly campus_x: number;
  readonly campus_y: number;
  readonly campus_z: number;
  readonly in_campus: boolean;
  readonly source_updated_at: string;
};

/**
 * Keeps campus-interior trail points in ascending chronological order while
 * dropping stationary GPS jitter (< minMoveMeters from previous kept point).
 */
export function compactTrailPoints<T extends TrailCandidate>(
  samples: readonly T[],
  minMoveMeters: number = 12,
  maxPoints: number = 120,
): T[] {
  const chronological = [...samples]
    .filter((sample) => sample.in_campus)
    .sort((a, b) => a.source_updated_at.localeCompare(b.source_updated_at));
  const kept: T[] = [];
  for (const point of chronological) {
    const prev = kept.length > 0 ? kept[kept.length - 1] : undefined;
    if (!prev || Math.hypot(point.campus_x - prev.campus_x, point.campus_y - prev.campus_y) >= minMoveMeters) {
      kept.push(point);
    }
  }
  if (kept.length <= maxPoints) return kept;
  return kept.slice(kept.length - maxPoints);
}
