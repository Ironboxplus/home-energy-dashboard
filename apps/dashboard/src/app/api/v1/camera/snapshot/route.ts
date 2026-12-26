import "server-only";

import { NextResponse } from "next/server";
import { getServerEnvironment } from "@/server/env";
import { apiError } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { getCameraSnapshot } from "@/server/services/camera-snapshot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The one place in this app the browser is allowed to reach Agent DVR at
// all, and only for a single still frame -- it never learns .11's address or
// credentials (PLAN_CAMERA.md §4's "经 FRP stcp，不开公网端口"). Never cached
// downstream: "此刻" (this moment) stops being true the instant a proxy or
// browser serves yesterday's frame for it.
const SNAPSHOT_CACHE_CONTROL = "no-store";

/**
 * The snapshot behaviour itself, with no access decision in it.
 *
 * Split out from GET so that "does the proxy work" and "is it guarded" are
 * two separately provable things: tests/live exercises this against the real
 * device, tests/integration/server-boundaries.test.ts exercises the guard
 * through GET. The alternative -- a test-only way past requireCameraAccess --
 * is exactly the kind of bypass that survives into production.
 */
export async function serveCameraSnapshot(id: string): Promise<Response> {
  const environment = getServerEnvironment();
  if (!environment.AGENT_DVR_BASE_URL || !environment.AGENT_DVR_CREDENTIALS_FILE) {
    return apiError("internal_error", "摄像头快照尚未配置。", id, 503);
  }
  try {
    const snapshot = await getCameraSnapshot(environment);
    return new NextResponse(new Uint8Array(snapshot.bytes), {
      status: 200,
      headers: {
        "Content-Type": snapshot.contentType,
        "Cache-Control": SNAPSHOT_CACHE_CONTROL,
        "X-Request-Id": id,
      },
    });
  } catch {
    // Never surfaces the upstream error's own text -- see
    // server/agent-dvr/client.ts's AgentDvrUnavailableError, whose message
    // is for logs, not for a response body a browser could inspect.
    return apiError("internal_error", "暂时无法获取摄像头画面。", id, 503);
  }
}

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    // Ahead of the configuration check on purpose: an unauthorized caller must
    // not be able to tell a configured deployment from an unconfigured one.
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    return serveCameraSnapshot(id);
  });
}
