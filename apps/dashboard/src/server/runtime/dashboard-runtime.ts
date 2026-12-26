import "server-only";

import { randomUUID } from "node:crypto";
import { loadEntityMap } from "@/server/config/entity-map";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { StreamEventRepository } from "@/server/db/repositories/stream-event-repository";
import { EventBroker } from "@/server/events/event-broker";
import { getServerEnvironment } from "@/server/env";
import { HomeAssistantRealtimeCollector } from "@/server/home-assistant/realtime-collector";
import { RealtimeIngestionService } from "@/server/ingestion/realtime-ingestion";
import { readCachedDashboardSnapshot } from "@/server/services/get-dashboard-snapshot";
import type { CollectorStatus } from "@/domain/health";

export type DashboardRuntime = { broker: EventBroker; collector: HomeAssistantRealtimeCollector; start: () => void; shutdown: () => Promise<void> };
const runtimeKey = "__homeEnergyDashboardRuntime";

export function getDashboardRuntime(): DashboardRuntime {
  const holder = globalThis as typeof globalThis & { [runtimeKey]?: DashboardRuntime };
  if (holder[runtimeKey]) return holder[runtimeKey];
  const environment = getServerEnvironment();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
  const events = new StreamEventRepository(database);
  const references: { collector: HomeAssistantRealtimeCollector | null } = { collector: null };
  const broker: EventBroker = new EventBroker(events, {
    epoch: randomUUID(),
    releaseId: environment.DASHBOARD_RELEASE_ID,
    snapshot: () => {
      try { return readCachedDashboardSnapshot(); }
      catch { return null; }
    },
    collectorStatus: (): CollectorStatus => references.collector?.status ?? "stopped",
  });
  const ingestion: RealtimeIngestionService = new RealtimeIngestionService(loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH), environment.DASHBOARD_DB_PATH, environment.DASHBOARD_MIGRATIONS_DIR, broker);
  const collector: HomeAssistantRealtimeCollector = new HomeAssistantRealtimeCollector(environment, ingestion, broker);
  references.collector = collector;
  const runtime: DashboardRuntime = { broker, collector, start: () => collector.start(), shutdown: async () => { await collector.stop(); database.close(); delete holder[runtimeKey]; } };
  holder[runtimeKey] = runtime;
  return runtime;
}

export function startDashboardRuntime(): void {
  getDashboardRuntime().start();
}

export async function shutdownDashboardRuntime(): Promise<void> {
  const holder = globalThis as typeof globalThis & { [runtimeKey]?: DashboardRuntime };
  await holder[runtimeKey]?.shutdown();
}
