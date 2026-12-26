import "server-only";

import { NextResponse } from "next/server";
import { getServerEnvironment } from "@/server/env";
import { apiError } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { resolveGo2rtcIceHeaders } from "@/server/services/camera-go2rtc-ice";
import { cameraWhepResources, WHEP_RESOURCE_PATH_PREFIX } from "@/server/services/camera-whep-resources";
import { readAgentDvrEventWindow } from "@/server/services/agent-dvr-event-index";
import { listCameraThumbnailsBetween } from "@/server/services/camera-narrative";
import { cameraDetectionScopeEntries } from "@/server/services/camera-detections";
import { fallbackVisitThumbnails } from "@/domain/camera/visit-thumbnail-fallback";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Signalling for a camera-recording data session (PLAN_GO2RTC_DATA.md §2.2):
 * one PeerConnection, opened once per expanded timeline day, that serves
 * every recording and thumbnail frame for that day over go2rtc's
 * `opra-control`/`opra-media`/`opra-image` DataChannels -- the long-poll
 * `camera-media-agent` this replaces is retired outright, not kept as a
 * fallback.
 *
 * Shape mirrors app/api/v1/camera/signal/route.ts closely (same access gate,
 * same `.11` address never reaching the browser, same X-Camera-Session-ID-keyed
 * ICE downgrade ladder, same opaque WHEP resource forwarding for trickle/
 * DELETE) because it rides the exact same frp/go2rtc path that route already
 * proved works from outside the house -- the only thing new here is WHAT this
 * server tells go2rtc it may serve (the `scope`), never HOW the two hosts
 * talk to each other.
 *
 * `.88` builds the scope, not go2rtc: this route already reads Agent DVR's
 * events (the SAME fetchAgentDvrEventsOverlapping pagination tier 2's own
 * resolver uses, camera-playback-resolver.ts) and this database's own
 * thumbnail filenames (camera-narrative.ts) for the live preview and
 * recordings list already. go2rtc never sees fileDB.db3, never sees a
 * credential, and is handed opaque keys plus the on-disk filename each one
 * maps to -- the browser only ever sees the keys (PLAN_GO2RTC_DATA.md
 * §0.3①).
 */

const CAMERA_SESSION_ID_HEADER = "X-Camera-Session-ID";
const CAMERA_PEER_GENERATION_HEADER = "X-Camera-Peer-Generation";
const GO2RTC_SESSION_ID_HEADER = "X-Go2rtc-Session-Id";
const GO2RTC_PEER_GENERATION_HEADER = "X-Go2rtc-Peer-Generation";
const MANUAL_DIRECT_HEADER = "X-Camera-Manual-Direct";
const MANUAL_RELAY_HEADER = "X-Camera-Manual-Relay";

function parsePositiveGeneration(raw: string | null): string | null {
  const trimmed = raw?.trim() ?? "";
  return /^[1-9]\d{0,18}$/.test(trimmed) ? trimmed : null;
}

// 26h, not 24h: a "day" window as the timeline draws it can run a little past
// midnight both ways once forwardMs/backward tolerances are folded in
// (camera-playback-selection.ts); this is a sanity ceiling against a
// malformed/hostile window, not the timeline's own boundary.
const MAX_WINDOW_MS = 26 * 60 * 60 * 1000;
const MAX_OFFER_BYTES = 256 * 1024;
const MAX_SCOPE_ENTRIES = 4000;

export async function POST(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    return serveCameraDataSignal(request, id);
  });
}

