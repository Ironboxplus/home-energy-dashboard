import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";
import { cameraEventNarrativeIngestSchema, cameraEventNarrativeListSchema, cameraEventNarrativeQuerySchema } from "@/contracts/camera-narrative";
import { getServerEnvironment, readCameraNarrativeIngestToken } from "@/server/env";
import { apiError, FAMILY_DATA_CACHE_CONTROL } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { requireIngestToken } from "@/server/http/ingest-auth";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { clientEgressIp } from "@/server/security/public-request";
import { ingestCameraEventNarrative, listCameraEventNarratives } from "@/server/services/camera-narrative";
import { observeHomeEgress } from "@/server/services/device-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_RANGE_MS = 31 * 24 * 60 * 60 * 1_000; // one month -- generous for a detail-view timeline query, still bounded

/** Event-narrative read with no access decision in it -- see serveCameraSnapshot. */
export async function serveCameraEventNarratives(request: Request, id: string): Promise<Response> {
  const url = new URL(request.url);
  const parsedQuery = cameraEventNarrativeQuerySchema.safeParse({
    object_id: url.searchParams.get("object_id") ?? undefined,
    start: url.searchParams.get("start"),
    end: url.searchParams.get("end"),
  });
  if (!parsedQuery.success) {
    return apiError("validation_error", "请求参数无效：需要 start 与 end（ISO 8601 时间）。", id, 400);
  }
  const { object_id: objectId, start, end } = parsedQuery.data;
  if (new Date(end).getTime() < new Date(start).getTime()) {
    return apiError("validation_error", "结束时间不能早于开始时间。", id, 400);
  }
  if (new Date(end).getTime() - new Date(start).getTime() > MAX_RANGE_MS) {
    return apiError("validation_error", "查询范围过大，单次最多支持一个月。", id, 400);
  }
  try {
    const events = cameraEventNarrativeListSchema.parse(listCameraEventNarratives(objectId, start, end));
    return NextResponse.json({ events }, { headers: { "Cache-Control": FAMILY_DATA_CACHE_CONTROL, "X-Request-Id": id } });
  } catch {
    return apiError("internal_error", "暂时无法读取事件叙事。", id, 503);
  }
}

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    return serveCameraEventNarratives(request, id);
  });
}

export async function POST(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const environment = getServerEnvironment();
    const authFailure = requireIngestToken(request, readCameraNarrativeIngestToken(environment), id);
    if (authFailure) return authFailure;

    // See the daily route: home proving itself with a machine credential is
    // also the only observation of home's current public egress address.
    // Event writes are the more frequent of the two, so this is what usually
    // keeps the observation fresh.
    observeHomeEgress(clientEgressIp(request));

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError("validation_error", "请求体必须是合法 JSON。", id, 400);
    }
    const parsed = cameraEventNarrativeIngestSchema.safeParse(body);
    if (!parsed.success) {
      return apiError("validation_error", "事件叙事格式无效。", id, 400);
    }
    try {
      ingestCameraEventNarrative(parsed.data);
      return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store", "X-Request-Id": id } });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return apiError("internal_error", "事件叙事格式无效。", id, 500);
      }
      return apiError("internal_error", "暂时无法写入事件叙事。", id, 503);
    }
  });
}
