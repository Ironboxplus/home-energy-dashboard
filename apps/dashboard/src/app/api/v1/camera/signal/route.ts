import "server-only";

import { NextResponse } from "next/server";
import { DEFAULT_QUALITY, QUALITY_TO_STREAM } from "@/domain/camera/go2rtc-quality-streams";
import { getServerEnvironment } from "@/server/env";
import { apiError } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { recordGo2rtcNewestConsumer, resolveGo2rtcIceHeaders } from "@/server/services/camera-go2rtc-ice";
import { cameraWhepResources, WHEP_RESOURCE_PATH_PREFIX } from "@/server/services/camera-whep-resources";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Same-origin WHEP signalling (PLAN_CAMERA.md §7.2).
 *
 * The defect this exists to fix: the live preview defaulted to
 * `ws://192.168.4.100:1984` and `http://192.168.4.100:8189`, and production
 * serves from `https://home.example.com`. A ws:// or http:// request from an
 * https page is blockable mixed content -- the browser refuses it before any
 * network I/O, and the http exemption covers only localhost/127.0.0.1/::1,
 * never 192.168.x.x. That path never worked in production, and the e2e suite
 * could not catch it because it runs against an http origin.
 *
 * The fix is small because the original framing was wrong: the browser was
 * never required to reach `.11` directly. **ICE decides the media path;
 * signalling does not.** The SDP is about a kilobyte (measured: a 1042-byte
 * answer), so this server relays it and the media still goes peer-to-peer --
 * when both ends are on the home LAN, ICE picks the host candidate pair and no
 * media byte leaves the house.
 *
 * CAMERA_SIGNAL_RUNG0_URL is an frp STCP visitor bound on this host, NOT an
 * EasyTier address. An earlier version of this comment said "over the overlay
 * it already uses for everything else on `.11`", and that was the single
 * wrongest sentence in the camera package: this machine has never been a
 * member of that overlay. The URL it named resolved for a developer laptop
 * that happened to be on the overlay, and for nothing that runs in
 * production, so this route answered 502 for every real viewer while every
 * acceptance run stayed green. See deploy/camera-accept/production-signal.test.mjs,
 * which asserts this chain from outside the house rather than from a machine
 * that can shortcut it.
 *
 * That one realisation removed a public DNS name, a DNS-01 certificate, a TLS
 * sidecar on `.11`, a cross-host shared secret, and CORS relaxation -- and it
 * removed the same-subnet impersonation risk outright, because the browser no
 * longer opens a connection to any private address at all.
 *
 * Opera already does exactly this in production
 * (features/opera/player/peer-session.ts), so this is the proven shape here,
 * not a new one.
 *
 * PLAN_CAMERA_DELIVERY.md §6 lists this file (along with camera-ice.ts and
 * turn-rest.ts) under 不改动 -- that list was scoped to tier-0 delivery,
 * before go2rtc's per-request ICE headers existed. PLAN_GO2RTC.md §7.2 (user
 * hard constraints 2-4) supersedes it for exactly these three files; this
 * comment is that supersession on the record rather than a silent
 * contradiction with §6.
 *
 * Per-request ICE injection (both rungs as of PLAN_GO2RTC.md §7.1① --
 * originally rung 0 only, back when rung 1 was camd and understood none of
 * this; §7.1②/§7.2 rows 2-4, apps/go2rtc/internal/webrtc/ice_request.go):
 * go2rtc's own `ice_servers` config stays `[]` forever (nothing baked into
 * `.11`'s go2rtc.yaml, no long-term credential stored there at all) -- every
 * connection instead carries `X-Go2rtc-Ice-Servers` /
 * `X-Go2rtc-Ice-Transport-Policy`, decided per request by
 * server/services/camera-go2rtc-ice.ts's resolveGo2rtcIceHeaders, which owns
 * the pure decision functions. Hole-punch is tried first, always (a STUN entry,
 * policy "all"); a downgrade to COTURN only happens after a real connection
 * attempt is observed to have failed to select any ICE candidate pair at
 * all (go2rtc's own Conn.Feedback().CandidateTypes, read back from
 * `/api/streams`), and only for the rest of that same browser tab's session
 * (X-Camera-Session-ID) -- never persisted, never toggle-able, and never
 * applied at all once the tab has told this route it manually chose direct
 * (X-Camera-Manual-Direct). See camera-go2rtc-ice.ts's top-of-file doc
 * comment for the full division of responsibility between this route and
 * go2rtc. The decision logic itself is rung-agnostic (keyed only on
 * X-Camera-Session-ID and whatever `upstream` this request resolved to) --
 * rung 0 and rung 1 now happening to be the same go2rtc instance introduces
 * no shared mutable state beyond that per-session map, which already existed
 * before rung 1 could reach it.
 */

const RUNG_QUERY = "rung";
const QUALITY_QUERY = "quality";

