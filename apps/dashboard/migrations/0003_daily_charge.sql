ALTER TABLE energy_daily ADD COLUMN charge_cents INTEGER;
ALTER TABLE energy_daily ADD COLUMN charge_quality TEXT NOT NULL DEFAULT 'missing'
  CHECK (charge_quality IN ('ok', 'estimated', 'missing'));
