import "server-only";

import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { healthResponseSchema } from "@/contracts/health";
import type { CollectorStatus } from "@/domain/health";
import { ObservabilityRepository } from "@/server/observability/observability-repository";

export function liveHealth() {
  return healthResponseSchema.parse({
    schema_version: "1.0",
    status: "live",
    checked_at: new Date().toISOString(),
    components: [],
  });
}

export function evaluateReadiness(input: { databasePath: string; migrationsPath: string; observabilityPath?: string; collectorStatus: CollectorStatus }) {
  let databaseStatus: "ok" | "unavailable" = "ok";
  let migrationStatus: "ok" | "unavailable" = "ok";
  try {
    const database = createDatabase(input.databasePath);
    try {
      migrateDatabase(database, input.migrationsPath);
      database.prepare("SELECT 1").get();
    } catch {
      migrationStatus = "unavailable";
    } finally {
      database.close();
    }
  } catch {
    databaseStatus = "unavailable";
    migrationStatus = "unavailable";
  }
  const collector = input.collectorStatus === "blocked" || input.collectorStatus === "stopped" ? "degraded" as const : "ok" as const;
  let observability: "ok" | "unavailable" = "ok";
  if (input.observabilityPath) {
    try {
      const diagnostics = new ObservabilityRepository(input.observabilityPath);
      diagnostics.close();
    } catch {
      observability = "unavailable";
    }
  }
  const status = databaseStatus === "unavailable" || migrationStatus === "unavailable" || observability === "unavailable" ? "degraded" as const : collector === "degraded" ? "degraded" as const : "ready" as const;
  return healthResponseSchema.parse({
    schema_version: "1.0",
    status,
    checked_at: new Date().toISOString(),
    components: [
      { name: "database", status: databaseStatus },
      { name: "migrations", status: migrationStatus },
      { name: "collector", status: collector },
      { name: "observability", status: observability },
    ],
  });
}
