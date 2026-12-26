import "server-only";

import type { HassEntities } from "home-assistant-js-websocket";
import { nowIso, shanghaiDateForInstant } from "@/domain/time";
import { storageUnit } from "@/domain/energy";
import { healthMetricsAmong, type SourceMetric } from "@/domain/source-health";
import type { EntityMap } from "@/server/config/entity-map";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { MeasurementSampleRepository } from "@/server/db/repositories/measurement-sample-repository";
import { SourceRuntimeStatusRepository } from "@/server/db/repositories/source-runtime-status-repository";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { LocationRepository } from "@/server/db/repositories/location-repository";
import { EventBroker } from "@/server/events/event-broker";
import { ingestLocationFromHaEntities } from "@/server/services/campus-location";
import {
  attachEstimatedGridDailyCharges,
  parseGridCurrentMonthState,
  parseGridDailyState,
  parseGridMonthlyState,
} from "@/server/home-assistant/state-grid-adapter";
import {
  parseXiaomiEnergyState,
  parseXiaomiPowerState,
} from "@/server/home-assistant/xiaomi-energy-adapter";
import { logSafe } from "@/server/observability/logger";

// How to parse each live inverter reading. Keys are source-health metrics, so
// adding one here without classifying it in domain/source-health.ts does not
// compile; whether it counts towards the source's health is decided there.
const LIVE_XIAOMI_PARSERS = {
  solar_energy_today: parseXiaomiEnergyState,
  solar_energy_month: parseXiaomiEnergyState,
  solar_power_now: parseXiaomiPowerState,
  solar_power_watchdog: parseXiaomiPowerState,
} satisfies Partial<Record<SourceMetric, (raw: unknown) => unknown>>;
type LiveXiaomiMetric = keyof typeof LIVE_XIAOMI_PARSERS;

export class RealtimeIngestionService {
  #queue: Promise<void> = Promise.resolve();
  readonly #seen = new Map<string, string>();
  #lastSamplePruneAt = 0;
  #lastSmallInverterMissing: boolean | null = null;

  constructor(
    private readonly entityMap: EntityMap,
    private readonly databasePath: string,
    private readonly migrationsPath: string,
    private readonly broker: EventBroker,
  ) {}

  accept(entities: HassEntities): void {
    this.#queue = this.#queue
      .then(() => this.ingest(entities))
      .catch(() => {
        logSafe({
          event: "ha.ingestion",
          component: "ha_websocket",
          outcome: "degraded",
          safe_error_code: "invalid_measurement",
        });
      });
  }

  drain(): Promise<void> {
    return this.#queue;
  }

