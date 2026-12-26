import "server-only";

import type { DailyEnergyRecord, GridBalanceRecord, GridTouDailyRecord, LatestMeasurement, MonthlyEnergyRecord } from "@/domain/energy";
import type { SqliteDatabase } from "@/server/db/connection";

type DailyRow = {
  source: DailyEnergyRecord["source"];
  subject_id: string;
  metric: DailyEnergyRecord["metric"];
  source_entity_id: string;
  date: string;
  value_wh: number;
  charge_cents: number | null;
  charge_quality: DailyEnergyRecord["chargeQuality"];
  source_updated_at: string;
  collected_at: string;
  quality: DailyEnergyRecord["quality"];
};

type MonthlyRow = {
  source: "state_grid";
  subject_id: string;
  metric: MonthlyEnergyRecord["metric"];
  source_entity_id: string;
  month: string;
  value_integer: number;
  unit: MonthlyEnergyRecord["unit"];
  source_updated_at: string;
  collected_at: string;
  quality: MonthlyEnergyRecord["quality"];
};

type LatestRow = {
  source: LatestMeasurement["source"];
  subject_id: string;
  metric: LatestMeasurement["metric"];
  source_entity_id: string;
  value_integer: number;
  unit: LatestMeasurement["unit"];
  source_updated_at: string;
  collected_at: string;
  quality: LatestMeasurement["quality"];
};

type GridTouDailyRow = {
  source: "state_grid";
  subject_id: string;
  date: string;
  valley_wh: number;
  flat_wh: number;
  peak_wh: number;
  tip_wh: number;
  consistency_status: GridTouDailyRecord["consistencyStatus"];
  source_entity_id: string;
  source_updated_at: string;
  collected_at: string;
  quality: GridTouDailyRecord["quality"];
};

type GridAccountBalanceRow = {
  subject_id: string;
  source: "state_grid";
  balance_cents: number;
  history_owe_cents: number | null;
  penalty_cents: number | null;
  balance_date: string | null;
  account_type: string | null;
  source_entity_id: string;
  source_updated_at: string;
  collected_at: string;
  quality: GridBalanceRecord["quality"];
};

export class EnergyRepository {
  readonly #upsertSourceEntity;
  readonly #upsertDailyStatement;
  readonly #upsertMonthlyStatement;
  readonly #upsertLatestStatement;
  readonly #upsertTouStatement;
  readonly #upsertBalanceStatement;

