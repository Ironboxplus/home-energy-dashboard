import "server-only";

import { NextResponse } from "next/server";
import { cameraDetectionStatusIngestSchema, DETECTION_STATUS_ONLINE_MAX_AGE_MS } from "@/contracts/camera-detections";
import { getServerEnvironment, readCameraNarrativeIngestToken } from "@/server/env";
import { apiError } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { requireIngestToken } from "@/server/http/ingest-auth";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { getCameraDetectionStatus, ingestCameraDetectionStatus } from "@/server/services/camera-detections";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Object 2 is the camera, as everywhere else; the marker only heartbeats for it.
const STATUS_OBJECT_ID = 2;
// A heartbeat is tiny; anything bigger is not one.
const MAX_BODY_CHARS = 4 * 1024;

/** Status read with no access decision in it -- see serveCameraSnapshot. */
export async function serveCameraDetectionStatus(request: Request, id: string): Promise<Response> {
  const rawObjectId = new URL(request.url).searchParams.get("object_id");
  const objectId = rawObjectId ? Number(rawObjectId) : STATUS_OBJECT_ID;
  if (!Number.isInteger(objectId) || objectId <= 0) {
    return apiError("validation_error", "请求参数无效：object_id 必须是正整数。", id, 400);
  }
  try {
    const stored = getCameraDetectionStatus(objectId);
    const online = stored !== null && Date.now() - new Date(stored.receivedAt).getTime() <= DETECTION_STATUS_ONLINE_MAX_AGE_MS;
    return NextResponse.json({ status: stored?.status ?? null, online }, { headers: { "Cache-Control": "no-store", "X-Request-Id": id } });
  } catch {
    return apiError("internal_error", "暂时无法读取检测状态。", id, 503);
  }
}

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    return serveCameraDetectionStatus(request, id);
  });
}

async function ingest(request: Request): Promise<Response> {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const authFailure = requireIngestToken(request, readCameraNarrativeIngestToken(getServerEnvironment()), id);
    if (authFailure) return authFailure;

    let text: string;
    try {
      text = await request.text();
    } catch {
      return apiError("validation_error", "请求体无法读取。", id, 400);
    }
    if (text.length > MAX_BODY_CHARS) return apiError("validation_error", "请求体过大。", id, 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return apiError("validation_error", "请求体必须是合法 JSON。", id, 400);
    }
    const parsed = cameraDetectionStatusIngestSchema.safeParse(body);
    if (!parsed.success) return apiError("validation_error", "检测状态格式无效。", id, 400);
    try {
      ingestCameraDetectionStatus(parsed.data);
      return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store", "X-Request-Id": id } });
    } catch {
      return apiError("internal_error", "暂时无法写入检测状态。", id, 503);
    }
  });
}

// The marker sends PUT (like its mark writes); POST is the narrator's verb, accepted too.
export async function PUT(request: Request) {
  return ingest(request);
}

export async function POST(request: Request) {
  return ingest(request);
}
