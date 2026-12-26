import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { HassEntities } from "home-assistant-js-websocket";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { SourceRuntimeStatusRepository } from "@/server/db/repositories/source-runtime-status-repository";
import { StreamEventRepository } from "@/server/db/repositories/stream-event-repository";
import { EventBroker } from "@/server/events/event-broker";
import { loadEntityMap } from "@/server/config/entity-map";
import { RealtimeIngestionService } from "@/server/ingestion/realtime-ingestion";
import { buildDashboardSnapshot } from "@/server/services/dashboard-snapshot";

// A missing month total is one missing metric ("—"), never a reason to mark the
// whole inverter source stale. Real SQLite, real ingestion service, no mocks.

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)),
  );
});

const entityMap = loadEntityMap(resolve(process.cwd(), "config/entity-map.example.json"));
const ttl = { gridTtlMs: 6 * 3_600_000, xiaomiTtlMs: 5 * 60_000 };
let tick = 0;

function energy(entityId: string, state: string) {
  tick += 1;
  return {
    entity_id: entityId,
    state,
    last_updated: new Date(Date.UTC(2026, 9, 21, 0, 0, tick)).toISOString(),
    last_changed: new Date(Date.UTC(2026, 9, 21, 0, 0, tick)).toISOString(),
    context: { id: "x", parent_id: null, user_id: null },
    attributes: { unit_of_measurement: "kWh", device_class: "energy", state_class: "total_increasing" },
  };
}
function power(entityId: string, state: string) {
  const base = energy(entityId, state);
  return { ...base, attributes: { unit_of_measurement: "W", device_class: "power", state_class: "measurement" } };
}
function entities(over: { today?: string; month?: string; power?: string; watchdog?: string }): HassEntities {
  const e = entityMap.entities;
  return {
    [e.solar_energy_today]: energy(e.solar_energy_today, over.today ?? "6.47"),
    [e.solar_energy_month]: energy(e.solar_energy_month, over.month ?? "149.35"),
    [e.solar_power_now]: power(e.solar_power_now, over.power ?? "234"),
    [e.solar_power_watchdog!]: power(e.solar_power_watchdog!, over.watchdog ?? "234"),
  } as unknown as HassEntities;
}

async function harness() {
  const directory = await mkdtemp(join(tmpdir(), "home-energy-solar-month-"));
  temporaryDirectories.push(directory);
  const dbPath = join(directory, "energy.db");
  const migrations = join(process.cwd(), "migrations");
  const database = createDatabase(dbPath);
  migrateDatabase(database, migrations);
  const broker = new EventBroker(new StreamEventRepository(database), {
    epoch: "solar-month",
    releaseId: "test",
    snapshot: () => null,
  });
  const ingestion = new RealtimeIngestionService(entityMap, dbPath, migrations, broker);
  const repository = new EnergyRepository(database);
  const feed = async (input: HassEntities) => {
    ingestion.accept(input);
    await ingestion.drain();
  };
  const snapshot = () => buildDashboardSnapshot(repository, entityMap.subject_id, new Date(), ttl);
  const status = () => new SourceRuntimeStatusRepository(database).get("xiaomi_home");
  return { database, repository, feed, snapshot, status };
}

describe("solar month total is a single metric, not a source-health condition", () => {
  it("keeps the source available and power/today intact when the month is unavailable", async () => {
    const h = await harness();
    try {
      await h.feed(entities({ month: "unavailable" }));
      const snap = h.snapshot();
      expect(h.status()?.status).toBe("available");
      expect(h.status()?.safeErrorCode).toBeNull();
      expect(snap.freshness.xiaomi_home.status).toBe("ok");
      expect(snap.summary.solar_energy_month_kwh).toBeNull();
      expect(snap.summary.solar_energy_today_kwh).toBe("6.47");
      expect(snap.summary.solar_power_w).toBe("234");
      const month = snap.domains?.find((d) => d.id === "solar-inverter")?.secondary.find((m) => m.key === "solar_energy_month");
      expect(month?.value).toBeNull();
    } finally {
      h.database.close();
    }
  });

  it.each([
    ["power", { power: "unavailable" }],
    ["today", { today: "unavailable" }],
    ["watchdog", { watchdog: "unavailable" }],
  ] as const)("still marks the source unhealthy when %s is invalid (the 10-17 rule does not regress)", async (_name, over) => {
    const h = await harness();
    try {
      await h.feed(entities(over));
      expect(h.status()?.status).toBe("unknown");
      expect(h.status()?.safeErrorCode).toBe("invalid_measurement");
    } finally {
      h.database.close();
    }
  });

  it("drops a retained month value when HA now reports the month unavailable", async () => {
    const h = await harness();
    try {
      await h.feed(entities({}));
      expect(h.snapshot().summary.solar_energy_month_kwh).toBe("149.35");
      await h.feed(entities({ month: "unavailable" }));
      const snap = h.snapshot();
      expect(snap.summary.solar_energy_month_kwh).toBeNull();
      expect(snap.freshness.xiaomi_home.status).toBe("ok");
      expect(snap.summary.solar_energy_today_kwh).toBe("6.47");
    } finally {
      h.database.close();
    }
  });

  it("never shows a month value collected in an earlier month as the current one", async () => {
    const h = await harness();
    try {
      await h.feed(entities({}));
      h.repository.upsertLatest([
        {
          source: "xiaomi_home",
          subjectId: entityMap.subject_id,
          metric: "solar_energy_month",
          sourceEntityId: entityMap.entities.solar_energy_month,
          valueInteger: 149_350,
          unit: "wh",
          sourceUpdatedAt: "2020-01-15T00:00:00.000Z",
          collectedAt: "2020-01-15T00:00:00.000Z",
          quality: "ok",
        },
      ]);
      const snap = h.snapshot();
      expect(snap.summary.solar_energy_month_kwh).toBeNull();
      expect(snap.freshness.xiaomi_home.status).toBe("ok");
    } finally {
      h.database.close();
    }
  });

  it("shows the new value again once the month recovers", async () => {
    const h = await harness();
    try {
      await h.feed(entities({ month: "unavailable" }));
      expect(h.snapshot().summary.solar_energy_month_kwh).toBeNull();
      await h.feed(entities({ month: "150.5" }));
      const snap = h.snapshot();
      expect(snap.summary.solar_energy_month_kwh).toBe("150.5");
      expect(snap.freshness.xiaomi_home.status).toBe("ok");
    } finally {
      h.database.close();
    }
  });
});
