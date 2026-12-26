import "server-only";

import pino from "pino";

const forbiddenKeys = new Set(["token", "authorization", "cookie", "set-cookie", "header", "headers", "entity_id", "ip", "path", "query", "error", "stack", "message", "url"]);
const logger = pino({
  base: undefined,
  level: process.env.LOG_LEVEL ?? "info",
  redact: { paths: ["token", "authorization", "cookie", "headers", "entity_id", "ip", "path", "query", "error", "stack"], censor: "[redacted]" },
});

export type SafeLogFields = {
  event: string;
  component: "api" | "database" | "ha_websocket" | "sse" | "refresh" | "observability" | "agent_dvr";
  outcome: "success" | "failure" | "degraded";
  duration_ms?: number;
  request_id?: string;
  safe_error_code?: "upstream_unavailable" | "invalid_measurement" | "auth_invalid" | "refresh_failed" | "storage_unavailable";
};

export function logSafe(fields: SafeLogFields): void {
  for (const key of Object.keys(fields)) {
    if (forbiddenKeys.has(key)) throw new Error("Unsafe logging field rejected");
  }
  logger.info({ service: "home-energy-dashboard", release: process.env.DASHBOARD_RELEASE_ID ?? "development", ...fields });
}
