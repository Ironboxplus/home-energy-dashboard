import "server-only";

import { NextResponse } from "next/server";
import { cameraObservabilityResponseSchema } from "@/contracts/camera-observability";
import { parseCameraSourceFacts, parseEncoderFacts, type CameraEncoderFacts, type CameraSourceFacts } from "@/domain/camera/encoder-facts";
import { classifyTransportPath, type TransportPath } from "@/domain/camera/webrtc-stats";
import { getServerEnvironment } from "@/server/env";
import { apiError } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { cameraIceSessions, candidateTypesForConsumer, fetchStreamSnapshot, go2rtcStreamsBaseUrl, settledGo2rtcConsumerProbe, type Go2rtcStreamSnapshot } from "@/server/services/camera-go2rtc-ice";
import { fetchCameraBackendVideoStatus } from "@/server/services/camera-backend-video-status";
import type { AgentDvrObjectStatus } from "@/server/agent-dvr/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * PLAN_REF.MD §7.2 point 2 / §7.6 ②: the server-side half of "是否用了
 * ICE、是否用了 TURN", read-only, for the observability panel's side-by-side
 * comparison against the CLIENT's own webrtc-stats.ts reading.
 *
 * Consumes server/services/camera-go2rtc-ice.ts, does not reimplement it:
 * `cameraIceSessions` is the exact same process-lifetime store
 * app/api/v1/camera/signal/route.ts's resolveGo2rtcIceHeaders reads and
 * writes on every signal exchange -- this route only ever calls `.get()`
 * (which sweeps expired sessions but never mutates the one it reads) and the
 * same best-effort fetchStreamSnapshot/candidateTypesForConsumer pair
 * recordGo2rtcNewestConsumer already uses, so a GET here can never influence
 * the actual downgrade decision.
 *
 * `decision` and `observed` intentionally do not need to agree -- see the
 * contract's own doc comment. Gated behind requireCameraAccess like every
 * other camera read: candidate types and session policy describe the home
 * network's own topology, which §7.3's existing boundary already treats as
 * something an unauthorized caller must not learn.
 *
 * PLAN_CAM_NEXT.md WP-5 (team-lead review, 2026-09-11): the /api/streams
 * fetch below is now UNFILTERED (no `src` query param) rather than scoped to
 * this session's own active tier -- go2rtc's apiStreams responds with every
 * configured stream keyed by name when `src` is omitted (the exact shape
 * tests/fixtures/go2rtc-streams-real-capture.json is), so the ONE fetch this
 * route already made now also answers the "相机源" node's question (the raw
 * "cam158" passthrough stream's own facts) with zero additional round trips
 * -- team-lead's own correction of this WP's first draft, which had wrongly
 * concluded no existing layer could answer that node at all.
 */

const SESSION_ID_QUERY = "sessionId";
const STREAMS_PROBE_TIMEOUT_MS = 1_500;
const AGENT_DVR_PROBE_TIMEOUT_MS = 1_500;
// The camera's own session in go2rtc: the stream whose single producer is
// the onvif:// connection to .158. It used to be read through
// QUALITY_TO_STREAM.passthrough, back when passthrough WAS this stream; since
// 2026-09-26 passthrough is cam158_hd (picture relayed from here, plus the
// Opus sound), whose producers are loopback relays and would describe the
// relay, not the camera.
const CAMERA_SOURCE_STREAM = "cam158";

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    return serveCameraObservability(request, id);
  });
}

/**
 * Split out from GET so it can be exercised directly in tests without going
 * through requireCameraAccess -- the same shape serveCameraSignal already
 * established in app/api/v1/camera/signal/route.ts.
 */
