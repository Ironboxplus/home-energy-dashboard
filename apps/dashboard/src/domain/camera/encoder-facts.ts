// PLAN_CAM_NEXT.md WP-4: encoder facts for the camera detail view's "编码器
// 健康" line, parsed straight out of go2rtc's own /api/streams JSON -- the
// SAME upstream response app/api/v1/camera/observability/route.ts already
// fetches once via server/services/camera-go2rtc-ice.ts's fetchStreamSnapshot
// / streamsApiUrl for the ICE candidate-type probe (§1 layering: "已有的层，
// 一律复用，不许写第二份"). This module reads a SECOND set of facts out of
// that SAME already-fetched JSON body -- it never triggers a second HTTP
// round trip on its own.
//
// Every field name below is copied verbatim from the real Go struct that
// produces it (apps/go2rtc/pkg/nvenc/source.go's Stats,
// apps/go2rtc/pkg/core/connection.go's Connection), not guessed, and
// cross-checked against a REAL production capture
// (tests/fixtures/go2rtc-streams-real-capture.json, `cam158_720`, pulled live
// off `.11` 2026-09-10). Three facts that capture proved, not assumed
// (PLAN_CAM_NEXT.md WP-4's own "实抓事实" list):
//
//  1. An ACTIVE producer (one with a real consumer attached) has NO `url`
//     field at all -- Producer.MarshalJSON (pkg/nvenc/producer.go) only ever
//     emits core.Connection's id/format_name/medias/receivers/... plus
//     `stats`; `url` only appears on the config-only, not-yet-started
//     producer entry. So this file identifies which producer entry to read
//     via the CALLER-supplied stream name (the same name the caller already
//     used to fetch this JSON), never by parsing a URL that may not exist.
//  2. `medias` on an active nvenc producer is bare codec info
//     (`"video, recvonly, H264"`) -- no resolution. Resolution/framerate are
//     domain/camera/webrtc-stats.ts's job (client-side inbound-rtp), not
//     this file's -- deliberately not read here at all.
//  3. `input_packets`/`decoded_frames`/`dropped_packets` (source.go's
//     Stats struct, added 2026-09-10 for PLAN_ENCODER_REBUILD.MD BUG-7) do
//     not exist at all in the binary `.11` runs today -- the real capture's
//     `stats` object simply has no such keys. Every reader below returns
//     `null` for an absent key, never `0`: `0` would falsely claim "measured
//     zero packets" when the truth is "this binary cannot report this yet"
//     (PLAN_CAM_NEXT.md §2 hard constraint 5: "测到 0" and "没测到" are two
//     different facts).
//
// Pure: no fetch, no React, no DOM, no import from any other module in this
// repo (matching the "无（纯）" dependency the plan calls for). The go2rtc
// JSON body is treated as `unknown` and read defensively field-by-field,
// deliberately NOT sharing a type with server/services/camera-go2rtc-ice.ts's
// Go2rtcStreamSnapshot -- this file does not trust the upstream shape any
// more than webrtc-stats.ts's own readNumber trusts an RTCStats field.

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
  return typeof value === "object" && value !== null ? (value as UnknownRecord) : null;
}

function readNumber(record: UnknownRecord | null, field: string): number | null {
  if (record === null) return null;
  const value = record[field];
  return typeof value === "number" ? value : null;
}

function readString(record: UnknownRecord | null, field: string): string | null {
  if (record === null) return null;
  const value = record[field];
  return typeof value === "string" ? value : null;
}

/**
 * Finds the one producer entry to read for `streamName`. `streamSnapshot`
 * may be EITHER:
 *  - the single-stream JSON `/api/streams?src=<streamName>` already returns
 *    unwrapped (`{producers, consumers}` -- what the observability route
 *    already holds in its own `snapshot` variable, confirmed against
 *    apps/go2rtc/internal/streams/api.go's apiStreams: a GET with `src` set
 *    responds `streams[src]` directly), or
 *  - a multi-stream map keyed by name (`/api/streams` with no `src` --
 *    what tests/fixtures/go2rtc-streams-real-capture.json is, and what a
 *    domain test can hand this function straight off disk).
 * Accepting both means the exact object the route already fetched can be
 * passed straight through with zero reshaping, while a test exercises this
 * against the real multi-stream capture without pre-slicing it by hand.
 */
