import type { EnergySource } from "@/domain/energy";

export const sourceRuntimeStatuses = ["available", "stale", "unavailable", "unknown", "delayed", "auth_required", "failed"] as const;
export type SourceRuntimeStatus = typeof sourceRuntimeStatuses[number];

export const collectorStatuses = ["stopped", "connecting", "authenticating", "subscribing", "live", "reconnecting", "blocked"] as const;
export type CollectorStatus = typeof collectorStatuses[number];

export type SourceRuntimeState = {
  source: EnergySource;
  status: SourceRuntimeStatus;
  observedAt: string;
  lastSuccessAt: string | null;
  safeErrorCode: string | null;
};

export function isCollectorReady(status: CollectorStatus): boolean {
  return status !== "blocked" && status !== "stopped";
}
