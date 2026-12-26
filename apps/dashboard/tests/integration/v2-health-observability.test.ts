import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { evaluateReadiness } from "@/server/health/readiness";
import { ObservabilityRepository } from "@/server/observability/observability-repository";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

describe("v2 health and public observability use isolated real disk state", () => {
  it("reports live separately from a degraded but queryable energy database", async () => {
    const directory = await mkdtemp(join(tmpdir(), "home-energy-v2-health-"));
    temporaryDirectories.push(directory);
    const database = createDatabase(join(directory, "energy.db"));
    try {
      migrateDatabase(database, join(process.cwd(), "migrations"));
    } finally {
      database.close();
    }
    const readiness = evaluateReadiness({ databasePath: join(directory, "energy.db"), migrationsPath: join(process.cwd(), "migrations"), observabilityPath: join(directory, "observability.db"), collectorStatus: "blocked" });
    expect(readiness.status).toBe("degraded");
    expect(readiness.components).toEqual(expect.arrayContaining([
      { name: "database", status: "ok" },
      { name: "collector", status: "degraded" },
    ]));
  });

  it("stores only enumerable sanitized observations in a separate real SQLite file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "home-energy-v2-observability-"));
    temporaryDirectories.push(directory);
    const repository = new ObservabilityRepository(join(directory, "observability.db"));
    try {
      repository.recordEvent({ occurred_at: "2026-08-31T00:00:00.000Z", component: "refresh", event: "refresh.partial", outcome: "degraded", safe_error_code: "invalid_measurement", source: "xiaomi_home", metric: "solar_daily_guard", failure_kind: "invalid" });
      repository.recordDuration({ occurredAt: "2026-08-31T00:00:00.000Z", component: "api", outcome: "success", durationMs: 12 });
      const summary = repository.summary("2026-08-31T00:01:00.000Z");
      expect(summary.components).toContainEqual(expect.objectContaining({ component: "refresh", status: "degraded" }));
      expect(summary.minute_buckets).toContainEqual(expect.objectContaining({ component: "api", count: 1, p95_ms: 12 }));
      expect(repository.listEvents()).toEqual([expect.objectContaining({ component: "refresh", safe_error_code: "invalid_measurement" })]);
    } finally {
      repository.close();
    }
  });
});
