CREATE TABLE latest_measurements_next (
  source TEXT NOT NULL CHECK (source IN ('state_grid', 'xiaomi_home')),
  subject_id TEXT NOT NULL,
  metric TEXT NOT NULL CHECK (metric IN ('grid_energy_month_current', 'solar_energy_total', 'solar_energy_today', 'solar_energy_month', 'solar_power_now')),
  source_entity_id TEXT NOT NULL,
  value_integer INTEGER NOT NULL,
  unit TEXT NOT NULL CHECK (unit IN ('wh', 'w')),
  source_updated_at TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  quality TEXT NOT NULL CHECK (quality IN ('ok', 'estimated', 'missing', 'reset_detected')),
  PRIMARY KEY (source, subject_id, metric),
  FOREIGN KEY (source, source_entity_id) REFERENCES source_entities(source, entity_id)
);

INSERT INTO latest_measurements_next
SELECT source, subject_id, metric, source_entity_id, value_integer, unit, source_updated_at, collected_at, quality
FROM latest_measurements;

DROP TABLE latest_measurements;
ALTER TABLE latest_measurements_next RENAME TO latest_measurements;
