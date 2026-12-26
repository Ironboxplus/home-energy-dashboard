import "server-only";

import type { HassEntities } from "home-assistant-js-websocket";
import campusMapRaw from "../../../public/campus/hitwh-campus-map-v1.json";
import {
  campusLocationSnapshotSchema,
  type CampusLocationPoint,
  type CampusLocationSnapshot,
  type CampusLocationTrailPoint,
} from "@/contracts/campus-location";
import {
  HITWH_BOUNDS,
  HITWH_PROJECTION,
  classifyLocationPresence,
  compactTrailPoints,
  haversineDistanceMeters,
  isInsideCampusBounds,
  locationFreshnessStatus,
  matchCampusPlace,
  projectWgs84ToCampus,
  sampleElevation,
  type CampusElevationGrid,
  type CampusPlace,
  type CampusProjection,
} from "@/domain/campus-location";
import { nowIso, shanghaiDateForInstant } from "@/domain/time";
import { loadEntityMap, type EntityMap } from "@/server/config/entity-map";
import { createDatabase, type SqliteDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { LocationRepository, type LocationSampleRow } from "@/server/db/repositories/location-repository";
import { getServerEnvironment, readHomeAssistantToken } from "@/server/env";
import { HomeAssistantClient } from "@/server/home-assistant/client";
import {
  parseHaBatteryLevel,
  parseHaBatteryState,
  parseHaGeocodedLabel,
  parseHaTrackerState,
  parseHaZoneCoordinates,
} from "@/server/home-assistant/location-adapter";
import { logSafe } from "@/server/observability/logger";
import { getLocationStreamHub, type LocationStreamHub } from "@/server/services/location-stream";

type CachedCampusGeometry = {
  readonly projection: CampusProjection;
  readonly places: readonly CampusPlace[];
  readonly elevation: CampusElevationGrid | null;
};

let cachedGeometry: CachedCampusGeometry | null = null;

function loadCampusGeometry(): CachedCampusGeometry {
  if (cachedGeometry) return cachedGeometry;
  const raw = campusMapRaw as unknown as {
    projection?: CampusProjection;
    places?: CampusPlace[];
    elevation?: CampusElevationGrid | null;
  };
  cachedGeometry = {
    projection: raw.projection ?? HITWH_PROJECTION,
    places: Array.isArray(raw.places) ? raw.places : [],
    elevation: raw.elevation ?? null,
  };
  return cachedGeometry;
}

function shanghaiDayStartIso(instantIso: string): string {
  const dateStr = shanghaiDateForInstant(new Date(instantIso));
  return new Date(`${dateStr}T00:00:00+08:00`).toISOString();
}

function buildPublicPoint(row: LocationSampleRow, now: Date, projection: CampusProjection): CampusLocationPoint {
  const campusDistanceM = Math.round(
    haversineDistanceMeters(row.latitude, row.longitude, projection.originLat, projection.originLon),
  );
  const summary = classifyLocationPresence({
    inCampus: row.inCampus,
    haState: row.haState,
    placeName: row.placeName,
    insideBuilding: row.insideBuilding,
    placeDistanceMeters: row.placeDistanceM,
    geocodedLabel: row.geocodedLabel,
    campusDistanceMeters: campusDistanceM,
    homeDistanceMeters: row.homeDistanceM,
  });
  return {
    presence: summary.presence,
    headline: summary.headline,
    detail: summary.detail,
    freshness: locationFreshnessStatus(row.sourceUpdatedAt, now),
    campus_x: Number(row.campusX.toFixed(2)),
    campus_y: Number(row.campusY.toFixed(2)),
    campus_z: Number(row.campusZ.toFixed(2)),
    in_campus: row.inCampus,
    place_name: row.placeName,
    place_distance_m: row.placeDistanceM,
    inside_building: row.insideBuilding,
    gps_accuracy_m: row.gpsAccuracyM,
    speed_mps: row.speedMps,
    course_deg: row.courseDeg,
    battery_pct: row.batteryPct,
    battery_state: row.batteryState,
    geocoded_label: row.geocodedLabel,
    campus_distance_m: campusDistanceM,
    home_distance_m: row.homeDistanceM !== null ? Math.round(row.homeDistanceM) : null,
    source_updated_at: row.sourceUpdatedAt,
  };
}

function buildSnapshotFromRepository(
  repository: LocationRepository,
  subjectId: string,
  configured: boolean,
  canManageSharing: boolean,
  now: Date = new Date(),
): CampusLocationSnapshot {
  const geometry = loadCampusGeometry();
  const paused = repository.isSharingPaused(subjectId);
  if (!configured || paused) {
    return campusLocationSnapshotSchema.parse({
      configured,
      sharing_paused: paused,
      can_manage_sharing: canManageSharing,
      generated_at: now.toISOString(),
      current: null,
      trail: [],
    });
  }

  const latest = repository.readLatestSample(subjectId);
  if (!latest) {
    return campusLocationSnapshotSchema.parse({
      configured: true,
      sharing_paused: false,
      can_manage_sharing: canManageSharing,
      generated_at: now.toISOString(),
      current: null,
      trail: [],
    });
  }

  const sinceIso = shanghaiDayStartIso(latest.sourceUpdatedAt);
  const rawTrail = repository.listSamplesSince(subjectId, sinceIso, 600);
  const compacted = compactTrailPoints(
    rawTrail.map((item) => ({
      campus_x: Number(item.campusX.toFixed(2)),
      campus_y: Number(item.campusY.toFixed(2)),
      campus_z: Number(item.campusZ.toFixed(2)),
      in_campus: item.inCampus,
      source_updated_at: item.sourceUpdatedAt,
    })),
  );
  const trail: CampusLocationTrailPoint[] = compacted.map(({ campus_x, campus_y, campus_z, source_updated_at }) => ({
    campus_x,
    campus_y,
    campus_z,
    source_updated_at,
  }));

  return campusLocationSnapshotSchema.parse({
    configured: true,
    sharing_paused: false,
    can_manage_sharing: canManageSharing,
    generated_at: now.toISOString(),
    current: buildPublicPoint(latest, now, geometry.projection),
    trail,
  });
}

function toSampleRow(
  subjectId: string,
  entities: Record<string, unknown>,
  entityMap: EntityMap,
  recordedAt: string,
): LocationSampleRow | null {
  const trackerId = entityMap.entities.location_tracker;
  if (!trackerId) return null;
  const tracker = parseHaTrackerState(entities[trackerId]);
  if (!tracker) return null;

  const geometry = loadCampusGeometry();
  const { x, y } = projectWgs84ToCampus(tracker.latitude, tracker.longitude, geometry.projection);
  const inCampus = isInsideCampusBounds(x, y, HITWH_BOUNDS);
  const campusZ = inCampus ? sampleElevation(x, y, geometry.elevation) : 0;
  const matched = inCampus ? matchCampusPlace(x, y, geometry.places) : null;

  const batteryPct = entityMap.entities.location_battery
    ? parseHaBatteryLevel(entities[entityMap.entities.location_battery])
    : null;
  const batteryState = entityMap.entities.location_battery_state
    ? parseHaBatteryState(entities[entityMap.entities.location_battery_state])
    : null;
  const geocodedLabel = entityMap.entities.location_geocoded
    ? parseHaGeocodedLabel(entities[entityMap.entities.location_geocoded])
    : null;
  const homeZone = entityMap.entities.location_home_zone
    ? parseHaZoneCoordinates(entities[entityMap.entities.location_home_zone])
    : null;
  const homeDistanceM = homeZone
    ? haversineDistanceMeters(tracker.latitude, tracker.longitude, homeZone.latitude, homeZone.longitude)
    : null;

  return {
    subjectId,
    trackerEntityId: tracker.entityId,
    latitude: tracker.latitude,
    longitude: tracker.longitude,
    gpsAccuracyM: tracker.gpsAccuracyM,
    altitudeM: tracker.altitudeM,
    speedMps: tracker.speedMps,
    courseDeg: tracker.courseDeg,
    haState: tracker.haState,
    batteryPct,
    batteryState,
    geocodedLabel,
    homeDistanceM,
    campusX: x,
    campusY: y,
    campusZ,
    inCampus,
    placeName: matched?.name ?? null,
    placeDistanceM: matched ? matched.distanceMeters : null,
    insideBuilding: matched?.inside ?? false,
    sourceUpdatedAt: tracker.sourceUpdatedAt,
    recordedAt,
  };
}

/**
 * Ingests a Home Assistant entity snapshot (from WebSocket or REST) into SQLite
 * and broadcasts the sanitized view to authenticated SSE listeners.
 */
export function ingestLocationFromHaEntities(
  database: SqliteDatabase,
  entityMap: EntityMap,
  entities: HassEntities | Record<string, unknown>,
  options: { hub?: LocationStreamHub; now?: Date } = {},
): boolean {
  if (!entityMap.entities.location_tracker) return false;
  const now = options.now ?? new Date();
  const sample = toSampleRow(entityMap.subject_id, entities as Record<string, unknown>, entityMap, now.toISOString());
  if (!sample) return false;

  const repository = new LocationRepository(database);
  const previous = repository.readLatestSample(entityMap.subject_id);
  const changed =
    !previous ||
    previous.sourceUpdatedAt !== sample.sourceUpdatedAt ||
    previous.haState !== sample.haState ||
    previous.latitude !== sample.latitude ||
    previous.longitude !== sample.longitude ||
    previous.batteryPct !== sample.batteryPct ||
    previous.batteryState !== sample.batteryState ||
    previous.geocodedLabel !== sample.geocodedLabel;

  if (!changed) return false;
  repository.upsertSample(sample);
  const hub = options.hub ?? getLocationStreamHub();
  // Broadcast never sets can_manage_sharing=true; each client learns its own
  // admin capability from GET /api/v1/location/current or /api/v1/camera/access.
  hub.publish(buildSnapshotFromRepository(repository, entityMap.subject_id, true, false, now));
  return true;
}

async function fetchLocationEntitiesFromHa(entityMap: EntityMap): Promise<Record<string, unknown> | null> {
  const environment = getServerEnvironment();
  if (!environment.HA_BASE_URL || !entityMap.entities.location_tracker) return null;
  let token: string;
  try {
    token = readHomeAssistantToken(environment);
  } catch {
    return null;
  }

  const client = new HomeAssistantClient(environment.HA_BASE_URL, token, 5_000);
  const keys = [
    entityMap.entities.location_tracker,
    entityMap.entities.location_battery,
    entityMap.entities.location_battery_state,
    entityMap.entities.location_geocoded,
    entityMap.entities.location_home_zone,
  ].filter((id): id is string => Boolean(id));

  const results = await Promise.allSettled(keys.map(async (id) => [id, await client.getState(id)] as const));
  const map: Record<string, unknown> = {};
  for (const res of results) {
    if (res.status === "fulfilled") {
      map[res.value[0]] = res.value[1];
    }
  }
  return Object.keys(map).length > 0 ? map : null;
}

export async function getCampusLocationSnapshot(options: {
  readonly canManageSharing: boolean;
  readonly allowHaFallback?: boolean;
  readonly now?: Date;
}): Promise<CampusLocationSnapshot> {
  const environment = getServerEnvironment();
  const entityMap = loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH);
  const configured = Boolean(entityMap.entities.location_tracker);
  const now = options.now ?? new Date();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    const repository = new LocationRepository(database);
    if (configured && options.allowHaFallback !== false && !repository.readLatestSample(entityMap.subject_id)) {
      try {
        const fetched = await fetchLocationEntitiesFromHa(entityMap);
        if (fetched) ingestLocationFromHaEntities(database, entityMap, fetched, { now });
      } catch {
        logSafe({
          event: "campus_location_ha_fallback_failed",
          component: "api",
          outcome: "degraded",
          safe_error_code: "upstream_unavailable",
        });
      }
    }
    return buildSnapshotFromRepository(repository, entityMap.subject_id, configured, options.canManageSharing, now);
  } finally {
    database.close();
  }
}

export function setLocationSharingPaused(
  paused: boolean,
  options: { readonly hub?: LocationStreamHub; readonly now?: Date } = {},
): CampusLocationSnapshot {
  const environment = getServerEnvironment();
  const entityMap = loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH);
  const configured = Boolean(entityMap.entities.location_tracker);
  const now = options.now ?? new Date();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    const repository = new LocationRepository(database);
    repository.setSharingPaused(entityMap.subject_id, paused, nowIso());
    const publicSnapshot = buildSnapshotFromRepository(repository, entityMap.subject_id, configured, false, now);
    (options.hub ?? getLocationStreamHub()).publish(publicSnapshot);
    return buildSnapshotFromRepository(repository, entityMap.subject_id, configured, true, now);
  } finally {
    database.close();
  }
}
