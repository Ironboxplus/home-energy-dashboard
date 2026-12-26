-- PLAN_UI_FIX_3 §9: real weather fields (WMO weather_code, temperature,
-- precipitation, wind, visibility, humidity, UV) alongside the existing
-- irradiance-only forecast cache. Purely additive -- every new column is
-- nullable with no default, so every pre-existing row keeps reading "no
-- weather data yet" (NULL) rather than a fabricated value, and no existing
-- table, column or row is touched. SQLite's ALTER TABLE ADD COLUMN does not
-- support CHECK/FOREIGN KEY clauses, so, like 0004/0006's additive columns,
-- these are plain nullable columns with no rebuild required.

ALTER TABLE solar_forecast_hourly ADD COLUMN weather_code INTEGER;
ALTER TABLE solar_forecast_hourly ADD COLUMN temperature_c REAL;
ALTER TABLE solar_forecast_hourly ADD COLUMN precipitation_mm REAL;
ALTER TABLE solar_forecast_hourly ADD COLUMN precipitation_probability_pct INTEGER;
ALTER TABLE solar_forecast_hourly ADD COLUMN wind_speed_kmh REAL;
ALTER TABLE solar_forecast_hourly ADD COLUMN wind_gusts_kmh REAL;
ALTER TABLE solar_forecast_hourly ADD COLUMN visibility_m REAL;
ALTER TABLE solar_forecast_hourly ADD COLUMN relative_humidity_pct INTEGER;

ALTER TABLE solar_forecast_daily ADD COLUMN weather_code INTEGER;
ALTER TABLE solar_forecast_daily ADD COLUMN temperature_max_c REAL;
ALTER TABLE solar_forecast_daily ADD COLUMN temperature_min_c REAL;
ALTER TABLE solar_forecast_daily ADD COLUMN precipitation_sum_mm REAL;
ALTER TABLE solar_forecast_daily ADD COLUMN precipitation_probability_max_pct INTEGER;
ALTER TABLE solar_forecast_daily ADD COLUMN wind_speed_max_kmh REAL;
ALTER TABLE solar_forecast_daily ADD COLUMN wind_gusts_max_kmh REAL;
ALTER TABLE solar_forecast_daily ADD COLUMN wind_direction_dominant_deg REAL;
ALTER TABLE solar_forecast_daily ADD COLUMN uv_index_max REAL;
