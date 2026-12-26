import "server-only";

import { getServerEnvironment } from "@/server/env";
import { ObservabilityRepository } from "@/server/observability/observability-repository";

const runtimeKey = "__homeEnergyObservabilityRepository";

export function getObservabilityRepository(): ObservabilityRepository {
  const holder = globalThis as typeof globalThis & { [runtimeKey]?: ObservabilityRepository };
  if (!holder[runtimeKey]) holder[runtimeKey] = new ObservabilityRepository(getServerEnvironment().DASHBOARD_OBSERVABILITY_DB_PATH);
  return holder[runtimeKey];
}

export function shutdownObservabilityRepository(): void {
  const holder = globalThis as typeof globalThis & { [runtimeKey]?: ObservabilityRepository };
  holder[runtimeKey]?.close();
  delete holder[runtimeKey];
}
