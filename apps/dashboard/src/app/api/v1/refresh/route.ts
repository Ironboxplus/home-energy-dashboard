import { connection } from "next/server";
import { NextResponse } from "next/server";
import { apiError, FAMILY_DATA_CACHE_CONTROL } from "@/server/http/api-response";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { assertSameOrigin, consumePublicRefreshRateLimit, requestSubject } from "@/server/security/public-request";
import { refreshDashboardInBackground } from "@/server/services/get-dashboard-snapshot";
import { withPublicRequestContext } from "@/server/http/route-context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return withPublicRequestContext(async () => {
    await connection();
    const id = requireCurrentRequestId();
    try { assertSameOrigin(request); } catch { return apiError("forbidden", "请求来源不被允许。", id, 403); }
    if (!consumePublicRefreshRateLimit(requestSubject(request))) return apiError("rate_limited", "刚刚已请求刷新，请稍后再试。", id, 429);
    try {
      const result = await refreshDashboardInBackground();
      return NextResponse.json({ sync_run_id: result.syncRunId, records_written: result.recordsWritten }, { headers: { "Cache-Control": FAMILY_DATA_CACHE_CONTROL, "X-Request-Id": id } });
    } catch {
      return apiError("upstream_unavailable", "Home Assistant 暂未响应；正在保留最近成功数据。", id, 503);
    }
  });
}