function findProducer(streamSnapshot: unknown, streamName: string): UnknownRecord | null {
  const root = asRecord(streamSnapshot);
  if (root === null) return null;

  const named = asRecord(root[streamName]);
  const scoped = named && Array.isArray(named.producers) ? named : root;

  const producers = scoped.producers;
  if (!Array.isArray(producers)) return null;
  // Fact 1: the ACTIVE producer is the one carrying `stats`; an idle
  // producer only has `url`. Prefer whichever entry has `stats` if more than
  // one is present; otherwise fall back to the first entry (still correctly
  // reads as "everything null" if that turns out to be the idle, url-only
  // shape -- see readCodec/parseEncoderFacts below).
  const active = producers.find((entry) => asRecord(entry)?.stats !== undefined);
  return asRecord(active) ?? asRecord(producers[0]) ?? null;
}

/**
 * Fact 2's codec reading: primarily the structured `receivers[].codec`
 * object (real capture: `{"codec_name":"h264","codec_type":"video",...}`),
 * falling back to parsing `medias`' video entry (`"video, recvonly, H264"`
 * -> `"h264"`) only if receivers is absent -- every real active-producer
 * capture has receivers, so this fallback is defensive, not the primary
 * path. Deliberately never reads `url` (fact 1).
 */
function readCodec(producer: UnknownRecord | null): string | null {
  if (producer === null) return null;

  const receivers = Array.isArray(producer.receivers) ? producer.receivers : [];
  for (const entry of receivers) {
    const receiver = asRecord(entry);
    const codec = asRecord(receiver?.codec);
    const codecType = readString(codec, "codec_type");
    const codecName = readString(codec, "codec_name");
    if (codecType === "video" && codecName) return codecName;
  }

  const medias = Array.isArray(producer.medias) ? producer.medias : [];
  for (const media of medias) {
    if (typeof media !== "string" || !media.startsWith("video")) continue;
    const parts = media.split(",").map((part) => part.trim());
    const last = parts[parts.length - 1]; // not .at(-1): Chrome 74 (荣耀 9X) lacks it
    if (last) return last.toLowerCase();
  }
  return null;
}

export type CameraEncoderFacts = {
  readonly sampleAt: number;
  /** The stream name the caller supplied (e.g. "cam158_720") -- carried
   * through rather than re-derived, since fact 1 means this file cannot
   * safely infer identity from the producer payload itself. */
  readonly streamName: string;
  readonly codec: string | null;
  readonly requestedBitrateBps: number | null;
  readonly accessUnits: number | null;
  readonly bytes: number | null;
  readonly inputPackets: number | null;
  readonly decodedFrames: number | null;
  readonly droppedPackets: number | null;
};

export function parseEncoderFacts(streamSnapshot: unknown, streamName: string, sampleAt: number): CameraEncoderFacts {
  const producer = findProducer(streamSnapshot, streamName);
  const stats = producer ? asRecord(producer.stats) : null;
  return {
    sampleAt,
    streamName,
    codec: readCodec(producer),
    requestedBitrateBps: readNumber(stats, "requested_bitrate_bps"),
    accessUnits: readNumber(stats, "access_units"),
    bytes: readNumber(stats, "bytes"),
    inputPackets: readNumber(stats, "input_packets"),
    decodedFrames: readNumber(stats, "decoded_frames"),
    droppedPackets: readNumber(stats, "dropped_packets"),
  };
}

// --- Rates: mirrors domain/camera/webrtc-stats.ts's diffWebrtcStatsSnapshots
// shape and guards exactly (same nonNegativeDelta reasoning: two samples
// spanning different producer lifetimes, or supplied out of order, are not
// comparable). ---------------------------------------------------------

