-- Work package A0: widen collection to the state_grid entities that were
-- already exposed by Home Assistant but never mapped (balance, time-of-use,
-- yearly cumulative usage/charge, inverter plug temperature) plus a real
-- monthly persistence path for the Xiaomi solar Energy Month value.

-- Widen energy_monthly so a xiaomi_home solar_energy_monthly snapshot can be
-- stored alongside the existing state_grid monthly metrics. SQLite CHECK
-- constraints require a table rebuild, matching the 0004 pattern.
CREATE TABLE energy_monthly_next (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('state_grid', 'xiaomi_home')),
  subject_id TEXT NOT NULL,
  metric TEXT NOT NULL CHECK (metric IN ('grid_energy_monthly', 'grid_charge_monthly', 'solar_energy_monthly')),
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

INSERT INTO energy_monthly_next (id, source, subject_id, metric, source_entity_id, month, value_integer, unit, source_updated_at, collected_at, quality)
SELECT id, source, subject_id, metric, source_entity_id, month, value_integer, unit, source_updated_at, collected_at, quality FROM energy_monthly;

DROP TABLE energy_monthly;
ALTER TABLE energy_monthly_next RENAME TO energy_monthly;

CREATE INDEX IF NOT EXISTS energy_monthly_lookup ON energy_monthly(source, subject_id, metric, month DESC);

-- Widen latest_measurements for yearly cumulative usage/charge and inverter
-- plug temperature.
CREATE TABLE latest_measurements_next (
  source TEXT NOT NULL CHECK (source IN ('state_grid', 'xiaomi_home')),
  subject_id TEXT NOT NULL,
  metric TEXT NOT NULL CHECK (metric IN (
    'grid_energy_month_current', 'solar_energy_total', 'solar_energy_today', 'solar_energy_month', 'solar_power_now',
    'grid_energy_year_current', 'grid_charge_year_current', 'inverter_temperature'
  )),
  source_entity_id TEXT NOT NULL,
  value_integer INTEGER NOT NULL,
  unit TEXT NOT NULL CHECK (unit IN ('wh', 'w', 'cents', 'celsius_tenths')),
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

-- Time-of-use (谷/平/峰/尖) daily breakdown. One row per day, upserted in the
-- same transaction as the day's grid_energy_daily row so the two can never
-- drift apart. `consistency_status` records whether valley+flat+peak+tip
-- matched `usage` within the +/-0.05 kWh tolerance at collection time; a
-- mismatching day is still stored (never silently dropped), just flagged.
CREATE TABLE IF NOT EXISTS grid_tou_daily (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL CHECK (source = 'state_grid'),
  subject_id TEXT NOT NULL,
  date TEXT NOT NULL,
  valley_wh INTEGER NOT NULL,
  flat_wh INTEGER NOT NULL,
  peak_wh INTEGER NOT NULL,
  tip_wh INTEGER NOT NULL,
  consistency_status TEXT NOT NULL CHECK (consistency_status IN ('ok', 'mismatch')),
  source_entity_id TEXT NOT NULL,
  source_updated_at TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  quality TEXT NOT NULL CHECK (quality IN ('ok', 'estimated', 'missing', 'reset_detected')),
  UNIQUE (subject_id, date),
  FOREIGN KEY (source, source_entity_id) REFERENCES source_entities(source, entity_id)
);

CREATE INDEX IF NOT EXISTS grid_tou_daily_lookup ON grid_tou_daily(subject_id, date DESC);

-- One row per subject: the account's current prepaid balance plus any owed
-- history/penalty amounts. Nullable owe/penalty columns preserve "the
-- source did not report this" instead of coercing to zero.
CREATE TABLE IF NOT EXISTS grid_account_balance (
  subject_id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source = 'state_grid'),
  balance_cents INTEGER NOT NULL,
  history_owe_cents INTEGER,
  penalty_cents INTEGER,
  balance_date TEXT,
  account_type TEXT,
  source_entity_id TEXT NOT NULL,
  source_updated_at TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  quality TEXT NOT NULL CHECK (quality IN ('ok', 'estimated', 'missing', 'reset_detected')),
  FOREIGN KEY (source, source_entity_id) REFERENCES source_entities(source, entity_id)
);