export async function serveCameraDataSignal(request: Request, id: string): Promise<Response> {
  const environment = getServerEnvironment();
  const requestUrl = new URL(request.url);

  const objectId = Number(requestUrl.searchParams.get("object_id") ?? "2");
  const startIso = requestUrl.searchParams.get("start");
  const endIso = requestUrl.searchParams.get("end");
  if (!Number.isInteger(objectId) || objectId <= 0 || !startIso || !endIso) {
    return apiError("validation_error", "缺少 object_id/start/end。", id, 400);
  }
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs || endMs - startMs > MAX_WINDOW_MS) {
    return apiError("validation_error", "时间窗口无效。", id, 400);
  }

  const upstream = environment.CAMERA_SIGNAL_RUNG0_URL;
  if (!upstream) {
    return apiError("upstream_unavailable", "摄像头暂时不可用。", id, 503);
  }

  const contentLength = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > MAX_OFFER_BYTES) {
    return apiError("validation_error", "SDP offer 过大。", id, 413);
  }

  const offer = await request.text();
  if (Buffer.byteLength(offer, "utf8") > MAX_OFFER_BYTES) {
    return apiError("validation_error", "SDP offer 过大。", id, 413);
  }
  if (offer.trim().length === 0) {
    return apiError("validation_error", "缺少 SDP offer。", id, 400);
  }

  let entries: DataSessionEntry[];
  try {
    entries = await buildScope(objectId, startMs, endMs);
  } catch {
    // Agent DVR unreachable, or its own pagination gave up -- same "unknown
    // upstream" answer the live path gives when `.11` cannot be reached at
    // all, never the private detail of which call failed.
    return apiError("upstream_unavailable", "摄像头暂时不可用。", id, 502);
  }

  if (request.signal.aborted) {
    return apiError("upstream_unavailable", "连接已取消。", id, 499);
  }

  const sessionId = request.headers.get(CAMERA_SESSION_ID_HEADER)?.trim() || null;
  const peerGeneration = parsePositiveGeneration(request.headers.get(CAMERA_PEER_GENERATION_HEADER));
  const resolvedIce = await resolveGo2rtcIceHeaders(
    sessionId,
    request.headers.get(MANUAL_DIRECT_HEADER) === "1",
    upstream,
    request.headers.get(MANUAL_RELAY_HEADER) === "1",
    { consumePending: false },
  );

  if (request.signal.aborted) {
    return apiError("upstream_unavailable", "连接已取消。", id, 499);
  }

  const datasessionUrl = new URL("/api/datasession", upstream);
  datasessionUrl.search = "";

  const upstreamHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    ...resolvedIce?.headers,
  };
  // Namespace data-session client ids under "data:" so a data session sharing
  // X-Camera-Session-ID with a live WHEP preview never evicts the live video
  // resource in go2rtc's shared whepByClient map.
  if (sessionId) {
    upstreamHeaders[GO2RTC_SESSION_ID_HEADER] = `data:${sessionId}`;
  }
  if (peerGeneration) {
    upstreamHeaders[GO2RTC_PEER_GENERATION_HEADER] = peerGeneration;
  }

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(datasessionUrl, {
      method: "POST",
      headers: upstreamHeaders,
      body: JSON.stringify({ offer, scope: { entries } }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(environment.CAMERA_SIGNAL_TIMEOUT_MS)]),
      cache: "no-store",
    });
  } catch {
    return apiError("upstream_unavailable", "摄像头暂时不可用。", id, 502);
  }

  if (!upstreamResponse.ok) {
    await upstreamResponse.body?.cancel().catch(() => undefined);
    return apiError("upstream_unavailable", "摄像头暂时不可用。", id, 502);
  }

  const answer = await upstreamResponse.text();
  const upstreamLocation = upstreamResponse.headers.get("Location");

  if (request.signal.aborted) {
    if (upstreamLocation) {
      const cleanupHeaders: Record<string, string> = {};
      const etag = upstreamResponse.headers.get("ETag");
      if (etag) cleanupHeaders["If-Match"] = etag;
      void fetch(new URL(upstreamLocation, datasessionUrl), {
        method: "DELETE",
        headers: cleanupHeaders,
        signal: AbortSignal.timeout(Math.min(2_000, environment.CAMERA_SIGNAL_TIMEOUT_MS)),
        cache: "no-store",
      })
        .then((res) => res.body?.cancel())
        .catch(() => undefined);
    }
    return apiError("upstream_unavailable", "连接已取消。", id, 499);
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/sdp",
    "Cache-Control": "no-store",
    "X-Request-Id": id,
  };
  // Same opaque-resource substitution as the live path: upstream's Location
  // names an address on `.11`, which the browser must never see.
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
  source: "recordings" | "thumbnails";
  path: string;
  startMs?: number;
  durationMs?: number;
  paced?: boolean;
};

