import "server-only";

import { NextResponse } from "next/server";
import { operaProgressRequestSchema } from "@/contracts/opera";
import { apiError } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { getJellyfinConfig, JellyfinClient, JellyfinUnavailableError } from "@/server/opera/jellyfin-client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Playback progress for the 戏曲 demo (PLAN_GO2RTC_DATA.md §2.5): stores the
 * position as the configured Jellyfin user's resume point, so its library
 * remembers where a viewer left off, the same "continue watching" state
 * GET /api/v1/opera/catalog reads back. Accepts a plain-text body too (no
 * Content-Type check) because the player's own pagehide handler reports via
 * `navigator.sendBeacon`, which cannot set a custom Content-Type -- the
 * access gate below is what actually authorizes this request, not the
 * header.
 */
export async function POST(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    return serveOperaProgress(request, id);
  });
}

export async function serveOperaProgress(request: Request, id: string): Promise<Response> {
  const config = getJellyfinConfig();
  if (!config) {
    return apiError("upstream_unavailable", "戏曲服务暂时不可用。", id, 503);
  }

  let parsed;
  try {
    parsed = operaProgressRequestSchema.parse(await request.json());
  } catch {
    return apiError("validation_error", "请求格式不正确。", id, 400);
  }

  try {
    // Every event only moves the resume point; see JellyfinClient.savePosition
    // for why this is not Jellyfin's own start/progress/stopped reporting.
    await new JellyfinClient(config).savePosition(parsed.itemId, parsed.positionSeconds);
  } catch (error) {
    if (error instanceof JellyfinUnavailableError) return apiError("upstream_unavailable", "戏曲服务暂时不可用。", id, 503);
    throw error;
  }

  return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