// X-Camera-Session-ID is live-whep-session.ts's existing per-tab,
// reconnect-stable id (already sent unconditionally on every negotiate()
// call, for both rungs, before this task) -- reused as the ICE session key
// rather than minting a second one, since a fresh tab getting a fresh
// hole-punch-first session is exactly the behaviour constraint 3 wants.
const CAMERA_SESSION_ID_HEADER = "X-Camera-Session-ID";
const CAMERA_PEER_GENERATION_HEADER = "X-Camera-Peer-Generation";
const GO2RTC_SESSION_ID_HEADER = "X-Go2rtc-Session-Id";
const GO2RTC_PEER_GENERATION_HEADER = "X-Go2rtc-Peer-Generation";
// X-Camera-Manual-Direct / X-Camera-Manual-Relay: the live preview's 连接线路
// control (只走直连 / 只走中转, 2026-09-26). Direct: never auto-downgrade
// (constraint 4). Relay: start on COTURN for this session
// (camera-go2rtc-ice.ts applyManualRelaySignal).
const MANUAL_DIRECT_HEADER = "X-Camera-Manual-Direct";
const MANUAL_RELAY_HEADER = "X-Camera-Manual-Relay";
const MAX_OFFER_BYTES = 256 * 1024;

function parsePositiveGeneration(raw: string | null): string | null {
  const trimmed = raw?.trim() ?? "";
  return /^[1-9]\d{0,18}$/.test(trimmed) ? trimmed : null;
}

// QUALITY_TO_STREAM / DEFAULT_QUALITY moved to
// domain/camera/go2rtc-quality-streams.ts (task #18) so a CI check and a
// deploy-time preflight script can import the real map instead of each
// keeping their own hand-typed copy of these four names -- see that file's
// top-of-file comment for the full reasoning and PLAN_GO2RTC.md §9 for the
// incident it exists to prevent.

export async function POST(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();

    // §7.3's single check point. Before anything else, and before any
    // upstream is contacted: an unauthorized caller must not be able to make
    // this server open a connection on their behalf, nor learn from the
    // response whether the camera is deployed.
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;

    return serveCameraSignal(request, id);
  });
}

/**
 * The signalling logic proper, split out from POST so it can be exercised
 * directly in tests without going through requireCameraAccess -- the same
 * shape camera-recordings-route.test.ts already established for
 * serveCameraRecordings; that gate's own coverage lives in
 * tests/integration/server-boundaries.test.ts, not duplicated here.
 */