/**
 * The scope for one (object_id, [start, end)) window: every recorded segment
 * Agent DVR reports overlapping it, plus a frame for every visit -- the
 * described one this database has, else Agent DVR's own frame of the visit's
 * first segment (visit-thumbnail-fallback.ts), so a visit has a picture as
 * soon as it is recorded, not only once a model has described it. Keys are
 * minted here, never on go2rtc's side, and are the ONLY thing the browser
 * (and go2rtc's own DataChannel wire) ever sees -- `path`/`source` stay in
 * this request body, read once by go2rtc's own scope validation
 * (apps/go2rtc/internal/datasession) and never echoed back.
 */
async function buildScope(objectId: number, startMs: number, endMs: number): Promise<DataSessionEntry[]> {
  // Shared in-process event index (the recordings route reads the same one), so
  // opening a day right after the timeline load does not page Agent DVR again.
  const events = (await readAgentDvrEventWindow(objectId, startMs, endMs)).rows
    .filter((event) => event.sizeBytes > 0 && event.startMs >= startMs && event.startMs < endMs);
  const recordingEntries: DataSessionEntry[] = events
    .map((event) => ({
      key: `rec:${new Date(event.startMs).toISOString()}`,
      kind: "media",
      source: "recordings",
      path: event.filename,
      startMs: event.startMs,
      durationMs: Math.round(event.durationSeconds * 1000),
      paced: true,
    }));

  const thumbnails = listCameraThumbnailsBetween(objectId, new Date(startMs).toISOString(), new Date(endMs).toISOString());
  const thumbnailEntries: DataSessionEntry[] = thumbnails.map((row) => ({
    // Same normalization the browser applies to an entry's own start
    // (`new Date(entry.start).toISOString()`, camera-timeline-thumbnail.tsx)
    // so a thumbnail key minted here always matches the one the strip asks
    // MediaDataSession.image() for.
    key: `thumb:${new Date(row.eventStart).toISOString()}`,
    kind: "image",
    source: "thumbnails",
    path: row.thumbnailFilename,
  }));

  const describedStarts = new Set(thumbnails.map((row) => new Date(row.eventStart).getTime()));
  const segments = events.map((event) => ({ start: event.startMs, end: event.startMs + event.durationSeconds * 1000, filename: event.filename }));
  const fallbackEntries: DataSessionEntry[] = fallbackVisitThumbnails(segments, describedStarts).map((fallback) => ({
    key: `thumb:${new Date(fallback.start).toISOString()}`,
    kind: "image",
    source: "recordings",
    path: fallback.path,
  }));

  // The yellow mark's frame (PLAN_CAM_YOLO.md §5.2): a frame `.11`'s YOLO wrote
  // into the thumbnails directory, keyed by the mark's instant. Only the key
  // reaches the browser; the file name stays in this request body.
  const markEntries: DataSessionEntry[] = cameraDetectionScopeEntries(objectId, startMs, endMs);

  const combined = [...recordingEntries, ...thumbnailEntries, ...fallbackEntries, ...markEntries];
  const seenKeys = new Set<string>();
  const deduped: DataSessionEntry[] = [];
  for (const entry of combined) {
    if (seenKeys.has(entry.key)) continue;
    seenKeys.add(entry.key);
    deduped.push(entry);
    if (deduped.length >= MAX_SCOPE_ENTRIES) break;
  }
  return deduped;
}
