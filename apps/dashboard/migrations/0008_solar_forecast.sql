-- Solar radiation forecast cache (Open-Meteo). These tables are intentionally
-- separate from energy_daily/energy_monthly (real measured generation) so a
-- forecast can never contaminate measured statistics: no foreign keys, no
-- shared rows, no shared metric namespace.

CREATE TABLE IF NOT EXISTS solar_forecast_hourly (
  id INTEGER PRIMARY KEY,
  subject_id TEXT NOT NULL,
  hour_local TEXT NOT NULL,
  date TEXT NOT NULL,
  ghi REAL,
  dni REAL,
  gti REAL,
  direct_radiation REAL,
  diffuse_radiation REAL,
  terrestrial_radiation REAL,
  cloud_cover REAL,
  fetched_at TEXT NOT NULL,
  UNIQUE (subject_id, hour_local)
);

CREATE INDEX IF NOT EXISTS solar_forecast_hourly_lookup ON solar_forecast_hourly(subject_id, date);

CREATE TABLE IF NOT EXISTS solar_forecast_daily (
  id INTEGER PRIMARY KEY,
  subject_id TEXT NOT NULL,
  date TEXT NOT NULL,
  ghi_kwh_m2 REAL,
  hours_counted INTEGER NOT NULL,
  cloud_cover_avg REAL,
  radiation_sum_mj REAL,
  sunshine_duration_s REAL,
  daylight_duration_s REAL,
  sunrise TEXT,
  sunset TEXT,
  fetched_at TEXT NOT NULL,
  UNIQUE (subject_id, date)
);

CREATE INDEX IF NOT EXISTS solar_forecast_daily_lookup ON solar_forecast_daily(subject_id, date);

CREATE TABLE IF NOT EXISTS solar_forecast_fetch_log (
  id INTEGER PRIMARY KEY,
  subject_id TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'failed')),
  safe_error_code TEXT
);

CREATE INDEX IF NOT EXISTS solar_forecast_fetch_log_lookup ON solar_forecast_fetch_log(subject_id, fetched_at DESC);
