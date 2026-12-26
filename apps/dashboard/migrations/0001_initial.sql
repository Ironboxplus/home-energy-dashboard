CREATE TABLE IF NOT EXISTS source_entities (
  source TEXT NOT NULL CHECK (source IN ('state_grid', 'xiaomi_home')),
  entity_id TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (source, entity_id)
);

CREATE TABLE IF NOT EXISTS energy_daily (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('state_grid', 'xiaomi_home')),
  subject_id TEXT NOT NULL,
  metric TEXT NOT NULL CHECK (metric IN ('grid_energy_daily', 'solar_energy_daily')),
  source_entity_id TEXT NOT NULL,
  date TEXT NOT NULL,
  value_wh INTEGER NOT NULL,
  source_updated_at TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  quality TEXT NOT NULL CHECK (quality IN ('ok', 'estimated', 'missing', 'reset_detected')),
  UNIQUE (source, subject_id, date, metric),
  FOREIGN KEY (source, source_entity_id) REFERENCES source_entities(source, entity_id)
);

CREATE INDEX IF NOT EXISTS energy_daily_lookup ON energy_daily(source, subject_id, metric, date DESC);

CREATE TABLE IF NOT EXISTS energy_monthly (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL CHECK (source = 'state_grid'),
  subject_id TEXT NOT NULL,
  metric TEXT NOT NULL CHECK (metric IN ('grid_energy_monthly', 'grid_charge_monthly')),
  source_entity_id TEXT NOT NULL,
  month TEXT NOT NULL,
  value_integer INTEGER NOT NULL,
  unit TEXT NOT NULL CHECK (unit IN ('wh', 'cents')),
  source_updated_at TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  quality TEXT NOT NULL CHECK (quality IN ('ok', 'estimated', 'missing', 'reset_detected')),
  UNIQUE (source, subject_id, month, metric),
  FOREIGN KEY (source, source_entity_id) REFERENCES source_entities(source, entity_id)
);

CREATE INDEX IF NOT EXISTS energy_monthly_lookup ON energy_monthly(source, subject_id, metric, month DESC);

CREATE TABLE IF NOT EXISTS latest_measurements (
  source TEXT NOT NULL CHECK (source IN ('state_grid', 'xiaomi_home')),
  subject_id TEXT NOT NULL,
  metric TEXT NOT NULL CHECK (metric IN ('grid_energy_month_current', 'solar_energy_total', 'solar_power_now')),
  source_entity_id TEXT NOT NULL,
  value_integer INTEGER NOT NULL,
  unit TEXT NOT NULL CHECK (unit IN ('wh', 'w')),
  source_updated_at TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  quality TEXT NOT NULL CHECK (quality IN ('ok', 'estimated', 'missing', 'reset_detected')),
  PRIMARY KEY (source, subject_id, metric),
  FOREIGN KEY (source, source_entity_id) REFERENCES source_entities(source, entity_id)
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'draining')),
  records_written INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT
);

CREATE TABLE IF NOT EXISTS pairing_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_by TEXT NOT NULL DEFAULT 'bootstrap'
);

CREATE TABLE IF NOT EXISTS device_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  device_label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at TEXT,
  rotation_of TEXT,
  FOREIGN KEY (rotation_of) REFERENCES device_sessions(id)
);

CREATE INDEX IF NOT EXISTS device_sessions_active ON device_sessions(token_hash, expires_at) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS rate_limits (
  scope TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  window_started_at TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  PRIMARY KEY (scope, subject_hash)
);
