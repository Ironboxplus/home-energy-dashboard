import "server-only";

import { NextResponse } from "next/server";
import { getServerEnvironment } from "@/server/env";
import { apiError } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { resolveGo2rtcIceHeaders } from "@/server/services/camera-go2rtc-ice";
import { cameraWhepResources, WHEP_RESOURCE_PATH_PREFIX } from "@/server/services/camera-whep-resources";
import {
  getJellyfinConfig,
  JellyfinClient,
  JellyfinUnavailableError,
  trickplaySheetCount,
  trickplayTileRelativePath,
  type JellyfinCatalogItem,
} from "@/server/opera/jellyfin-client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Signalling for the 戏曲 demo's one-PeerConnection-per-page data session
 * (PLAN_GO2RTC_DATA.md §2.2/§2.5). Same go2rtc host and the same
 * `/api/datasession` upstream as camera recordings
 * (app/api/v1/camera/data/signal/route.ts) -- go2rtc's own `datasession.roots`
 * config (deploy/camera-go2rtc/go2rtc.yaml) is what actually separates
 * `opera` from `recordings`/`thumbnails`, not a second go2rtc instance or a
 * second signalling path.
 *
 * The scope covers the WHOLE catalog, not a windowed slice the way camera's
 * per-day scope is: this demo has a handful of videos (PLAN_GO2RTC_DATA.md
 * §0.2's three demo files), and a session lives for the whole `/opera` page
 * visit (poster wall + player share it), not one day.
 */

const CAMERA_SESSION_ID_HEADER = "X-Camera-Session-ID";
const MANUAL_DIRECT_HEADER = "X-Camera-Manual-Direct";
const MANUAL_RELAY_HEADER = "X-Camera-Manual-Relay";

export async function POST(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    return serveOperaSignal(request, id);
  });
}

export async function serveOperaSignal(request: Request, id: string): Promise<Response> {
  const environment = getServerEnvironment();
  const upstream = environment.CAMERA_SIGNAL_RUNG0_URL;
  if (!upstream) {
    return apiError("upstream_unavailable", "戏曲服务暂时不可用。", id, 503);
  }
  const config = getJellyfinConfig();
  if (!config) {
    return apiError("upstream_unavailable", "戏曲服务暂时不可用。", id, 503);
  }

  const offer = await request.text();
  if (offer.trim().length === 0) {
    return apiError("validation_error", "缺少 SDP offer。", id, 400);
  }

  let entries: DataSessionEntry[];
  try {
    const items = await new JellyfinClient(config).listCatalog();
    entries = buildOperaScope(items);
  } catch (error) {
    if (error instanceof JellyfinUnavailableError) return apiError("upstream_unavailable", "戏曲服务暂时不可用。", id, 502);
    throw error;
  }

  const resolvedIce = await resolveGo2rtcIceHeaders(
    request.headers.get(CAMERA_SESSION_ID_HEADER),
    request.headers.get(MANUAL_DIRECT_HEADER) === "1",
    upstream,
    request.headers.get(MANUAL_RELAY_HEADER) === "1",
  );

  const datasessionUrl = new URL("/api/datasession", upstream);
  datasessionUrl.search = "";

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(datasessionUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...resolvedIce?.headers },
      body: JSON.stringify({ offer, scope: { entries } }),
      signal: AbortSignal.timeout(environment.CAMERA_SIGNAL_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch {
    return apiError("upstream_unavailable", "戏曲服务暂时不可用。", id, 502);
  }
  if (!upstreamResponse.ok) {
    return apiError("upstream_unavailable", "戏曲服务暂时不可用。", id, 502);
  }

  const answer = await upstreamResponse.text();
  const headers: Record<string, string> = {
    "Content-Type": "application/sdp",
    "Cache-Control": "no-store",
    "X-Request-Id": id,
  };
  const upstreamLocation = upstreamResponse.headers.get("Location");
  const sessionId = request.headers.get(CAMERA_SESSION_ID_HEADER);
  if (upstreamLocation && sessionId) {
    const etag = upstreamResponse.headers.get("ETag");
    const resourceId = cameraWhepResources.register(new URL(upstreamLocation, datasessionUrl).toString(), sessionId, etag);
    headers.Location = `${WHEP_RESOURCE_PATH_PREFIX}${resourceId}`;
    if (etag) headers.ETag = etag;
  }

  return new NextResponse(answer, { status: 201, headers });
}

type DataSessionEntry = {
  key: string;
  kind: "media" | "image";
  source: "opera" | "jellyfin";
  path: string;
};

/**
 * Every catalog item's video, poster and trickplay tiles, as opaque keys.
 * `media:`/`trick:` entries point at go2rtc's `opera` filesystem root
 * (D:\opera, mirroring OPERA_JELLYFIN_LIBRARY_ROOT); `poster:` entries point
 * at go2rtc's own loopback read of Jellyfin's anonymous image endpoint
 * (`http_images.jellyfin`, go2rtc.yaml) -- this server never fetches the
 * poster bytes itself, it only names the path for go2rtc to read.
 *
 * Unpaced (no `paced`/`durationMs`): PLAN_GO2RTC_DATA.md §1.3's pacing rule
 * is paced only when a session asks for it (recordings do; opera does not),
 * so simply omitting those fields here is what keeps this VOD path
 * unthrottled, matching go2rtc's own "otherwise 不限速（戏曲）".
 */
function buildOperaScope(items: readonly JellyfinCatalogItem[]): DataSessionEntry[] {
  const entries: DataSessionEntry[] = [];
  for (const item of items) {
    if (!item.relativePath) continue;
    entries.push({ key: `media:${item.id}`, kind: "media", source: "opera", path: item.relativePath });
    entries.push({ key: `poster:${item.id}`, kind: "image", source: "jellyfin", path: `/Items/${item.id}/Images/Primary` });
    if (item.trickplay) {
      const sheetCount = trickplaySheetCount(item.trickplay);
      for (let index = 0; index < sheetCount; index += 1) {
        entries.push({
          key: `trick:${item.id}:${item.trickplay.width}:${index}`,
          kind: "image",
          source: "opera",
          path: trickplayTileRelativePath(item.relativePath, item.trickplay, index),
        });
      }
    }
  }
  return entries;
}
