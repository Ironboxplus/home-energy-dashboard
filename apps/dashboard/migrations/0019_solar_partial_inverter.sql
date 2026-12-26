-- Tracks whether the combined solar inverter template sensors fell back to the
-- big inverter alone because the small inverter could not be read (2026-12-17).
-- Stored outside latest_measurements.quality so the healthy big inverter never
-- degrades xiaomi_home freshness to "stale", while the UI renders a clear badge.

CREATE TABLE IF NOT EXISTS solar_inverter_coverage (
  subject_id TEXT PRIMARY KEY,
  small_inverter_missing INTEGER NOT NULL DEFAULT 0 CHECK (small_inverter_missing IN (0, 1)),
  updated_at TEXT NOT NULL
);
