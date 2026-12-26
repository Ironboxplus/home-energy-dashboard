CREATE TABLE weather_runs (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, source TEXT NOT NULL, model TEXT NOT NULL,
  fetched_at TEXT NOT NULL, initialized_at TEXT, payload TEXT NOT NULL CHECK(json_valid(payload)),
  UNIQUE(subject_id, source, model, fetched_at)
);
CREATE INDEX weather_runs_lookup ON weather_runs(subject_id, source, model, fetched_at DESC);
CREATE INDEX weather_runs_by_time ON weather_runs(subject_id, fetched_at DESC);
CREATE TABLE weather_jobs (
  job_key TEXT PRIMARY KEY, due_at TEXT NOT NULL, lease_until TEXT, owner TEXT,
  failures INTEGER NOT NULL DEFAULT 0, last_ok_at TEXT, last_error TEXT,
  requests_month TEXT, requests_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE weather_observations (
  subject_id TEXT NOT NULL, source TEXT NOT NULL, valid_at TEXT NOT NULL,
  retrieved_at TEXT NOT NULL, observed_at TEXT NOT NULL, temperature_c REAL, precipitation_mm REAL,
  PRIMARY KEY(subject_id, source, valid_at)
);
CREATE TABLE weather_cache (
  cache_key TEXT PRIMARY KEY, fetched_at TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload))
);
CREATE TABLE weather_events (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, kind TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)), revision INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX weather_events_current ON weather_events(subject_id, expires_at);
CREATE TABLE weather_preferences (
  device_key TEXT PRIMARY KEY, payload TEXT NOT NULL CHECK(json_valid(payload)), updated_at TEXT NOT NULL
);
CREATE TABLE weather_acknowledgments (
  device_key TEXT NOT NULL, event_id TEXT NOT NULL REFERENCES weather_events(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL, acknowledged_at TEXT NOT NULL, PRIMARY KEY(device_key,event_id)
);
