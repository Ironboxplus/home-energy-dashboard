import { after, connection } from "next/server";
import { NextResponse } from "next/server";
import { apiError, etagFor, FAMILY_DATA_CACHE_CONTROL } from "@/server/http/api-response";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { getDashboardSnapshot, refreshDashboardInBackground } from "@/server/services/get-dashboard-snapshot";
import { withPublicRequestContext } from "@/server/http/route-context";
import { shouldRefreshSolarForecast } from "@/server/services/get-solar-forecast";
import { refreshSolarForecast } from "@/server/services/refresh-solar-forecast";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    await connection();
    const id = requireCurrentRequestId();
    try {
      const snapshot = await getDashboardSnapshot();
      const etag = etagFor(snapshot.snapshot_version);
      if (request.headers.get("if-none-match") === etag) {
        return new NextResponse(null, { status: 304, headers: { ETag: etag, "Cache-Control": FAMILY_DATA_CACHE_CONTROL, "X-Request-Id": id } });
      }
      if (snapshot.freshness.state_grid.status !== "ok" || snapshot.freshness.xiaomi_home.status !== "ok") {
        after(() => { void refreshDashboardInBackground().catch(() => undefined); });
      }
      if (shouldRefreshSolarForecast()) {
        after(() => { void refreshSolarForecast().catch(() => undefined); });
      }
      return NextResponse.json(snapshot, { headers: { ETag: etag, "Cache-Control": FAMILY_DATA_CACHE_CONTROL, "X-Request-Id": id } });
    } catch (error) {
      const message = error instanceof Error && error.name === "NoCachedDashboardDataError" ? "尚无可显示的缓存数据，请稍后重试。" : "暂时无法读取家庭能源数据。";
      return apiError(error instanceof Error && error.name === "NoCachedDashboardDataError" ? "no_cached_data" : "internal_error", message, id, 503);
    }
  });
}