  constructor(private readonly database: SqliteDatabase) {
    this.#upsertSourceEntity = database.prepare(`
      INSERT INTO source_entities (source, entity_id, first_seen_at, last_seen_at)
      VALUES (@source, @entity_id, @seen_at, @seen_at)
      ON CONFLICT(source, entity_id) DO UPDATE SET last_seen_at = excluded.last_seen_at
    `);
    this.#upsertDailyStatement = database.prepare(`
      INSERT INTO energy_daily (
        source, subject_id, metric, source_entity_id, date, value_wh, charge_cents, charge_quality, source_updated_at, collected_at, quality
      ) VALUES (
        @source, @subject_id, @metric, @source_entity_id, @date, @value_wh, @charge_cents, @charge_quality, @source_updated_at, @collected_at, @quality
      ) ON CONFLICT(source, subject_id, date, metric) DO UPDATE SET
        source_entity_id = excluded.source_entity_id,
        value_wh = excluded.value_wh,
        charge_cents = excluded.charge_cents,
        charge_quality = excluded.charge_quality,
        source_updated_at = excluded.source_updated_at,
        collected_at = excluded.collected_at,
        quality = excluded.quality,
        retired_at = NULL
    `);
    this.#upsertMonthlyStatement = database.prepare(`
      INSERT INTO energy_monthly (
        source, subject_id, metric, source_entity_id, month, value_integer, unit, source_updated_at, collected_at, quality
      ) VALUES (
        @source, @subject_id, @metric, @source_entity_id, @month, @value_integer, @unit, @source_updated_at, @collected_at, @quality
      ) ON CONFLICT(source, subject_id, month, metric) DO UPDATE SET
        source_entity_id = excluded.source_entity_id,
        value_integer = excluded.value_integer,
        unit = excluded.unit,
        source_updated_at = excluded.source_updated_at,
        collected_at = excluded.collected_at,
        quality = excluded.quality
    `);
    this.#upsertLatestStatement = database.prepare(`
      INSERT INTO latest_measurements (
        source, subject_id, metric, source_entity_id, value_integer, unit, source_updated_at, collected_at, quality
      ) VALUES (
        @source, @subject_id, @metric, @source_entity_id, @value_integer, @unit, @source_updated_at, @collected_at, @quality
      ) ON CONFLICT(source, subject_id, metric) DO UPDATE SET
        source_entity_id = excluded.source_entity_id,
        value_integer = excluded.value_integer,
        unit = excluded.unit,
        source_updated_at = excluded.source_updated_at,
        collected_at = excluded.collected_at,
        quality = excluded.quality
    `);
    this.#upsertTouStatement = database.prepare(`
      INSERT INTO grid_tou_daily (
        source, subject_id, date, valley_wh, flat_wh, peak_wh, tip_wh, consistency_status, source_entity_id, source_updated_at, collected_at, quality
      ) VALUES (
        @source, @subject_id, @date, @valley_wh, @flat_wh, @peak_wh, @tip_wh, @consistency_status, @source_entity_id, @source_updated_at, @collected_at, @quality
      ) ON CONFLICT(subject_id, date) DO UPDATE SET
        valley_wh = excluded.valley_wh,
        flat_wh = excluded.flat_wh,
        peak_wh = excluded.peak_wh,
        tip_wh = excluded.tip_wh,
        consistency_status = excluded.consistency_status,
        source_entity_id = excluded.source_entity_id,
        source_updated_at = excluded.source_updated_at,
        collected_at = excluded.collected_at,
        quality = excluded.quality
    `);
    this.#upsertBalanceStatement = database.prepare(`
      INSERT INTO grid_account_balance (
        subject_id, source, balance_cents, history_owe_cents, penalty_cents, balance_date, account_type, source_entity_id, source_updated_at, collected_at, quality
      ) VALUES (
        @subject_id, @source, @balance_cents, @history_owe_cents, @penalty_cents, @balance_date, @account_type, @source_entity_id, @source_updated_at, @collected_at, @quality
      ) ON CONFLICT(subject_id) DO UPDATE SET
        balance_cents = excluded.balance_cents,
        history_owe_cents = excluded.history_owe_cents,
        penalty_cents = excluded.penalty_cents,
        balance_date = excluded.balance_date,
        account_type = excluded.account_type,
        source_entity_id = excluded.source_entity_id,
        source_updated_at = excluded.source_updated_at,
        collected_at = excluded.collected_at,
        quality = excluded.quality
    `);
  }

  // One row-writing definition per table, reused by both the single-table
  // entry points and the combined daily+TOU one below. Kept as plain private
  // methods rather than nested transactions so every caller composes them
  // inside exactly one transaction of its own.
  #writeDaily(record: DailyEnergyRecord): void {
    this.#upsertSourceEntity.run({ source: record.source, entity_id: record.sourceEntityId, seen_at: record.collectedAt });
    this.#upsertDailyStatement.run({
      source: record.source,
      subject_id: record.subjectId,
      metric: record.metric,
      source_entity_id: record.sourceEntityId,
      date: record.date,
      value_wh: record.valueWh,
      charge_cents: record.chargeCents,
      charge_quality: record.chargeQuality,
      source_updated_at: record.sourceUpdatedAt,
      collected_at: record.collectedAt,
      quality: record.quality,
    });
  }

  #writeGridTouDaily(record: GridTouDailyRecord): void {
    this.#upsertSourceEntity.run({ source: record.source, entity_id: record.sourceEntityId, seen_at: record.collectedAt });
    this.#upsertTouStatement.run({
      source: record.source,
      subject_id: record.subjectId,
      date: record.date,
      valley_wh: record.valleyWh,
      flat_wh: record.flatWh,
      peak_wh: record.peakWh,
      tip_wh: record.tipWh,
      consistency_status: record.consistencyStatus,
      source_entity_id: record.sourceEntityId,
      source_updated_at: record.sourceUpdatedAt,
      collected_at: record.collectedAt,
      quality: record.quality,
    });
  }

  upsertDaily(records: DailyEnergyRecord[]): void {
    const upsert = this.database.transaction((items: DailyEnergyRecord[]) => {
      for (const record of items) this.#writeDaily(record);
    });
    upsert(records);
  }

  // A latest reading that Home Assistant now reports as unavailable/invalid must
  // stop being served: a retained row would present an old cumulative as the
  // current one. Absence is the only honest "no current value".
  deleteLatest(source: LatestMeasurement["source"], subjectId: string, metric: LatestMeasurement["metric"]): void {
    this.database.prepare(
      "DELETE FROM latest_measurements WHERE source = ? AND subject_id = ? AND metric = ?",
    ).run(source, subjectId, metric);
  }

  upsertGridTouDaily(records: GridTouDailyRecord[]): void {
    const upsert = this.database.transaction((items: GridTouDailyRecord[]) => {
      for (const record of items) this.#writeGridTouDaily(record);
    });
    upsert(records);
  }

  // Writes a day's grid usage and its time-of-use breakdown in one SQLite
  // transaction so the two data sets can never observably drift apart.
  upsertDailyWithTou(daily: DailyEnergyRecord[], tou: GridTouDailyRecord[]): void {
    const upsert = this.database.transaction((dailyItems: DailyEnergyRecord[], touItems: GridTouDailyRecord[]) => {
      for (const record of dailyItems) this.#writeDaily(record);
      for (const record of touItems) this.#writeGridTouDaily(record);
    });
    upsert(daily, tou);
  }

  listGridTouDaily(subjectId: string, limit: number): GridTouDailyRecord[] {
    const safeLimit = Math.max(1, Math.min(366, Math.floor(limit)));
    const rows = this.database.prepare(`
      SELECT source, subject_id, date, valley_wh, flat_wh, peak_wh, tip_wh, consistency_status, source_entity_id, source_updated_at, collected_at, quality
      FROM (
        SELECT source, subject_id, date, valley_wh, flat_wh, peak_wh, tip_wh, consistency_status, source_entity_id, source_updated_at, collected_at, quality
        FROM grid_tou_daily WHERE subject_id = ? ORDER BY date DESC LIMIT ?
      ) ORDER BY date ASC
    `).all(subjectId, safeLimit) as GridTouDailyRow[];
    return rows.map((row) => ({
      source: row.source,
      subjectId: row.subject_id,
      date: row.date,
      valleyWh: row.valley_wh,
      flatWh: row.flat_wh,
      peakWh: row.peak_wh,
      tipWh: row.tip_wh,
      consistencyStatus: row.consistency_status,
      sourceEntityId: row.source_entity_id,
      sourceUpdatedAt: row.source_updated_at,
      collectedAt: row.collected_at,
      quality: row.quality,
    }));
  }

  upsertGridBalance(record: GridBalanceRecord): void {
    this.#upsertSourceEntity.run({ source: record.source, entity_id: record.sourceEntityId, seen_at: record.collectedAt });
    this.#upsertBalanceStatement.run({
      subject_id: record.subjectId,
      source: record.source,
      balance_cents: record.balanceCents,
      history_owe_cents: record.historyOweCents,
      penalty_cents: record.penaltyCents,
      balance_date: record.balanceDate,
      account_type: record.accountType,
      source_entity_id: record.sourceEntityId,
      source_updated_at: record.sourceUpdatedAt,
      collected_at: record.collectedAt,
      quality: record.quality,
    });
  }

  getGridBalance(subjectId: string): GridBalanceRecord | null {
    const row = this.database.prepare(`
      SELECT subject_id, source, balance_cents, history_owe_cents, penalty_cents, balance_date, account_type, source_entity_id, source_updated_at, collected_at, quality
      FROM grid_account_balance WHERE subject_id = ?
    `).get(subjectId) as GridAccountBalanceRow | undefined;
    return row ? {
      source: row.source,
      subjectId: row.subject_id,
      balanceCents: row.balance_cents,
      historyOweCents: row.history_owe_cents,
      penaltyCents: row.penalty_cents,
      balanceDate: row.balance_date,
      accountType: row.account_type,
      sourceEntityId: row.source_entity_id,
      sourceUpdatedAt: row.source_updated_at,
      collectedAt: row.collected_at,
      quality: row.quality,
    } : null;
  }

  upsertMonthly(records: MonthlyEnergyRecord[]): void {
    const upsert = this.database.transaction((items: MonthlyEnergyRecord[]) => {
      for (const record of items) {
        this.#upsertSourceEntity.run({ source: record.source, entity_id: record.sourceEntityId, seen_at: record.collectedAt });
        this.#upsertMonthlyStatement.run({
          source: record.source,
          subject_id: record.subjectId,
          metric: record.metric,
          source_entity_id: record.sourceEntityId,
          month: record.month,
          value_integer: record.valueInteger,
          unit: record.unit,
          source_updated_at: record.sourceUpdatedAt,
          collected_at: record.collectedAt,
          quality: record.quality,
        });
      }
    });
    upsert(records);
  }

  upsertLatest(records: LatestMeasurement[]): void {
    const upsert = this.database.transaction((items: LatestMeasurement[]) => {
      for (const record of items) {
        this.#upsertSourceEntity.run({ source: record.source, entity_id: record.sourceEntityId, seen_at: record.collectedAt });
        this.#upsertLatestStatement.run({
          source: record.source,
          subject_id: record.subjectId,
          metric: record.metric,
          source_entity_id: record.sourceEntityId,
          value_integer: record.valueInteger,
          unit: record.unit,
          source_updated_at: record.sourceUpdatedAt,
          collected_at: record.collectedAt,
          quality: record.quality,
        });
      }
    });
    upsert(records);
  }

  listDaily(
    source: DailyEnergyRecord["source"],
    subjectId: string,
    metric: DailyEnergyRecord["metric"],
    limit: number,
  ): DailyEnergyRecord[] {
    const safeLimit = Math.max(1, Math.min(366, Math.floor(limit)));
    const rows = this.database.prepare(`
      SELECT source, subject_id, metric, source_entity_id, date, value_wh, charge_cents, charge_quality, source_updated_at, collected_at, quality
      FROM (
        SELECT source, subject_id, metric, source_entity_id, date, value_wh, charge_cents, charge_quality, source_updated_at, collected_at, quality
        FROM energy_daily WHERE source = ? AND subject_id = ? AND metric = ? ORDER BY date DESC LIMIT ?
      ) ORDER BY date ASC
    `).all(source, subjectId, metric, safeLimit) as DailyRow[];
    return rows.map((row) => ({
      source: row.source,
      subjectId: row.subject_id,
      metric: row.metric,
      sourceEntityId: row.source_entity_id,
      date: row.date,
      valueWh: row.value_wh,
      chargeCents: row.charge_cents,
      chargeQuality: row.charge_quality,
      sourceUpdatedAt: row.source_updated_at,
      collectedAt: row.collected_at,
      quality: row.quality,
    }));
  }

  /**
   * Returns energy_monthly rows for a subject across EVERY source, newest
   * `limit` rows first. The name says "all sources" because that is the whole
   * hazard: this table stopped being state_grid-only when solar_energy_monthly
   * (xiaomi_home) started being snapshotted into it each refresh, and a caller
   * that forgot to scope by source let an always-fresh Xiaomi row report
   * hours-stale grid collection as "ok". Every consumer must filter by
   * `row.source` (and usually `row.metric`) itself.
   *
   * `limit` is a row budget shared across sources, not a per-source or
   * per-month one: grid contributes two rows per month and solar one, so grid
   * history depth shrinks as solar months accumulate. Measured against a real
   * SQLite database with 40 months seeded and limit 60: 30 grid months with no
   * solar rows, 27 at 6 solar months, 24 at 12, 20 at 20.
   */
  listMonthlyAllSources(subjectId: string, limit: number): MonthlyEnergyRecord[] {
    const safeLimit = Math.max(1, Math.min(60, Math.floor(limit)));
    const rows = this.database.prepare(`
      SELECT source, subject_id, metric, source_entity_id, month, value_integer, unit, source_updated_at, collected_at, quality
      FROM (
        SELECT source, subject_id, metric, source_entity_id, month, value_integer, unit, source_updated_at, collected_at, quality
        FROM energy_monthly WHERE subject_id = ? ORDER BY month DESC LIMIT ?
      ) ORDER BY month ASC
    `).all(subjectId, safeLimit) as MonthlyRow[];
    return rows.map((row) => ({
      source: row.source,
      subjectId: row.subject_id,
      metric: row.metric,
      sourceEntityId: row.source_entity_id,
      month: row.month,
      valueInteger: row.value_integer,
      unit: row.unit,
      sourceUpdatedAt: row.source_updated_at,
      collectedAt: row.collected_at,
      quality: row.quality,
    }));
  }

  getLatest(source: LatestMeasurement["source"], subjectId: string, metric: LatestMeasurement["metric"]): LatestMeasurement | null {
    const row = this.database.prepare(`
      SELECT source, subject_id, metric, source_entity_id, value_integer, unit, source_updated_at, collected_at, quality
      FROM latest_measurements WHERE source = ? AND subject_id = ? AND metric = ?
    `).get(source, subjectId, metric) as LatestRow | undefined;
    return row ? {
      source: row.source,
      subjectId: row.subject_id,
      metric: row.metric,
      sourceEntityId: row.source_entity_id,
      valueInteger: row.value_integer,
      unit: row.unit,
      sourceUpdatedAt: row.source_updated_at,
      collectedAt: row.collected_at,
      quality: row.quality,
    } : null;
  }

  upsertSolarInverterCoverage(subjectId: string, smallInverterMissing: boolean, updatedAt: string): void {
    this.database.prepare(`
      INSERT INTO solar_inverter_coverage (subject_id, small_inverter_missing, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT (subject_id) DO UPDATE SET
        small_inverter_missing = excluded.small_inverter_missing,
        updated_at = excluded.updated_at
    `).run(subjectId, smallInverterMissing ? 1 : 0, updatedAt);
  }

  getSolarSmallInverterMissing(subjectId: string): boolean {
    const row = this.database.prepare(`
      SELECT small_inverter_missing FROM solar_inverter_coverage WHERE subject_id = ?
    `).get(subjectId) as { small_inverter_missing: number } | undefined;
    return row?.small_inverter_missing === 1;
  }

  hasDashboardData(subjectId: string): boolean {
    const row = this.database.prepare(`
      SELECT EXISTS(
        SELECT 1 FROM energy_daily WHERE subject_id = ?
        UNION ALL
        SELECT 1 FROM latest_measurements WHERE subject_id = ?
      ) AS available
    `).get(subjectId, subjectId) as { available: number };
    return row.available === 1;
  }
}
