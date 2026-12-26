import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { MeasurementSampleRepository } from "@/server/db/repositories/measurement-sample-repository";
import { StreamEventRepository } from "@/server/db/repositories/stream-event-repository";
import { SourceRuntimeStatusRepository } from "@/server/db/repositories/source-runtime-status-repository";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

describe("v2 realtime storage uses an actual migrated WAL SQLite file", () => {
  it("keeps reported zero-power samples and returns the most recent limited rows in ascending order", async () => {
    const directory = await mkdtemp(join(tmpdir(), "home-energy-v2-storage-"));
    temporaryDirectories.push(directory);
    const database = createDatabase(join(directory, "energy.db"));
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const samples = new MeasurementSampleRepository(database);
      samples.append([
        { source: "xiaomi_home", subjectId: "home-main", metric: "solar_power_now", observedAt: "2026-08-31T00:00:00.000Z", valueInteger: 12, unit: "w", sourceUpdatedAt: "2026-08-31T00:00:00.000Z", collectedAt: "2026-08-31T00:00:00.100Z", quality: "ok" },
        { source: "xiaomi_home", subjectId: "home-main", metric: "solar_power_now", observedAt: "2026-08-31T00:01:00.000Z", valueInteger: 0, unit: "w", sourceUpdatedAt: "2026-08-31T00:01:00.000Z", collectedAt: "2026-08-31T00:01:00.100Z", quality: "ok" },
        { source: "xiaomi_home", subjectId: "home-main", metric: "solar_power_now", observedAt: "2026-08-31T00:02:00.000Z", valueInteger: 42, unit: "w", sourceUpdatedAt: "2026-08-31T00:02:00.000Z", collectedAt: "2026-08-31T00:02:00.100Z", quality: "ok" },
      ]);
      expect(samples.listRecent("xiaomi_home", "home-main", "solar_power_now", 2)).toMatchObject([
        { observedAt: "2026-08-31T00:01:00.000Z", valueInteger: 0 },
        { observedAt: "2026-08-31T00:02:00.000Z", valueInteger: 42 },
      ]);
      expect(samples.pruneBefore("2026-08-31T00:02:00.000Z")).toBe(2);
      expect(samples.listRecent("xiaomi_home", "home-main", "solar_power_now", 2)).toMatchObject([{ valueInteger: 42 }]);
      const statuses = new SourceRuntimeStatusRepository(database);
      statuses.upsert({ source: "xiaomi_home", status: "available", observedAt: "2026-08-31T00:02:00.000Z", lastSuccessAt: "2026-08-31T00:02:00.000Z", safeErrorCode: null });
      statuses.upsert({ source: "state_grid", status: "delayed", observedAt: "2026-08-31T00:02:00.000Z", lastSuccessAt: null, safeErrorCode: null });
      expect(statuses.get("xiaomi_home")).toMatchObject({ status: "available" });
      expect(statuses.get("state_grid")).toMatchObject({ status: "delayed" });
      expect(statuses.list()).toHaveLength(2);
    } finally {
      database.close();
    }
  });

  it("persists only schema-validated public stream envelopes and detects a replay gap", async () => {
    const directory = await mkdtemp(join(tmpdir(), "home-energy-v2-events-"));
    temporaryDirectories.push(directory);
    const database = createDatabase(join(directory, "energy.db"));
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
      const events = new StreamEventRepository(database, { maxEvents: 2, maxAgeMs: 60 * 60_000 });
      events.append("epoch-a", "test-release", "sync.status", { status: "running", observed_at: "2026-08-31T00:00:00.000Z" }, "2026-08-31T00:00:00.000Z");
      events.append("epoch-a", "test-release", "sync.status", { status: "succeeded", observed_at: "2026-08-31T00:01:00.000Z" }, "2026-08-31T00:01:00.000Z");
      events.append("epoch-a", "test-release", "sync.status", { status: "idle", observed_at: "2026-08-31T00:02:00.000Z" }, "2026-08-31T00:02:00.000Z");
      expect(events.replayAfter("epoch-a", 0)).toMatchObject({ gap: true });
      expect(events.replayAfter("epoch-a", 1)).toMatchObject({ gap: false, events: [{ seq: 2 }, { seq: 3 }] });
    } finally {
      database.close();
    }
  });
});
