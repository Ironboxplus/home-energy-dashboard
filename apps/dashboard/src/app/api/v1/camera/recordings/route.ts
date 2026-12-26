import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";
import { cameraRecordingDaysSchema, cameraRecordingQuerySchema } from "@/contracts/camera-recordings";
import { getServerEnvironment } from "@/server/env";
import { apiError, FAMILY_DATA_CACHE_CONTROL } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { getCameraRecordingTimeline, getCameraRecordingTimelineFromAgentDvrEvents } from "@/server/services/camera-recording-timeline";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_RANGE_MS = 7 * 24 * 60 * 60 * 1_000; // one week -- a continuously-scrolling timeline (⑤) never needs more per request

/**
 * Timeline behaviour with no access decision in it -- see serveCameraSnapshot.
 *
 * No feature flag chooses the source: `AGENT_DVR_FILEDB_PATH` (local dev, the
 * e2e harness) wins when configured; every other deployment -- including
 * production, where it has never been set -- reads live from Agent DVR's own
 * `/q/getEvents` (PLAN_REF.MD §2). That path needs no new configuration:
 * `AGENT_DVR_BASE_URL`/`AGENT_DVR_CREDENTIALS_FILE` are already live in
 * production for the snapshot route. If they were ever missing, or Agent DVR
 * is genuinely unreachable, the try/catch below answers the same honest 503
 * either way -- domain/camera/timeline-coverage.ts's "unknown" state already
 * IS the graceful degradation (PLAN_REF.MD §2.6), so there is nothing for a
 * flag to gate: shipping this code is the whole deployment.
 */
export async function serveCameraRecordings(request: Request, id: string): Promise<Response> {
  const environment = getServerEnvironment();

  const url = new URL(request.url);
  const view = url.searchParams.get("view") ?? "timeline";
  if (view !== "timeline" && view !== "days") {
    return apiError("validation_error", "录像查询类型无效。", id, 400);
  }
  const parsedQuery = cameraRecordingQuerySchema.safeParse({
    object_id: url.searchParams.get("object_id") ?? undefined,
    start: url.searchParams.get("start"),
    end: url.searchParams.get("end"),
  });
  if (!parsedQuery.success) {
    return apiError("validation_error", "请求参数无效：需要 start 与 end（ISO 8601 时间）。", id, 400);
  }
  const { object_id: objectId, start, end } = parsedQuery.data;
  const startMs = new Date(start).getTime();
  const endMs = new Date(end).getTime();
  if (endMs < startMs) {
    return apiError("validation_error", "结束时间不能早于开始时间。", id, 400);
  }
  const maxRangeMs = view === "days" ? 31 * 24 * 60 * 60_000 : MAX_RANGE_MS;
  if (endMs - startMs > maxRangeMs) {
    return apiError("validation_error", view === "days" ? "录像日期单次最多查询 31 天。" : "查询范围过大，单次最多支持 7 天。", id, 400);
  }

  try {
    const timeline = environment.AGENT_DVR_FILEDB_PATH
      ? await getCameraRecordingTimeline(environment.AGENT_DVR_FILEDB_PATH, { objectId, startMs, endMs })
      : await getCameraRecordingTimelineFromAgentDvrEvents({ objectId, startMs, endMs });
    if (view === "days") {
      const dates = [...new Set(timeline.segments
        .filter((segment) => Date.parse(segment.start) >= startMs && Date.parse(segment.start) < endMs && Date.parse(segment.end) > Date.parse(segment.start))
        .map((segment) => new Date(Date.parse(segment.start) + 8 * 60 * 60_000).toISOString().slice(0, 10)))].sort();
      return NextResponse.json(cameraRecordingDaysSchema.parse({ object_id: objectId, dates }), { headers: { "Cache-Control": "private, no-store", "X-Request-Id": id } });
    }
    return NextResponse.json(timeline, { headers: { "Cache-Control": FAMILY_DATA_CACHE_CONTROL, "X-Request-Id": id } });
  } catch (error) {
    if (error instanceof z.ZodError) {
      // The service validates its own output before returning it -- a
      // failure here means the assembled timeline didn't match the public
      // contract, which is a server-side bug, not a bad request.
      return apiError("internal_error", "录像时间线数据格式异常。", id, 500);
    }
    return apiError("internal_error", "暂时无法读取摄像头录像索引。", id, 503);
  }
}

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    return serveCameraRecordings(request, id);
  });
}
