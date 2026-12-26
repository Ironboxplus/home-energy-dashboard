import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";
import { cameraDailyNarrativeIngestSchema, cameraDailyNarrativeQuerySchema } from "@/contracts/camera-narrative";
import { getServerEnvironment, readCameraNarrativeIngestToken } from "@/server/env";
import { apiError, FAMILY_DATA_CACHE_CONTROL } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { requireIngestToken } from "@/server/http/ingest-auth";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { clientEgressIp } from "@/server/security/public-request";
import { getCameraDailyNarrative, ingestCameraDailyNarrative } from "@/server/services/camera-narrative";
import { observeHomeEgress } from "@/server/services/device-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Daily-narrative read with no access decision in it -- see serveCameraSnapshot. */
export async function serveCameraDailyNarrative(request: Request, id: string): Promise<Response> {
  const url = new URL(request.url);
  const parsedQuery = cameraDailyNarrativeQuerySchema.safeParse({
    object_id: url.searchParams.get("object_id") ?? undefined,
    date: url.searchParams.get("date"),
  });
  if (!parsedQuery.success) {
    return apiError("validation_error", "请求参数无效：需要 date（YYYY-MM-DD）。", id, 400);
  }
  try {
    // Absence is a real, distinct third state from both 'reported' and
    // 'fault': the pipeline has not gotten to this day at all yet (e.g. it
    // is still today, or the pipeline was only deployed after this date).
    // Never coerced into either -- the caller renders it as "no data yet",
    // not as a quiet day and not as a fault.
    const narrative = getCameraDailyNarrative(parsedQuery.data.object_id, parsedQuery.data.date);
    return NextResponse.json({ narrative }, { headers: { "Cache-Control": FAMILY_DATA_CACHE_CONTROL, "X-Request-Id": id } });
  } catch {
    return apiError("internal_error", "暂时无法读取每日叙事。", id, 503);
  }
}

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    return serveCameraDailyNarrative(request, id);
  });
}

export async function POST(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const environment = getServerEnvironment();
    const authFailure = requireIngestToken(request, readCameraNarrativeIngestToken(environment), id);
    if (authFailure) return authFailure;

    // This request came from home and proved it with a machine credential, so
    // its source address is home's current public egress (PLAN_CAMERA.md §7.3
    // -- observed, never configured). Recorded after the token check so an
    // anonymous caller cannot steer it, and before body validation because a
    // malformed body still arrived from home.
    observeHomeEgress(clientEgressIp(request));

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError("validation_error", "请求体必须是合法 JSON。", id, 400);
    }
    const parsed = cameraDailyNarrativeIngestSchema.safeParse(body);
    if (!parsed.success) {
      return apiError("validation_error", "每日叙事格式无效。", id, 400);
    }
    try {
      ingestCameraDailyNarrative(parsed.data);
      return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store", "X-Request-Id": id } });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return apiError("internal_error", "每日叙事格式无效。", id, 500);
      }
      return apiError("internal_error", "暂时无法写入每日叙事。", id, 503);
    }
  });
}