export type CameraEncoderRates = {
  readonly sampleAt: number;
  readonly intervalMs: number | null;
  readonly accessUnitsPerSecond: number | null;
  /** bps, from the `bytes` counter's delta -- the encoder's actual observed output rate, distinct from requestedBitrateBps (a setpoint, not a measurement). */
  readonly bitrateBps: number | null;
  readonly inputPacketsPerSecond: number | null;
  readonly decodedFramesPerSecond: number | null;
  readonly droppedPacketsPerSecond: number | null;
};

function nonNegativeDelta(current: number | null, previous: number | null): number | null {
  if (current === null || previous === null) return null;
  const delta = current - previous;
  return delta >= 0 ? delta : null;
}

export function encoderRates(previous: CameraEncoderFacts, current: CameraEncoderFacts): CameraEncoderRates {
  const intervalMs = current.sampleAt > previous.sampleAt ? current.sampleAt - previous.sampleAt : null;

  const perSecond = (delta: number | null): number | null => {
    if (delta === null || intervalMs === null || intervalMs === 0) return null;
    return (delta * 1_000) / intervalMs;
  };
  const bpsFromBytes = (deltaBytes: number | null): number | null => {
    if (deltaBytes === null || intervalMs === null || intervalMs === 0) return null;
    return (deltaBytes * 8 * 1_000) / intervalMs;
  };

  return {
    sampleAt: current.sampleAt,
    intervalMs,
    accessUnitsPerSecond: perSecond(nonNegativeDelta(current.accessUnits, previous.accessUnits)),
    bitrateBps: bpsFromBytes(nonNegativeDelta(current.bytes, previous.bytes)),
    inputPacketsPerSecond: perSecond(nonNegativeDelta(current.inputPackets, previous.inputPackets)),
    decodedFramesPerSecond: perSecond(nonNegativeDelta(current.decodedFrames, previous.decodedFrames)),
    droppedPacketsPerSecond: perSecond(nonNegativeDelta(current.droppedPackets, previous.droppedPackets)),
  };
}

// --- §0/§10③'s three-state "编码器健康" wording ----------------------------

export type EncoderHealth = "healthy" | "degraded" | "unmeasured";

/**
 * "unmeasured" (-> elder-facing "尚无实测数据") exactly when all three
 * loss-attribution counters are absent -- the real, deployed-today shape
 * (fact 3 above: `.11` runs a binary built before these existed). "degraded"
 * once droppedPackets is a real measured positive count. Never inferred from
 * accessUnits/bytes/requestedBitrateBps alone -- those exist on the OLD
 * binary too, and treating their presence as "healthy" would make a binary
 * that cannot see loss yet default to claiming everything is fine, which is
 * the exact false-positive PLAN_CAM_NEXT.md WP-4 calls out as forbidden.
 *
 * Takes only the three fields it actually reads (not the full
 * CameraEncoderFacts) so a caller adapting a wire-shaped response (snake_case
 * fields from the API contract) does not have to fabricate placeholder
 * values for codec/bitrate/etc. just to satisfy this function's parameter
 * type.
 */
export function classifyEncoderHealth(facts: Pick<CameraEncoderFacts, "inputPackets" | "decodedFrames" | "droppedPackets">): EncoderHealth {
  if (facts.inputPackets === null && facts.decodedFrames === null && facts.droppedPackets === null) return "unmeasured";
  return (facts.droppedPackets ?? 0) > 0 ? "degraded" : "healthy";
}

export function summarizeEncoderHealthForElder(health: EncoderHealth): "画面正常" | "画面有丢失" | "尚无实测数据" {
  switch (health) {
    case "healthy": return "画面正常";
    case "degraded": return "画面有丢失";
    case "unmeasured": return "尚无实测数据";
  }
}

