CREATE TABLE IF NOT EXISTS measurement_samples (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('state_grid', 'xiaomi_home')),
  subject_id TEXT NOT NULL,
  metric TEXT NOT NULL CHECK (metric IN ('grid_energy_month_current', 'solar_energy_total', 'solar_power_now')),
  observed_at TEXT NOT NULL,
  value_integer INTEGER NOT NULL,
  unit TEXT NOT NULL CHECK (unit IN ('wh', 'w', 'cents')),
  source_updated_at TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  quality TEXT NOT NULL CHECK (quality IN ('ok', 'estimated', 'missing', 'reset_detected')),
  UNIQUE (source, subject_id, metric, observed_at, source_updated_at)
);

CREATE INDEX IF NOT EXISTS measurement_samples_recent ON measurement_samples(source, subject_id, metric, observed_at DESC);

CREATE TABLE IF NOT EXISTS source_runtime_status (
  source TEXT PRIMARY KEY CHECK (source IN ('state_grid', 'xiaomi_home')),
  status TEXT NOT NULL CHECK (status IN ('available', 'stale', 'unavailable', 'unknown', 'delayed', 'auth_required', 'failed')),
  observed_at TEXT NOT NULL,
  last_success_at TEXT,
  safe_error_code TEXT
);

CREATE TABLE IF NOT EXISTS stream_events (
  stream_epoch TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  release_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('measurement.updated', 'source.status', 'sync.status')),
  emitted_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (stream_epoch, seq)
);

CREATE INDEX IF NOT EXISTS stream_events_replay ON stream_events(stream_epoch, seq ASC);
CREATE INDEX IF NOT EXISTS stream_events_retention ON stream_events(created_at ASC);
