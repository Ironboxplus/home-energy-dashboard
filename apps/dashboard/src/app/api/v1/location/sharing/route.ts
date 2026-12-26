import "server-only";

import { NextResponse } from "next/server";
import { campusLocationSharingRequestSchema } from "@/contracts/campus-location";
import { FAMILY_DATA_CACHE_CONTROL, apiError } from "@/server/http/api-response";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { assertSameOrigin } from "@/server/security/public-request";
import { setLocationSharingPaused } from "@/server/services/campus-location";
import { hasPasswordSession } from "@/server/services/device-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    try {
      assertSameOrigin(request);
    } catch {
      return apiError("forbidden", "来源校验失败。", id, 403);
    }
    if (!hasPasswordSession(request)) {
      return apiError("unauthorized", "需要先输入密码。", id, 401);
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError("validation_error", "请求格式无效。", id, 400);
    }
    const parsed = campusLocationSharingRequestSchema.safeParse(body);
    if (!parsed.success) {
      return apiError("validation_error", "参数无效。", id, 400);
    }
    const snapshot = setLocationSharingPaused(parsed.data.paused);
    return NextResponse.json(snapshot, {
      headers: {
        "Cache-Control": FAMILY_DATA_CACHE_CONTROL,
        "X-Request-Id": id,
      },
    });
  });
}
