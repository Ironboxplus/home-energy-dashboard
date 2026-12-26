import "server-only";

import { NextResponse } from "next/server";
import { cameraDetectionDayIngestSchema, cameraDetectionMarkListSchema, cameraDetectionQuerySchema } from "@/contracts/camera-detections";
import { getServerEnvironment, readCameraNarrativeIngestToken } from "@/server/env";
import { apiError, FAMILY_DATA_CACHE_CONTROL } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { requireIngestToken } from "@/server/http/ingest-auth";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { clientEgressIp } from "@/server/security/public-request";
import { listCameraDetectionMarks, replaceCameraDetectionDay } from "@/server/services/camera-detections";
import { observeHomeEgress } from "@/server/services/device-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_RANGE_MS = 31 * 24 * 60 * 60 * 1_000;
// Larger than any honest day (a few thousand marks at the very most); a hostile body stops here.
const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** The mark read with no access decision in it -- see serveCameraSnapshot. Never carries a frame file name. */
export async function serveCameraDetections(request: Request, id: string): Promise<Response> {
  const url = new URL(request.url);
  const parsedQuery = cameraDetectionQuerySchema.safeParse({
    object_id: url.searchParams.get("object_id") ?? undefined,
    start: url.searchParams.get("start"),
    end: url.searchParams.get("end"),
  });
  if (!parsedQuery.success) return apiError("validation_error", "请求参数无效：需要 start 与 end（ISO 8601 时间）。", id, 400);
  const { object_id: objectId, start, end } = parsedQuery.data;
  if (Date.parse(end) < Date.parse(start)) return apiError("validation_error", "结束时间不能早于开始时间。", id, 400);
  if (Date.parse(end) - Date.parse(start) > MAX_RANGE_MS) return apiError("validation_error", "查询范围过大，单次最多支持一个月。", id, 400);
  try {
    const marks = cameraDetectionMarkListSchema.parse(listCameraDetectionMarks(objectId, start, end));
    return NextResponse.json({ marks }, { headers: { "Cache-Control": FAMILY_DATA_CACHE_CONTROL, "X-Request-Id": id } });
  } catch {
    return apiError("internal_error", "暂时无法读取检测标记。", id, 503);
  }
}

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    return serveCameraDetections(request, id);
  });
}

export async function PUT(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const authFailure = requireIngestToken(request, readCameraNarrativeIngestToken(getServerEnvironment()), id);
    if (authFailure) return authFailure;
    observeHomeEgress(clientEgressIp(request));

    let text: string;
    try {
      text = await request.text();
    } catch {
      return apiError("validation_error", "请求体无法读取。", id, 400);
    }
    if (text.length > MAX_BODY_BYTES) return apiError("validation_error", "请求体过大。", id, 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return apiError("validation_error", "请求体必须是合法 JSON。", id, 400);
    }
    const parsed = cameraDetectionDayIngestSchema.safeParse(body);
    if (!parsed.success) return apiError("validation_error", "检测标记格式无效。", id, 400);
    try {
      const result = replaceCameraDetectionDay(parsed.data);
      return NextResponse.json({ ok: true, stored: result.stored, pushed: result.pushed }, { headers: { "Cache-Control": "no-store", "X-Request-Id": id } });
    } catch {
      return apiError("internal_error", "暂时无法写入检测标记。", id, 503);
    }
  });
}