// --- PLAN_CAM_NEXT.md WP-5's "相机源" node (added on team-lead review,
// 2026-09-11, after the node was first scoped out for lack of an existing
// data layer -- team-lead corrected that: the raw passthrough stream, e.g.
// "cam158", is IN the same /api/streams snapshot the observability route
// already fetches for encoder facts, once that fetch stops filtering by
// `src` -- see app/api/v1/camera/observability/route.ts's own comment on
// why it now fetches unfiltered). -----------------------------------------
//
// This reads a DIFFERENT producer shape from parseEncoderFacts's own nvenc
// producers: an rtsp-format producer's `url` field is present regardless of
// whether it is actively consumed -- fact 1 at the top of this file is
// specific to pkg/nvenc.Producer's own MarshalJSON, confirmed against the
// real "cam158" entry in tests/fixtures/go2rtc-streams-real-capture.json,
// which carries a real `url` AND real nonzero receivers/bytes/packets at the
// same time. That same real entry also has NO `stats` field at all (that
// only exists on nvenc producers) -- so unlike parseEncoderFacts, there is
// no "does it have stats" signal to read here for "is the camera actually
// producing video right now". What IS real and present: the video
// receiver's own cumulative packets/bytes counters. A producer that has
// EVER received a packet is not itself proof of "online right now" (the
// counter never resets), which is why this is exposed as a RATE
// (cameraSourceRates below), diffed the same way encoderRates already is --
// a real measured zero rate is what actually means "not delivering video at
// this moment", not a cumulative count sitting above zero from hours ago.
//
// Resolution is deliberately NOT read here: the real capture's "cam158"
// entry has `medias: ["video, recvonly, H265", ...]` -- codec only, exactly
// the same resolution-is-absent fact fact 2 above already established for
// the nvenc tiers. A caller that wants a resolution reading for the picture
// currently on screen must go to webrtc-stats.ts's client-side inbound-rtp
// frameWidth/frameHeight -- fabricating one here from a configured value
// would be exactly the false "measured" claim §2 hard constraint 5 forbids.

export type CameraSourceFacts = {
  readonly sampleAt: number;
  readonly streamName: string;
  readonly codec: string | null;
  readonly videoPackets: number | null;
  readonly videoBytes: number | null;
};

function findFirstProducer(streamSnapshot: unknown, streamName: string): UnknownRecord | null {
  const root = asRecord(streamSnapshot);
  if (root === null) return null;
  const named = asRecord(root[streamName]);
  const scoped = named && Array.isArray(named.producers) ? named : root;
  const producers = scoped.producers;
  if (!Array.isArray(producers)) return null;
  // Unlike findProducer (nvenc's "prefer the one with stats"), the raw
  // passthrough stream has exactly one producer -- the real RTSP connection
  // to the physical camera -- so there is no active/idle ambiguity to
  // resolve here.
  return asRecord(producers[0]) ?? null;
}

function findVideoReceiver(producer: UnknownRecord | null): UnknownRecord | null {
  if (producer === null) return null;
  const receivers = Array.isArray(producer.receivers) ? producer.receivers : [];
  for (const entry of receivers) {
    const receiver = asRecord(entry);
    if (readString(asRecord(receiver?.codec), "codec_type") === "video") return receiver;
  }
  return null;
}

export function parseCameraSourceFacts(streamSnapshot: unknown, streamName: string, sampleAt: number): CameraSourceFacts {
  const producer = findFirstProducer(streamSnapshot, streamName);
  const videoReceiver = findVideoReceiver(producer);
  return {
    sampleAt,
    streamName,
    codec: readCodec(producer),
    videoPackets: readNumber(videoReceiver, "packets"),
    videoBytes: readNumber(videoReceiver, "bytes"),
  };
}

export type CameraSourceRates = {
  readonly sampleAt: number;
  readonly intervalMs: number | null;
  readonly videoPacketsPerSecond: number | null;
};

/** Mirrors encoderRates's own shape/guards exactly -- same nonNegativeDelta reasoning (two samples spanning a go2rtc restart, or supplied out of order, are not comparable). */
export function cameraSourceRates(previous: CameraSourceFacts, current: CameraSourceFacts): CameraSourceRates {
  const intervalMs = current.sampleAt > previous.sampleAt ? current.sampleAt - previous.sampleAt : null;
  const delta = nonNegativeDelta(current.videoPackets, previous.videoPackets);
  const videoPacketsPerSecond = delta !== null && intervalMs !== null && intervalMs > 0 ? (delta * 1_000) / intervalMs : null;
  return { sampleAt: current.sampleAt, intervalMs, videoPacketsPerSecond };
}
