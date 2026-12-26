-- Retires the two leftover solar_energy_daily rows written by the long-broken
-- official Xiaomi Home cumulative sensor (permanently stuck at 0.01 kWh) before it
-- was removed from collection/API/UI in commit 6ed9cc2. Those two rows never left
-- energy_daily, so they were still rendered as fabricated "0 度" days.
--
-- Matches by suffix, not a hardcoded full entity id: the real entity id is a
-- redacted/private value and must never be committed into migration source.
--
-- No physical DELETE: rows are preserved as rollback evidence via retired_at,
-- consistent with how the retired solar_energy_total metric was handled (its rows
-- were left in latest_measurements once the code stopped writing/reading them).
ALTER TABLE energy_daily ADD COLUMN retired_at TEXT;

UPDATE energy_daily
SET retired_at = '2026-09-01T00:00:00.000Z'
WHERE metric = 'solar_energy_daily'
  AND source_entity_id LIKE '%_power_consumption_p_11_1'
  AND retired_at IS NULL;