export async function serveCameraObservability(request: Request, id: string): Promise<Response> {
  const requestUrl = new URL(request.url);
  const sessionId = requestUrl.searchParams.get(SESSION_ID_QUERY);
  if (!sessionId) {
    return apiError("validation_error", "缺少 sessionId。", id, 400);
  }

  // The signal route records its checkpoint after answering; wait for it.
  await settledGo2rtcConsumerProbe(sessionId);
  const state = cameraIceSessions.get(sessionId);

  // The live go2rtc-side probe only has something to check when a previous
  // connect() actually recorded a checkpoint (recordGo2rtcNewestConsumer,
  // called by the signal route after every successful WHEP exchange) AND an
  // upstream is configured to probe against. Both are optional in the
  // response, honestly -- `probed: false` is a fact ("nothing has completed
  // a connection on this session yet, or go2rtc is not deployed here"), not
  // an error.
  let observedPath: TransportPath = "unknown";
  let localCandidateType: string | null = null;
  let remoteCandidateType: string | null = null;
  let probed = false;
  // PLAN_CAM_NEXT.md WP-4/WP-5: both read from the SAME unfiltered snapshot
  // fetched below -- `null` only when that fetch never happened at all (no
  // pendingConsumer/no upstream) or returned nothing, never a second
  // /api/streams round trip of its own.
  let encoderFacts: CameraEncoderFacts | null = null;
  let cameraSourceFacts: CameraSourceFacts | null = null;

  const now = Date.now();
  const upstream = getServerEnvironment().CAMERA_SIGNAL_RUNG0_URL;
  if (state.pendingConsumer && upstream) {
    // Unfiltered -- see this file's own top comment for why. `snapshot` is
    // now a MULTI-stream map keyed by name (e.g. {cam158_1080: {...},
    // cam158: {...}}), not the single {producers, consumers} shape a
    // filtered `src=...` request would return.
    const snapshot = await fetchStreamSnapshot(go2rtcStreamsBaseUrl(upstream).toString(), STREAMS_PROBE_TIMEOUT_MS);
    // Slice out THIS session's active tier for the candidate-type probe,
    // back into the single-stream shape candidateTypesForConsumer already
    // expects -- that function's own contract is unchanged, only what this
    // route hands it is sliced differently now.
    const activeStreamSnapshot = ((snapshot as unknown as Record<string, unknown> | null)?.[state.pendingConsumer.streamSrc] as Go2rtcStreamSnapshot | undefined) ?? null;
    const candidateTypes = candidateTypesForConsumer(activeStreamSnapshot, state.pendingConsumer.consumerId);
    if (candidateTypes) {
      probed = true;
      // camera-go2rtc-ice.ts's own classifyHolePunch doc comment: {local:"",
      // remote:""} is go2rtc's zero value before ICE has selected ANY pair
      // yet, not a real candidate type -- folded to null here so it reads as
      // "unknown" (nothing selected) rather than being misclassified as
      // "direct" by two empty, non-"relay" strings.
      localCandidateType = candidateTypes.local || null;
      remoteCandidateType = candidateTypes.remote || null;
      // The SAME classifier the client's own webrtc-stats.ts uses (§7.6 ①'s
      // "不要写重复代码" applied across the client/server boundary too) --
      // this is what makes the panel's side-by-side comparison meaningful
      // rather than comparing two independently-invented rules.
      observedPath = classifyTransportPath(localCandidateType, remoteCandidateType);
    }
    if (snapshot) {
      // Both readers accept the unfiltered multi-stream shape directly
      // (parseEncoderFacts/parseCameraSourceFacts's own "root[streamName]"
      // lookup) -- neither needs the pre-sliced activeStreamSnapshot above.
      encoderFacts = parseEncoderFacts(snapshot, state.pendingConsumer.streamSrc, now);
      cameraSourceFacts = parseCameraSourceFacts(snapshot, CAMERA_SOURCE_STREAM, now);
    }
  }

  // PLAN_CAM_NEXT.md WP-5's "后端视频状态" node: independent of this
  // session's go2rtc/WebRTC state entirely (Agent DVR's own recording
  // pipeline runs regardless of whether any browser tab currently has a live
  // WHEP session), so this is probed unconditionally rather than gated
  // behind state.pendingConsumer like the go2rtc-side reads above.
  const backendVideoStatus: AgentDvrObjectStatus | null = await fetchCameraBackendVideoStatus(getServerEnvironment(), AGENT_DVR_PROBE_TIMEOUT_MS);

  const body = cameraObservabilityResponseSchema.parse({
    session_id: sessionId,
    decision: { policy: state.policy, manual_direct: state.manualDirect, updated_at: state.updatedAt },
    observed: {
      probed,
      transport_path: observedPath,
      local_candidate_type: localCandidateType,
      remote_candidate_type: remoteCandidateType,
      stream_src: state.pendingConsumer?.streamSrc ?? null,
      consumer_id: state.pendingConsumer?.consumerId ?? null,
    },
    encoder: encoderFacts ? {
      sample_at: encoderFacts.sampleAt,
      stream_name: encoderFacts.streamName,
      codec: encoderFacts.codec,
      requested_bitrate_bps: encoderFacts.requestedBitrateBps,
      access_units: encoderFacts.accessUnits,
      bytes: encoderFacts.bytes,
      input_packets: encoderFacts.inputPackets,
      decoded_frames: encoderFacts.decodedFrames,
      dropped_packets: encoderFacts.droppedPackets,
    } : null,
    camera_source: cameraSourceFacts ? {
      sample_at: cameraSourceFacts.sampleAt,
      stream_name: cameraSourceFacts.streamName,
      codec: cameraSourceFacts.codec,
      video_packets: cameraSourceFacts.videoPackets,
      video_bytes: cameraSourceFacts.videoBytes,
    } : null,
    backend_video: backendVideoStatus,
    sampled_at: new Date(now).toISOString(),
  });

  return NextResponse.json(body, { status: 200, headers: { "Cache-Control": "no-store", "X-Request-Id": id } });
}
