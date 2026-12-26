import { after, connection } from "next/server";
import { DashboardOverview } from "@/features/overview/components/dashboard-overview";
import { getDashboardSnapshot, refreshDashboardInBackground } from "@/server/services/get-dashboard-snapshot";
import { getServerEnvironment } from "@/server/env";
import { shouldRefreshSolarForecast } from "@/server/services/get-solar-forecast";
import { refreshSolarForecast } from "@/server/services/refresh-solar-forecast";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default async function DashboardPage() {
  await connection();
  const snapshot = await getDashboardSnapshot();
  if (snapshot.freshness.state_grid.status !== "ok" || snapshot.freshness.xiaomi_home.status !== "ok") {
    after(() => { void refreshDashboardInBackground().catch(() => undefined); });
  }
  // Open-Meteo is polled on its own much slower (3-hour) cadence, decoupled
  // from the HA freshness check above; this is a response-tail refresh, not
  // a persistent timer (see migrations/migrate.ts's draining comment).
  if (shouldRefreshSolarForecast()) {
    after(() => { void refreshSolarForecast().catch(() => undefined); });
  }
  return <DashboardOverview snapshot={snapshot} clientReleaseId={getServerEnvironment().DASHBOARD_RELEASE_ID} />;
}
