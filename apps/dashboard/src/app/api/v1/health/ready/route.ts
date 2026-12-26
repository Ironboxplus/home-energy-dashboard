import { NextResponse } from "next/server";
import { getServerEnvironment } from "@/server/env";
import { evaluateReadiness } from "@/server/health/readiness";
import { withPublicRequestContext } from "@/server/http/route-context";
import { getDashboardRuntime } from "@/server/runtime/dashboard-runtime";
import { healthResponseSchema } from "@/contracts/health";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return withPublicRequestContext(async () => {
    try {
      const environment = getServerEnvironment();
      let collectorStatus: "stopped" | "connecting" | "authenticating" | "subscribing" | "live" | "reconnecting" | "blocked" = "stopped";
      try { collectorStatus = getDashboardRuntime().collector.status; } catch { collectorStatus = "blocked"; }
      const health = evaluateReadiness({ databasePath: environment.DASHBOARD_DB_PATH, migrationsPath: environment.DASHBOARD_MIGRATIONS_DIR, observabilityPath: environment.DASHBOARD_OBSERVABILITY_DB_PATH, collectorStatus });
      const coreUnavailable = health.components.some((component) => (component.name === "database" || component.name === "migrations") && component.status === "unavailable");
      return NextResponse.json(health, { status: coreUnavailable ? 503 : 200, headers: { "Cache-Control": "no-store, no-transform" } });
    } catch {
      const checkedAt = new Date().toISOString();
      const health = healthResponseSchema.parse({
        schema_version: "1.0", status: "degraded", checked_at: checkedAt,
        components: [
          { name: "database", status: "unavailable" },
          { name: "migrations", status: "unavailable" },
          { name: "collector", status: "degraded" },
          { name: "observability", status: "unavailable" },
        ],
      });
      return NextResponse.json(health, { status: 503, headers: { "Cache-Control": "no-store, no-transform" } });
    }
  });
}
