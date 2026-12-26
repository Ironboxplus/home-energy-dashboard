import { afterEach, describe, expect, it } from "vitest";
import process from "node:process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEntityMap } from "@/server/config/entity-map";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { StreamEventRepository } from "@/server/db/repositories/stream-event-repository";
import { getServerEnvironment } from "@/server/env";
import { EventBroker } from "@/server/events/event-broker";
import { HomeAssistantRealtimeCollector } from "@/server/home-assistant/realtime-collector";
import { RealtimeIngestionService } from "@/server/ingestion/realtime-ingestion";

process.loadEnvFile(".env.local");
const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };

afterEach(async () => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

async function waitFor(check: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for a real collector state transition");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("live single-process official HA collector", () => {
  it("uses the approved real HA credential through the official client, persists a whitelist snapshot, and stops cleanly", async () => {
    if (!process.env.HA_TOKEN_FILE || !process.env.HA_BASE_URL || !process.env.DASHBOARD_ENTITY_MAP_PATH) throw new Error("Live realtime collector requires approved HA configuration.");
    const directory = await mkdtemp(join(tmpdir(), "home-energy-live-collector-"));
    temporaryDirectories.push(directory);
    process.env.DASHBOARD_DB_PATH = join(directory, "energy.db");
    process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
    process.env.REALTIME_ENABLED = "1";
    const environment = getServerEnvironment();
    const database = createDatabase(environment.DASHBOARD_DB_PATH);
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    const broker = new EventBroker(new StreamEventRepository(database), { epoch: "live-collector", releaseId: "live-test", snapshot: () => null });
    const ingestion = new RealtimeIngestionService(loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH), environment.DASHBOARD_DB_PATH, environment.DASHBOARD_MIGRATIONS_DIR, broker);
    const collector = new HomeAssistantRealtimeCollector(environment, ingestion, broker);
    try {
      collector.start();
      await waitFor(() => collector.status === "live");
      await waitFor(() => (database.prepare("SELECT COUNT(*) AS count FROM measurement_samples").get() as { count: number }).count > 0);
      expect(collector.status).toBe("live");
      expect((database.prepare("SELECT COUNT(*) AS count FROM measurement_samples").get() as { count: number }).count).toBeGreaterThan(0);
    } finally {
      await collector.stop();
      expect(collector.status).toBe("stopped");
      database.close();
    }
  }, 30_000);

  it("does not start a duplicate collector when realtime is disabled", async () => {
    const directory = await mkdtemp(join(tmpdir(), "home-energy-disabled-collector-"));
    temporaryDirectories.push(directory);
    process.env.DASHBOARD_DB_PATH = join(directory, "energy.db");
    process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
    process.env.DASHBOARD_ENTITY_MAP_PATH = join(process.cwd(), "config/entity-map.example.json");
    process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3198";
    process.env.REALTIME_ENABLED = "0";
    const environment = getServerEnvironment();
    const database = createDatabase(environment.DASHBOARD_DB_PATH);
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    const broker = new EventBroker(new StreamEventRepository(database), { epoch: "disabled-collector", releaseId: "test", snapshot: () => null });
    const collector = new HomeAssistantRealtimeCollector(environment, new RealtimeIngestionService(loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH), environment.DASHBOARD_DB_PATH, environment.DASHBOARD_MIGRATIONS_DIR, broker), broker);
    collector.start();
    collector.start();
    expect(collector.status).toBe("stopped");
    await collector.stop();
    database.close();
  });
});
