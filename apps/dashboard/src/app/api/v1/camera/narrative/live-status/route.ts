import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";
import { cameraNarrativeLiveStatusIngestSchema } from "@/contracts/camera-narrative";
import { getServerEnvironment, readCameraNarrativeIngestToken } from "@/server/env";
import { apiError } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { requireIngestToken } from "@/server/http/ingest-auth";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { getCameraNarrativeLiveStatus, ingestCameraNarrativeLiveStatus } from "@/server/services/camera-narrative";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// PLAN_CAMERA.md §2.2: object 2 is the camera, same default every other
// camera route uses. The live narrator only ever heartbeats for this object.
const LIVE_STATUS_OBJECT_ID = 2;

// PLAN_LIVE_NARRATION.md §3.2: "online" is a statement about OUR OWN clock,
// not about what the payload claims -- a heartbeat can say `server: "ready"`
// and still be minutes stale if `.11` has since gone dark or lost network.
const ONLINE_MAX_AGE_MS = 45_000;

/** Live-status read with no access decision in it -- see serveCameraSnapshot. */
export async function serveCameraNarrativeLiveStatus(request: Request, id: string): Promise<Response> {
  const url = new URL(request.url);
  const rawObjectId = url.searchParams.get("object_id");
  const objectId = rawObjectId ? Number(rawObjectId) : LIVE_STATUS_OBJECT_ID;
  if (!Number.isInteger(objectId) || objectId <= 0) {
    return apiError("validation_error", "请求参数无效：object_id 必须是正整数。", id, 400);
  }
  try {
    const stored = getCameraNarrativeLiveStatus(objectId);
    const online = stored !== null
      && stored.status.server === "ready"
      && Date.now() - new Date(stored.receivedAt).getTime() <= ONLINE_MAX_AGE_MS;
    return NextResponse.json(
      { status: stored?.status ?? null, online },
      { headers: { "Cache-Control": "no-store", "X-Request-Id": id } },
    );
  } catch {
    return apiError("internal_error", "暂时无法读取直播描述状态。", id, 503);
  }
}

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    return serveCameraNarrativeLiveStatus(request, id);
  });
}

export async function POST(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const environment = getServerEnvironment();
    const authFailure = requireIngestToken(request, readCameraNarrativeIngestToken(environment), id);
    if (authFailure) return authFailure;

    // Deliberately NOT observeHomeEgress here (PLAN_LIVE_NARRATION.md §3.2):
    // this posts every ~10s, far more often than the events/daily writes that
    // already keep that observation fresh, and recording it again here would
    // buy nothing.

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError("validation_error", "请求体必须是合法 JSON。", id, 400);
    }
    const parsed = cameraNarrativeLiveStatusIngestSchema.safeParse(body);
    if (!parsed.success) {
      return apiError("validation_error", "直播描述状态格式无效。", id, 400);
    }
    try {
      ingestCameraNarrativeLiveStatus(parsed.data);
      return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store", "X-Request-Id": id } });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return apiError("internal_error", "直播描述状态格式无效。", id, 500);
      }
      return apiError("internal_error", "暂时无法写入直播描述状态。", id, 503);
    }
  });
}
