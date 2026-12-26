import "server-only";

import type { SqliteDatabase } from "@/server/db/connection";

export type LocationSampleRow = {
  readonly subjectId: string;
  readonly trackerEntityId: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly gpsAccuracyM: number | null;
  readonly altitudeM: number | null;
  readonly speedMps: number | null;
  readonly courseDeg: number | null;
  readonly haState: string;
  readonly batteryPct: number | null;
  readonly batteryState: string | null;
  readonly geocodedLabel: string | null;
  readonly homeDistanceM: number | null;
  readonly campusX: number;
  readonly campusY: number;
  readonly campusZ: number;
  readonly inCampus: boolean;
  readonly placeName: string | null;
  readonly placeDistanceM: number | null;
  readonly insideBuilding: boolean;
  readonly sourceUpdatedAt: string;
  readonly recordedAt: string;
};

type DbRow = {
  subject_id: string;
  tracker_entity_id: string;
  latitude: number;
  longitude: number;
  gps_accuracy_m: number | null;
  altitude_m: number | null;
  speed_mps: number | null;
  course_deg: number | null;
  ha_state: string;
  battery_pct: number | null;
  battery_state: string | null;
  geocoded_label: string | null;
  home_distance_m: number | null;
  campus_x: number;
  campus_y: number;
  campus_z: number;
  in_campus: number;
  place_name: string | null;
  place_distance_m: number | null;
  inside_building: number;
  source_updated_at: string;
  recorded_at: string;
};

function fromDbRow(row: DbRow): LocationSampleRow {
  return {
    subjectId: row.subject_id,
    trackerEntityId: row.tracker_entity_id,
    latitude: row.latitude,
    longitude: row.longitude,
    gpsAccuracyM: row.gps_accuracy_m,
    altitudeM: row.altitude_m,
    speedMps: row.speed_mps,
    courseDeg: row.course_deg,
    haState: row.ha_state,
    batteryPct: row.battery_pct,
    batteryState: row.battery_state,
    geocodedLabel: row.geocoded_label,
    homeDistanceM: row.home_distance_m,
    campusX: row.campus_x,
    campusY: row.campus_y,
    campusZ: row.campus_z,
    inCampus: row.in_campus === 1,
    placeName: row.place_name,
    placeDistanceM: row.place_distance_m,
    insideBuilding: row.inside_building === 1,
    sourceUpdatedAt: row.source_updated_at,
    recordedAt: row.recorded_at,
  };
}

export class LocationRepository {
  constructor(private readonly db: SqliteDatabase) {}

  upsertSample(row: LocationSampleRow): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO location_samples (
          subject_id, tracker_entity_id, latitude, longitude, gps_accuracy_m, altitude_m,
          speed_mps, course_deg, ha_state, battery_pct, battery_state, geocoded_label,
          home_distance_m, campus_x, campus_y, campus_z, in_campus, place_name,
          place_distance_m, inside_building, source_updated_at, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (subject_id, tracker_entity_id, source_updated_at) DO UPDATE SET
          latitude = excluded.latitude,
          longitude = excluded.longitude,
          gps_accuracy_m = excluded.gps_accuracy_m,
          altitude_m = excluded.altitude_m,
          speed_mps = excluded.speed_mps,
          course_deg = excluded.course_deg,
          ha_state = excluded.ha_state,
          battery_pct = excluded.battery_pct,
          battery_state = excluded.battery_state,
          geocoded_label = excluded.geocoded_label,
          home_distance_m = excluded.home_distance_m,
          campus_x = excluded.campus_x,
          campus_y = excluded.campus_y,
          campus_z = excluded.campus_z,
          in_campus = excluded.in_campus,
          place_name = excluded.place_name,
          place_distance_m = excluded.place_distance_m,
          inside_building = excluded.inside_building,
          recorded_at = excluded.recorded_at`,
      )
      .run(
        row.subjectId,
        row.trackerEntityId,
        row.latitude,
        row.longitude,
        row.gpsAccuracyM,
        row.altitudeM,
        row.speedMps,
        row.courseDeg,
        row.haState,
        row.batteryPct,
        row.batteryState,
        row.geocodedLabel,
        row.homeDistanceM,
        row.campusX,
        row.campusY,
        row.campusZ,
        row.inCampus ? 1 : 0,
        row.placeName,
        row.placeDistanceM,
        row.insideBuilding ? 1 : 0,
        row.sourceUpdatedAt,
        row.recordedAt,
      );
    return result.changes > 0;
  }

  readLatestSample(subjectId: string): LocationSampleRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM location_samples
         WHERE subject_id = ?
         ORDER BY source_updated_at DESC, id DESC
         LIMIT 1`,
      )
      .get(subjectId) as DbRow | undefined;
    return row ? fromDbRow(row) : null;
  }

  listSamplesSince(subjectId: string, sinceIso: string, limit: number = 600): LocationSampleRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM location_samples
           WHERE subject_id = ? AND source_updated_at >= ?
           ORDER BY source_updated_at DESC, id DESC
           LIMIT ?
         ) ORDER BY source_updated_at ASC, id ASC`,
      )
      .all(subjectId, sinceIso, limit) as DbRow[];
    return rows.map(fromDbRow);
  }

  pruneBefore(cutoffIso: string): number {
    const result = this.db
      .prepare("DELETE FROM location_samples WHERE source_updated_at < ?")
      .run(cutoffIso);
    return result.changes;
  }

  isSharingPaused(subjectId: string): boolean {
    const row = this.db
      .prepare("SELECT sharing_paused FROM location_settings WHERE subject_id = ?")
      .get(subjectId) as { sharing_paused: number } | undefined;
    return row?.sharing_paused === 1;
  }

  setSharingPaused(subjectId: string, paused: boolean, updatedAt: string): void {
    this.db
      .prepare(
        `INSERT INTO location_settings (subject_id, sharing_paused, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT (subject_id) DO UPDATE SET
           sharing_paused = excluded.sharing_paused,
           updated_at = excluded.updated_at`,
      )
      .run(subjectId, paused ? 1 : 0, updatedAt);
  }
}
