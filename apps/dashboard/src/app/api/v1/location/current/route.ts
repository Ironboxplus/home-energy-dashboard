import "server-only";

import { NextResponse } from "next/server";
import { FAMILY_DATA_CACHE_CONTROL } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { getCampusLocationSnapshot } from "@/server/services/campus-location";
import { hasPasswordSession } from "@/server/services/device-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;

    const snapshot = await getCampusLocationSnapshot({
      canManageSharing: hasPasswordSession(request),
    });
    return NextResponse.json(snapshot, {
      headers: {
        "Cache-Control": FAMILY_DATA_CACHE_CONTROL,
        "X-Request-Id": id,
      },
    });
  });
}
