import { z } from "zod";

/**
 * Public contract for GET /api/v1/camera/observability (PLAN_REF.MD §7.2
 * point 2 / §7.6 ②): the SERVER-side half of "是否用了 ICE、是否用了 TURN".
 *
 * Two independently-sourced facts, kept as two objects rather than merged
 * into one, because they answer two different questions and can legitimately
 * disagree (§7.6 ②'s own point -- a disagreement is a high-value debug
 * signal, not a bug in this contract):
 *
 *  - `decision`: what server/services/camera-go2rtc-ice.ts's in-memory
 *    CameraIceSessionStore has DECIDED for this X-Camera-Session-ID --
 *    "all" (hole-punch first) or "relay" (downgraded, sticky for the rest of
 *    this session per hard constraint 3). This is the actual policy the next
 *    signal request for this session will carry, not an inference.
 *  - `observed`: what go2rtc itself last reported for this session's newest
 *    connection (`/api/streams`'s Feedback().CandidateTypes), classified by
 *    the SAME classifyTransportPath domain/camera/webrtc-stats.ts's client
 *    side uses -- so "direct"/"relay"/"unknown" means the identical thing on
 *    both sides of this contract, and a client/server comparison is
 *    meaningful rather than comparing two independently-invented rules.
 *    `null` (not "unknown" as a string) when nothing has been probed yet for
 *    this session -- e.g. no connection has completed since the session
 *    began -- distinct from a probe that ran and could not classify either
 *    candidate (which IS "unknown").
 */

export const cameraObservabilityTransportPathSchema = z.enum(["direct", "relay", "unknown"]);

export const cameraObservabilityDecisionSchema = z.object({
  policy: z.enum(["all", "relay"]),
  manual_direct: z.boolean(),
  updated_at: z.number().int(),
});

export const cameraObservabilityObservedSchema = z.object({
  probed: z.boolean(),
  transport_path: cameraObservabilityTransportPathSchema,
  local_candidate_type: z.string().nullable(),
  remote_candidate_type: z.string().nullable(),
  stream_src: z.string().nullable(),
  consumer_id: z.number().int().nullable(),
});

/**
 * PLAN_CAM_NEXT.md WP-4: encoder facts read out of the SAME /api/streams
 * snapshot `observed` above already probes -- domain/camera/encoder-facts.ts's
 * parseEncoderFacts is the only place that reads this JSON shape; this
 * schema just gives its CameraEncoderFacts output a wire (snake_case) shape.
 * Every numeric field is nullable, matching that module's own "缺失即 null，
 * 不补 0" contract -- e.g. `input_packets`/`decoded_frames`/`dropped_packets`
 * are legitimately null on every binary `.11` runs today (WP-4 fact 3).
 */
export const cameraEncoderFactsSchema = z.object({
  sample_at: z.number().int(),
  stream_name: z.string(),
  codec: z.string().nullable(),
  requested_bitrate_bps: z.number().nullable(),
  access_units: z.number().nullable(),
  bytes: z.number().nullable(),
  input_packets: z.number().nullable(),
  decoded_frames: z.number().nullable(),
  dropped_packets: z.number().nullable(),
});

/**
 * PLAN_CAM_NEXT.md WP-5's "相机源" node (team-lead review, 2026-09-11): the
 * RAW passthrough stream's own facts (domain/camera/encoder-facts.ts's
 * parseCameraSourceFacts), read from the SAME /api/streams snapshot
 * `encoder` above already reads -- see route.ts's own comment on why that
 * fetch is now unfiltered. `null` exactly when `observed.probed` is false
 * (nothing has been fetched at all this poll), matching `encoder`'s own
 * nullability contract.
 */
export const cameraSourceFactsSchema = z.object({
  sample_at: z.number().int(),
  stream_name: z.string(),
  codec: z.string().nullable(),
  video_packets: z.number().nullable(),
  video_bytes: z.number().nullable(),
});

/**
 * PLAN_CAM_NEXT.md WP-5's "后端视频状态" node (team-lead review,
 * 2026-09-11): the whitelisted subset of Agent DVR's `/q/getObjects`
 * response (server/agent-dvr/client.ts's AgentDvrObjectStatus) -- every
 * field here is a real, currently-reported device status, never a
 * `fn`/`filename` or any of the other fields that endpoint's real response
 * also carries (see AgentDvrObjectStatus's own doc comment for the full real
 * shape this was measured against). `null` when Agent DVR is unconfigured,
 * unreachable, or the matched device is missing a whitelisted field --
 * server/services/camera-backend-video-status.ts's own
 * fetchCameraBackendVideoStatus collapses every one of those cases to `null`
 * already.
 */
export const cameraBackendVideoStatusSchema = z.object({
  connected: z.boolean(),
  online: z.boolean(),
  recording: z.boolean(),
  detected: z.boolean(),
  width: z.number(),
  height: z.number(),
});

export const cameraObservabilityResponseSchema = z.object({
  session_id: z.string(),
  decision: cameraObservabilityDecisionSchema,
  observed: cameraObservabilityObservedSchema,
  /** `null` exactly when `observed.probed` is false (or `observed` has no
   * pendingConsumer/upstream at all) -- there is nothing to have read encoder
   * facts out of. Kept as its own field rather than folded into `observed`
   * because the two are read from different parts of the same snapshot
   * (consumer feedback vs. producer stats) and can legitimately go stale at
   * different times, the same "two independently-sourced facts, kept
   * separate" reasoning `decision`/`observed` already follow. */
  encoder: cameraEncoderFactsSchema.nullable(),
  camera_source: cameraSourceFactsSchema.nullable(),
  backend_video: cameraBackendVideoStatusSchema.nullable(),
  sampled_at: z.string(),
}).strict();

export type CameraObservabilityResponse = z.infer<typeof cameraObservabilityResponseSchema>;