export async function serveCameraSignal(request: Request, id: string): Promise<Response> {
  const environment = getServerEnvironment();
  const requestUrl = new URL(request.url);
  const rung = requestUrl.searchParams.get(RUNG_QUERY) ?? "0";
  if (rung !== "0" && rung !== "1") {
    return apiError("validation_error", "rung 只能是 0 或 1。", id, 400);
  }

  let upstream = rung === "1" ? environment.CAMERA_SIGNAL_RUNG1_URL : environment.CAMERA_SIGNAL_RUNG0_URL;

  // `quality` only means anything on rung 0. Rung 1 is now go2rtc's own
  // nvenc stream (PLAN_GO2RTC.md §7.1① -- camd is retired, nothing on `.11`
  // needs to listen on 8189 any more), and that stream is ONE shared
  // hardware-encoder session serving every connected viewer, not a set of
  // named variants the way rung 0's four fixed producers are -- there is no
  // second nvenc stream for a `quality` value to select between. Bitrate is
  // not this route's decision either way: WP4's own control loop
  // (apps/go2rtc/internal/nvenc's bitrate dead-band + IDR limiter) already
  // reacts to go2rtc's per-viewer REMB/GCC feedback and arbitrates across
  // concurrent viewers on that one encoder (CollectEstimates taking the
  // min) -- the same "not this layer's job" conclusion camd's own GCC used
  // to justify, just for a different reason now that camd is gone. A
  // `quality` alongside rung=1 is silently ignored here rather than
  // rejected, same as before: the caller isn't wrong, this rung was just
  // never asked to look at it. Validated unconditionally (even when
  // `upstream` below turns out to be unconfigured) so an invalid value 400s
  // the same way an invalid `rung` already does, rather than depending on
  // which environment happens to have go2rtc deployed.
  let mappedStream: string | undefined;
  if (rung === "0") {
    const requestedQuality = requestUrl.searchParams.get(QUALITY_QUERY) ?? DEFAULT_QUALITY;
    mappedStream = QUALITY_TO_STREAM[requestedQuality];
    if (!mappedStream) {
      return apiError("validation_error", "quality 只能是 480 / 720 / 1080 / passthrough 之一。", id, 400);
    }
    if (upstream) {
      // Never string concatenation: CAMERA_SIGNAL_RUNG0_URL already carries
      // its own `?src=cam158` (ENV.md's go2rtc section), and
      // URL.searchParams.set replaces that key rather than appending a
      // second one, so the request line handed to fetch() below is always
      // well-formed no matter what the configured base URL already
      // contains.
      const rewritten = new URL(upstream);
      rewritten.searchParams.set("src", mappedStream);
      upstream = rewritten.toString();
    }
  } else if (upstream) {
    // Rung 1's stream name is fixed at deploy time by CAMERA_SIGNAL_RUNG1_URL
    // itself (its own `?src=cam158_nvenc` or whatever a given deployment
    // names it) -- there is no client input to map, so this reads the name
    // back off the configured URL instead. Used below only for the /api/
    // streams correlation (recordNewestConsumer); the WHEP POST itself uses
    // `upstream` unchanged either way.
    mappedStream = new URL(upstream).searchParams.get("src") ?? undefined;
  }

  if (!upstream) {
    // §7.2's third case: the camera service is not deployed here. Distinct
    // from 401 on purpose -- "等待授权" and "摄像头暂时不可用" send the
    // viewer to two different places, and collapsing them is what produced
    // the old guessed Wi-Fi message.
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

  // ICE injection now applies to both rungs. rung 1 used to be camd, which
  // understood none of these headers -- that premise is exactly what
  // PLAN_GO2RTC.md §7.1① falsifies: rung 1 is go2rtc's own nvenc stream now,
  // reachable through the identical `X-Go2rtc-Ice-Servers` /
  // `X-Go2rtc-Ice-Transport-Policy` mechanism as rung 0. Leaving this gated
  // to rung 0 would silently starve rung 1 of any STUN/TURN config -- per
  // §3.1.0 that means host candidates only, i.e. reproducing the exact
  // 2026-09-09 unreachable-from-outside failure this whole mechanism exists
  // to prevent, just on the other rung. resolveIceHeaders itself already
  // no-ops (returns null) when the caller sent no X-Camera-Session-ID, so
  // there is nothing rung-specific left to gate here.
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
  );

  if (request.signal.aborted) {
    return apiError("upstream_unavailable", "连接已取消。", id, 499);
  }

  const upstreamHeaders: Record<string, string> = {
    "Content-Type": "application/sdp",
    ...resolvedIce?.headers,
  };
  if (sessionId) {
    upstreamHeaders[GO2RTC_SESSION_ID_HEADER] = sessionId;
  }
  if (peerGeneration) {
    upstreamHeaders[GO2RTC_PEER_GENERATION_HEADER] = peerGeneration;
  }

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(upstream, {
      method: "POST",
      headers: upstreamHeaders,
      body: offer,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(environment.CAMERA_SIGNAL_TIMEOUT_MS)]),
      cache: "no-store",
    });
  } catch {
    // Never surfaces the upstream error text: it would carry `.11`'s
    // address, which the browser has no business learning -- the same
    // boundary the snapshot route already keeps.
    return apiError("upstream_unavailable", "摄像头暂时不可用。", id, 502);
  }

  if (!upstreamResponse.ok) {
    await upstreamResponse.body?.cancel().catch(() => undefined);
    return apiError("upstream_unavailable", "摄像头暂时不可用。", id, 502);
  }

  const answer = await upstreamResponse.text();
  const upstreamLocation = upstreamResponse.headers.get("Location");

  // If the client disconnected right as go2rtc finished answering, do not
  // record a pendingConsumer (which could falsely trigger relay downgrade) or
  // register a WHEP resource, and best-effort DELETE the upstream resource so
  // go2rtc releases the consumer immediately.
  if (request.signal.aborted) {
    if (upstreamLocation) {
      const cleanupHeaders: Record<string, string> = {};
      const etag = upstreamResponse.headers.get("ETag");
      if (etag) cleanupHeaders["If-Match"] = etag;
      void fetch(new URL(upstreamLocation, upstream), {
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

  // Best-effort, after the fact: record which consumer this connection
  // became, so the NEXT request for this same session can look up what
  // candidate pair it actually settled on.
  if (resolvedIce && mappedStream) void recordGo2rtcNewestConsumer(resolvedIce.sessionId, upstream, mappedStream);

  const headers: Record<string, string> = {
    "Content-Type": "application/sdp",
    "Cache-Control": "no-store",
    "X-Request-Id": id,
  };
  // PLAN_CAM_ICE_TRICKLE: upstream's own Location names an address on `.11`,
  // which the browser must never see -- so it is kept here and the browser
  // gets an opaque same-origin one in its place, usable only by the session
  // that created it (camera-whep-resources.ts). Without a session id there is
  // nobody to bind it to, and nothing is offered; the viewer then simply
  // sends no trickle, which costs speed, not the connection.
  if (upstreamLocation && sessionId) {
    const etag = upstreamResponse.headers.get("ETag");
    const resourceId = cameraWhepResources.register(new URL(upstreamLocation, upstream).toString(), sessionId, etag);
    headers.Location = `${WHEP_RESOURCE_PATH_PREFIX}${resourceId}`;
    if (etag) headers.ETag = etag;
  }

  return new NextResponse(answer, { status: 201, headers });
}

// resolveIceHeaders/recordNewestConsumer moved to services/camera-go2rtc-ice.ts
// as resolveGo2rtcIceHeaders/recordGo2rtcNewestConsumer (unchanged in
// behaviour), so camera/playback/encoded's own signal route (tier 2,
// PLAN_GO2RTC.md §7.3.3) can share the identical downgrade-ladder decision
// against the same go2rtc host rather than a second copy of it.
