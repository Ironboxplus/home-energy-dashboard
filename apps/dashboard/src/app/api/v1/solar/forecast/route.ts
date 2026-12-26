import "server-only";

import { createHash } from "node:crypto";
import { after, connection } from "next/server";
import { NextResponse } from "next/server";
import { solarForecastDetailSchema } from "@/contracts/solar-forecast";
import { apiError, etagFor, FAMILY_DATA_CACHE_CONTROL } from "@/server/http/api-response";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { readCachedSolarForecastDetail, shouldRefreshSolarForecast } from "@/server/services/get-solar-forecast";
import { refreshSolarForecast } from "@/server/services/refresh-solar-forecast";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    await connection();
    const id = requireCurrentRequestId();
    try {
      const detail = solarForecastDetailSchema.parse(readCachedSolarForecastDetail());
      const etag = etagFor(createHash("sha256").update(JSON.stringify({ ...detail, generated_at: undefined })).digest("hex"));
      if (request.headers.get("if-none-match") === etag) {
        return new NextResponse(null, { status: 304, headers: { ETag: etag, "Cache-Control": FAMILY_DATA_CACHE_CONTROL, "X-Request-Id": id } });
      }
      if (shouldRefreshSolarForecast()) {
        after(() => { void refreshSolarForecast().catch(() => undefined); });
      }
      return NextResponse.json(detail, { headers: { ETag: etag, "Cache-Control": FAMILY_DATA_CACHE_CONTROL, "X-Request-Id": id } });
    } catch {
      return apiError("internal_error", "暂时无法读取太阳能发电预测数据。", id, 503);
    }
  });
}