  private async ingest(entities: HassEntities): Promise<void> {
    const database = createDatabase(this.databasePath);
    try {
      migrateDatabase(database, this.migrationsPath);
      const energy = new EnergyRepository(database);
      const samples = new MeasurementSampleRepository(database);
      const statuses = new SourceRuntimeStatusRepository(database);
      const collectedAt = nowIso();
      const stateFor = (key: keyof EntityMap["entities"]) => {
        const entityId = this.entityMap.entities[key];
        if (!entityId) return null;
        const state = entities[entityId];
        if (!state || this.#seen.get(entityId) === state.last_updated)
          return null;
        this.#seen.set(entityId, state.last_updated);
        return state;
      };
      const reports = new Map<
        "state_grid" | "xiaomi_home",
        { available: boolean; delayed: boolean; invalid: boolean }
      >();
      const report = (
        source: "state_grid" | "xiaomi_home",
        status: "available" | "delayed" | "unknown",
      ) => {
        const current = reports.get(source) ?? {
          available: false,
          delayed: false,
          invalid: false,
        };
        if (status === "available") current.available = true;
        if (status === "delayed") current.delayed = true;
        if (status === "unknown") current.invalid = true;
        reports.set(source, current);
      };
      const dailyState = stateFor("grid_daily");
      const monthlyState = stateFor("grid_month_usage");
      let monthlyRows: ReturnType<typeof parseGridMonthlyState> = [];
      if (monthlyState) {
        try {
          monthlyRows = parseGridMonthlyState(monthlyState);
          energy.upsertMonthly(
            monthlyRows.flatMap((row) => [
              {
                source: "state_grid" as const,
                subjectId: this.entityMap.subject_id,
                metric: "grid_energy_monthly" as const,
                sourceEntityId: row.sourceEntityId,
                month: row.month,
                valueInteger: row.usageWh,
                unit: storageUnit.wh,
                sourceUpdatedAt: row.sourceUpdatedAt,
                collectedAt,
                quality: "ok" as const,
              },
              {
                source: "state_grid" as const,
                subjectId: this.entityMap.subject_id,
                metric: "grid_charge_monthly" as const,
                sourceEntityId: row.sourceEntityId,
                month: row.month,
                valueInteger: row.chargeCents,
                unit: storageUnit.cents,
                sourceUpdatedAt: row.sourceUpdatedAt,
                collectedAt,
                quality: "ok" as const,
              },
            ]),
          );
          report(
            "state_grid",
            monthlyRows.length > 0 ? "available" : "delayed",
          );
        } catch {
          report("state_grid", "unknown");
        }
      }
      if (dailyState && monthlyRows.length === 0) {
        const monthlyEntityId = this.entityMap.entities.grid_month_usage;
        const cachedMonthlyState = entities[monthlyEntityId];
        if (cachedMonthlyState) {
          try {
            monthlyRows = parseGridMonthlyState(cachedMonthlyState);
          } catch {
            /* The daily record remains valid even when tariff evidence is unavailable. */
          }
        }
      }
      if (dailyState) {
        try {
          const rows = attachEstimatedGridDailyCharges(
            parseGridDailyState(dailyState),
            monthlyRows,
          );
          energy.upsertDaily(
            rows.map((row) => ({
              source: "state_grid" as const,
              subjectId: this.entityMap.subject_id,
              metric: "grid_energy_daily" as const,
              sourceEntityId: row.sourceEntityId,
              date: row.date,
              valueWh: row.valueWh,
              chargeCents: row.chargeCents,
              chargeQuality: row.chargeQuality,
              sourceUpdatedAt: row.sourceUpdatedAt,
              collectedAt,
              quality: "ok" as const,
            })),
          );
          report("state_grid", rows.length > 0 ? "available" : "delayed");
        } catch {
          report("state_grid", "unknown");
        }
      }
      const gridCurrentState = stateFor("grid_current_month");
      if (gridCurrentState) {
        try {
          const row = parseGridCurrentMonthState(gridCurrentState);
          energy.upsertLatest([
            {
              source: "state_grid",
              subjectId: this.entityMap.subject_id,
              metric: "grid_energy_month_current",
              sourceEntityId: row.sourceEntityId,
              valueInteger: row.valueWh,
              unit: storageUnit.wh,
              sourceUpdatedAt: row.sourceUpdatedAt,
              collectedAt,
              quality: "ok",
            },
          ]);
          samples.append([
            {
              source: "state_grid",
              subjectId: this.entityMap.subject_id,
              metric: "grid_energy_month_current",
              observedAt: collectedAt,
              valueInteger: row.valueWh,
              unit: "wh",
              sourceUpdatedAt: row.sourceUpdatedAt,
              collectedAt,
              quality: "ok",
            },
          ]);
          this.broker.publish("measurement.updated", {
            source: "state_grid",
            metric: "grid_energy_month_current",
            value_integer: row.valueWh,
            unit: "wh",
            source_updated_at: row.sourceUpdatedAt,
            observed_at: collectedAt,
          });
          report("state_grid", "available");
        } catch {
          report("state_grid", "unknown");
        }
      }
      const solarTodayState = stateFor("solar_energy_today");
      if (solarTodayState) {
        try {
          const row = parseXiaomiEnergyState(solarTodayState);
          const today = shanghaiDateForInstant(new Date(collectedAt));
          energy.upsertDaily([
            {
              source: "xiaomi_home",
              subjectId: this.entityMap.subject_id,
              metric: "solar_energy_daily",
              sourceEntityId: row.sourceEntityId,
              date: today,
              valueWh: row.valueWh,
              chargeCents: null,
              chargeQuality: "missing",
              sourceUpdatedAt: row.sourceUpdatedAt,
              collectedAt,
              quality: "ok",
            },
          ]);
          energy.upsertLatest([
            {
              source: "xiaomi_home",
              subjectId: this.entityMap.subject_id,
              metric: "solar_energy_today",
              sourceEntityId: row.sourceEntityId,
              valueInteger: row.valueWh,
              unit: storageUnit.wh,
              sourceUpdatedAt: row.sourceUpdatedAt,
              collectedAt,
              quality: "ok",
            },
          ]);
          this.broker.publish("measurement.updated", {
            source: "xiaomi_home",
            metric: "solar_energy_today",
            value_integer: row.valueWh,
            unit: "wh",
            source_updated_at: row.sourceUpdatedAt,
            observed_at: collectedAt,
          });
          report("xiaomi_home", "available");
        } catch {
          report("xiaomi_home", "unknown");
        }
      }
      const solarMonthState = stateFor("solar_energy_month");
      if (solarMonthState) {
        // The month total is one metric, not a source-health condition (it is
        // derived from cloud history that can have holes). Unavailable or
        // invalid means "no current value": drop the retained row so an old
        // cumulative is never shown as this month's, and leave the source
        // status to power and today.
        let row: ReturnType<typeof parseXiaomiEnergyState> | null = null;
        try {
          row = parseXiaomiEnergyState(solarMonthState);
        } catch {
          energy.deleteLatest(
            "xiaomi_home",
            this.entityMap.subject_id,
            "solar_energy_month",
          );
        }
        if (row) {
          energy.upsertLatest([
            {
              source: "xiaomi_home",
              subjectId: this.entityMap.subject_id,
              metric: "solar_energy_month",
              sourceEntityId: row.sourceEntityId,
              valueInteger: row.valueWh,
              unit: storageUnit.wh,
              sourceUpdatedAt: row.sourceUpdatedAt,
              collectedAt,
              quality: "ok",
            },
          ]);
          this.broker.publish("measurement.updated", {
            source: "xiaomi_home",
            metric: "solar_energy_month",
            value_integer: row.valueWh,
            unit: "wh",
            source_updated_at: row.sourceUpdatedAt,
            observed_at: collectedAt,
          });
        }
      }
      const powerState = stateFor("solar_power_now");
      if (powerState) {
        try {
          const row = parseXiaomiPowerState(powerState);
          energy.upsertLatest([
            {
              source: "xiaomi_home",
              subjectId: this.entityMap.subject_id,
              metric: "solar_power_now",
              sourceEntityId: row.sourceEntityId,
              valueInteger: row.valueW,
              unit: storageUnit.watts,
              sourceUpdatedAt: row.sourceUpdatedAt,
              collectedAt,
              quality: "ok",
            },
          ]);
          samples.append([
            {
              source: "xiaomi_home",
              subjectId: this.entityMap.subject_id,
              metric: "solar_power_now",
              observedAt: collectedAt,
              valueInteger: row.valueW,
              unit: "w",
              sourceUpdatedAt: row.sourceUpdatedAt,
              collectedAt,
              quality: "ok",
            },
          ]);
          this.broker.publish("measurement.updated", {
            source: "xiaomi_home",
            metric: "solar_power_now",
            value_integer: row.valueW,
            unit: "w",
            source_updated_at: row.sourceUpdatedAt,
            observed_at: collectedAt,
          });
          report("xiaomi_home", "available");
        } catch {
          report("xiaomi_home", "unknown");
        }
      }
      const watchdogState = stateFor("solar_power_watchdog");
      if (watchdogState) {
        try {
          parseXiaomiPowerState(watchdogState);
          report("xiaomi_home", "available");
        } catch {
          report("xiaomi_home", "unknown");
        }
      }
      for (const [source, summary] of reports) {
        if (source === "xiaomi_home") {
          // Which of the live readings decide the source's health is defined
          // once in domain/source-health.ts; this only says how to parse each.
          for (const key of healthMetricsAmong(
            Object.keys(LIVE_XIAOMI_PARSERS) as LiveXiaomiMetric[],
          )) {
            const id = this.entityMap.entities[key];
            if (!id && key === "solar_power_watchdog") continue;
            try {
              LIVE_XIAOMI_PARSERS[key](id ? entities[id] : null);
            } catch {
              summary.invalid = true;
            }
          }
        }
        const status = summary.invalid
          ? ("unknown" as const)
          : summary.delayed
            ? ("delayed" as const)
            : ("available" as const);
        const state = {
          source,
          status,
          observedAt: collectedAt,
          lastSuccessAt: summary.available ? collectedAt : null,
          safeErrorCode: summary.invalid
            ? ("invalid_measurement" as const)
            : null,
        };
        statuses.upsert(state);
        this.broker.publish("source.status", {
          source,
          status,
          observed_at: state.observedAt,
          last_success_at: state.lastSuccessAt,
          safe_error_code: state.safeErrorCode,
        });
      }
      const solarCoverageSignals: boolean[] = [];
      for (const key of ["solar_power_now", "solar_energy_today", "solar_energy_month"] as const) {
        const eid = this.entityMap.entities[key];
        const raw = eid ? entities[eid] : undefined;
        if (raw && typeof raw === "object" && "attributes" in raw && raw.attributes && typeof raw.attributes === "object") {
          const attr = (raw.attributes as Record<string, unknown>).small_inverter_missing;
          if (typeof attr === "boolean") solarCoverageSignals.push(attr);
        }
      }
      if (solarCoverageSignals.length > 0) {
        const missingNow = solarCoverageSignals.some(Boolean);
        if (this.#lastSmallInverterMissing !== missingNow) {
          this.#lastSmallInverterMissing = missingNow;
          energy.upsertSolarInverterCoverage(this.entityMap.subject_id, missingNow, collectedAt);
        }
      }
      // Campus live location (PLAN-2026-12-17-campus-live-location.md): isolated
      // from energy source health so a phone tracker never degrades energy cards
      // and never publishes personal coordinates onto the public EventBroker.
      if (this.entityMap.entities.location_tracker) {
        const locationKeys = [
          "location_tracker",
          "location_battery",
          "location_battery_state",
          "location_geocoded",
          "location_home_zone",
        ] as const;
        let locationEntityChanged = false;
        for (const key of locationKeys) {
          if (stateFor(key)) locationEntityChanged = true;
        }
        if (locationEntityChanged) {
          try {
            ingestLocationFromHaEntities(database, this.entityMap, entities);
          } catch {
            logSafe({
              event: "campus_location_ingest_failed",
              component: "ha_websocket",
              outcome: "degraded",
              safe_error_code: "invalid_measurement",
            });
          }
        }
      }
      const now = Date.now();
      if (now - this.#lastSamplePruneAt >= 10 * 60_000) {
        this.#lastSamplePruneAt = now;
        samples.pruneBefore(new Date(now - 7 * 24 * 60 * 60_000).toISOString());
        new LocationRepository(database).pruneBefore(new Date(now - 30 * 24 * 60 * 60_000).toISOString());
      }
    } finally {
      database.close();
    }
  }
}
