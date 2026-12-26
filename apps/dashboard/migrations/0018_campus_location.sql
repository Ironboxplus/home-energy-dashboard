-- Campus live location tracking (PLAN-2026-12-17-campus-live-location.md).
-- Stores deduplicated position updates ingested from Home Assistant's mobile_app
-- device_tracker/person entity, plus a single-row sharing pause switch controlled
-- only by the password-authenticated admin session.
--
-- Stored inside the existing DASHBOARD_DB_PATH so backup-before-release.sh and
-- release-backup-script.test.ts cover it automatically with zero new databases.

CREATE TABLE IF NOT EXISTS location_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_id TEXT NOT NULL,
  tracker_entity_id TEXT NOT NULL,
  latitude REAL NOT NULL,
  longitude REAL NOT NULL,
  gps_accuracy_m REAL,
  altitude_m REAL,
  speed_mps REAL,
  course_deg REAL,
  ha_state TEXT NOT NULL,
  battery_pct INTEGER,
  battery_state TEXT,
  geocoded_label TEXT,
  home_distance_m REAL,
  campus_x REAL NOT NULL,
  campus_y REAL NOT NULL,
  campus_z REAL NOT NULL,
  in_campus INTEGER NOT NULL CHECK (in_campus IN (0, 1)),
  place_name TEXT,
  place_distance_m REAL,
  inside_building INTEGER NOT NULL DEFAULT 0 CHECK (inside_building IN (0, 1)),
  source_updated_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  UNIQUE (subject_id, tracker_entity_id, source_updated_at)
);

CREATE INDEX IF NOT EXISTS idx_location_samples_subject_updated
  ON location_samples (subject_id, source_updated_at DESC);

CREATE TABLE IF NOT EXISTS location_settings (
  subject_id TEXT PRIMARY KEY,
  sharing_paused INTEGER NOT NULL DEFAULT 0 CHECK (sharing_paused IN (0, 1)),
  updated_at TEXT NOT NULL
);
