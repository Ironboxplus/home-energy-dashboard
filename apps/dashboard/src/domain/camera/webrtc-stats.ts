// PLAN_REF.MD §7.5/§7.6: the browser-agnostic normalization layer over
// RTCStatsReport that every "is the camera connection healthy" surface in
// this project reads from -- the elderly-facing summary line (§0's "老人层",
// e.g. "直连"/"中转") and the debug panel's raw numbers (§0's "debug 层", e.g.
// candidateType/rtt/bitrate) are two DIFFERENT TYPES built from the same
// extracted facts here, not one type a component branches on at render time
// (§7.5 point 1: "视觉摘要和原始样本严格分开").
//
// Lives under domain/camera/ because that is where this effort started, but
// nothing here is camera-specific -- opera/player/peer-session.ts (shared by
// opera, camera live rung 0/1, and camera playback; see its own module
// comment) consumes findSelectedCandidatePair too. §7.6 ① names the reason
// explicitly: this repo already had one correct implementation of
// "which candidate pair did ICE actually select", and the user's standing
// instruction is "不要写重复代码，要把项目逻辑分层" -- so it moved here
// rather than growing a second copy for the camera panel.
//
// Every function in this file is pure: given an RTCStatsReport (or two, for
// deltas) plus a caller-supplied timestamp, return normalized data. No DOM
// access beyond the RTCStatsReport type itself, no timers, no
// RTCPeerConnection -- the caller owns polling getStats() and holding the
// previous sample, exactly the same evidence/decision split as
// rung-selection.ts and first-frame-watchdog.ts in this same directory.
//
// §7.6 ⑤ is the single most important rule in this file: A MISSING VALUE IS
// `null`, NEVER `0`. A metric an RTCStatsReport has not reported yet (session
// just started, remote report not received yet) or that a particular browser
// simply never populates (Firefox's availableOutgoingBitrate,
// currentRoundTripTime historically -- §7.6 ③) tells you NOTHING about the
// metric, not that it is zero. Defaulting a missing reading to 0 makes a
// session's opening seconds look artificially perfect ("0 bps, 0ms RTT" reads
// as healthy, not as "no data yet") and poisons any average computed across
// samples that include the gap. Every numeric field below is `number | null`
// by type, never `number`, so a future edit that "helpfully" defaults a
// missing reading to 0 fails to typecheck against callers that pattern-match
// on null.

/** §7.6 ②: what §7.2 point 2 ("是否用了 ICE、是否用了 TURN") ultimately
 * renders as. "unknown" is not a fourth kind of transport -- it means no
 * selected pair could be identified yet, e.g. mid-negotiation. */
export type TransportPath = "direct" | "relay" | "unknown";

type CandidateLike = RTCStats & { readonly candidateType?: string; readonly protocol?: string };
type CandidatePairLike = RTCStats & { readonly localCandidateId?: string; readonly remoteCandidateId?: string };

export type SelectedCandidatePair = {
  readonly pair: CandidatePairLike;
  readonly local: CandidateLike | null;
  readonly remote: CandidateLike | null;
};

/**
 * §7.6 ①: the ONE correct way to find which candidate pair ICE actually
 * selected. Extracted verbatim (same order of preference, same fields) from
 * opera/player/peer-session.ts's own working `reportSelectedCandidate`, which
 * predates this module and got this right first.
 *
 * Order of preference, per spec:
 *  1. `transport.selectedCandidatePairId` -- the standard, authoritative
 *     pointer to the pair actually carrying media.
 *  2. A `candidate-pair` stat with `nominated && state === "succeeded"` --
 *     the fallback for a `transport` stat that omits the field (older
 *     implementations) or is absent from this report altogether.
 *
 * Deliberately never reads Firefox's non-standard `candidate-pair.selected`
 * boolean, nor the deprecated `priority`/`readable`/`writable` fields --
 * PLAN_REF.MD §7.6 ① names these as traps, not alternatives worth trying.
 *
 * Returns null when no pair can be identified at all (ICE has not finished
 * negotiating, or gathering just started) -- never a best-effort guess at
 * one, because a guessed pair would make transport-path classification and
 * RTT both quietly wrong rather than honestly absent.
 */
export function findSelectedCandidatePair(report: RTCStatsReport): SelectedCandidatePair | null {
  const byId = new Map<string, RTCStats>();
  for (const stat of report.values()) byId.set(stat.id, stat);

  const transport = [...report.values()].find((stat) => stat.type === "transport") as (RTCStats & { selectedCandidatePairId?: string }) | undefined;
  const selected = (transport?.selectedCandidatePairId ? byId.get(transport.selectedCandidatePairId) : undefined)
    ?? [...report.values()].find((stat) => stat.type === "candidate-pair" && (stat as { nominated?: boolean }).nominated === true && (stat as { state?: string }).state === "succeeded");
  if (!selected) return null;

  const pair = selected as CandidatePairLike;
  const local = (pair.localCandidateId ? byId.get(pair.localCandidateId) : undefined) as CandidateLike | undefined;
  const remote = (pair.remoteCandidateId ? byId.get(pair.remoteCandidateId) : undefined) as CandidateLike | undefined;
  return { pair, local: local ?? null, remote: remote ?? null };
}

/**
 * §7.6 ①: "是否用了 TURN" derived from candidateType, reusing EXACTLY the
 * relay definition server/services/camera-go2rtc-ice.ts's classifyHolePunch
 * already uses -- that function's own doc comment: "a relay reading on
 * either side" is what counts. Reusing the same rule (not reinventing an
 * equivalent one) is what makes §7.6 ②'s side-by-side client/server
 * comparison meaningful: if the two definitions could differ, a mismatch in
 * the panel would mean nothing.
 *
 * "unknown" (not "direct") when neither side's candidateType could be read
 * at all -- a pair was never identified, or was identified but its candidate
 * rows are themselves missing from the report (seen on some partial Safari
 * captures). Silently calling that "direct" would be inventing the one
 * classification that matters most for the "did we have to use TURN"
 * question this exists to answer.
 */
export function classifyTransportPath(localCandidateType: string | null, remoteCandidateType: string | null): TransportPath {
  if (localCandidateType === null && remoteCandidateType === null) return "unknown";
  return localCandidateType === "relay" || remoteCandidateType === "relay" ? "relay" : "direct";
}

/** §10③: the only thing the elderly-facing main page may say about the transport. */
export type ElderConnectionKind = "直连" | "中转" | "连接中";

/**
 * §10③'s "老人层只出现人话形式的结论". Deliberately throws away
 * candidateType/protocol/pair id -- that IS the point (§0's "同一个事实、
 * 两种语言" split belongs in the data, not in an if-branch some component
 * re-derives at render time). Never call this from the debug panel; call
 * toRawStatsSample for that.
 */
export function summarizeTransportPathForElder(path: TransportPath): ElderConnectionKind {
  switch (path) {
    case "direct": return "直连";
    case "relay": return "中转";
    case "unknown": return "连接中";
  }
}

/**
 * §7.6 ⑦: bytesSent/bytesReceived/kind-bearing fields exist on several
 * report types with different meanings (RTP media counters vs. candidate-pair
 * transport totals), so every read here is type-gated first, exactly like
 * features/camera/components/camera-live-preview.tsx's own
 * extractInboundVideoStatsSample (`type !== "inbound-rtp"` before
 * `kind !== "video"`) -- mirrored rather than re-derived so the two files can
 * never disagree about which report is "the video one". Checks `mediaType`
 * as well as `kind` for the same reason that function does: some stacks
 * (older Safari captures observed in the wild) emit the now-legacy
 * `mediaType` alias instead of the standard `kind` field.
 */
function findVideoReport(report: RTCStatsReport, type: string): (RTCStats & Record<string, unknown>) | null {
  for (const stat of report.values()) {
    const candidate = stat as RTCStats & { kind?: string; mediaType?: string } & Record<string, unknown>;
    if (candidate.type !== type) continue;
    if (candidate.kind !== "video" && candidate.mediaType !== "video") continue;
    return candidate;
  }
  return null;
}

function readNumber(stat: Record<string, unknown> | null, field: string): number | null {
  if (stat === null) return null;
  const value = stat[field];
  return typeof value === "number" ? value : null;
}

/**
 * One RTCStatsReport's worth of normalized facts, extracted once per poll.
 * Deliberately holds only plain `number | null` counters (not the wrapped
 * WebrtcMetric below) -- this is the internal representation diffing and
 * series-keying compute against; toRawStatsSample is what turns it into the
 * debug-facing, unit/freshness-annotated shape (§7.5 point 1).
 */
export type WebrtcStatsSnapshot = {
  readonly sampleAt: number;
  /** id of the stat findSelectedCandidatePair returned, or null if none was found. §7.6 ⑥'s series keys off THIS changing, never off it being present. */
  readonly selectedPairId: string | null;
  readonly transportPath: TransportPath;
  readonly localCandidateType: string | null;
  readonly remoteCandidateType: string | null;
  /** ms, from candidate-pair.currentRoundTripTime -- the ONLY RTT source
   * this project's receive-only viewer can ever have. `remote-inbound-rtp`
   * is the SENDER's own stat (RTCP receiver reports it computes from RTCP
   * packets the far end sends back); a pure receiver never sends a media
   * track back to go2rtc, so it structurally never produces one, on any
   * browser. PLAN_REF.MD §5.2 rule 4 explicitly forbids implementing a
   * fallback to it for exactly this reason (a branch that can never be
   * taken in this project's own topology, so it can never be proven by real
   * evidence either -- see real-webrtc-stats.test.ts's own positive
   * assertion that no real capture has ever contained one). Already an
   * instantaneous reading per spec, not cumulative, so this is a direct
   * field read, not a delta. */
  readonly roundTripTimeMs: number | null;
  /** bps. candidate-pair.availableOutgoingBitrate -- MDN "Limited availability" (§7.6 ③): legally absent even in implementations that support the rest of this API. Decoration, never the primary bitrate reading (see WebrtcStatsRates for that). */
  readonly availableOutgoingBitrateBps: number | null;
  /** Cumulative bytes. inbound-rtp, kind/mediaType === "video". */
  readonly videoBytesReceived: number | null;
  /** Cumulative bytes. outbound-rtp, kind/mediaType === "video". */
  readonly videoBytesSent: number | null;
  /** Cumulative seconds. inbound-rtp.jitterBufferDelay -- NOT a current value; §7.6 ④ is why this is never shown by itself. */
  readonly jitterBufferDelay: number | null;
  /** Cumulative count. inbound-rtp.jitterBufferEmittedCount -- the denominator §7.6 ④'s ratio needs. */
  readonly jitterBufferEmittedCount: number | null;
  /** px. inbound-rtp.frameWidth/frameHeight -- PLAN_CAM_NEXT.md WP-4 fact 2:
   * the ACTUAL resolution this viewer is receiving right now, which is what
   * the detail view's "画质" line shows -- go2rtc's own producer JSON has no
   * resolution field at all once a stream is active (encoder-facts.ts's own
   * doc comment), only this client-side reading does. Already-instantaneous
   * per spec (the browser's current negotiated/received frame size), not
   * cumulative, so no delta is needed. */
  readonly frameWidth: number | null;
  readonly frameHeight: number | null;
  /** fps. inbound-rtp.framesPerSecond -- already a browser-computed
   * instantaneous rate (an EWMA per spec), unlike framesDecoded below, so
   * this is a direct reading, not something this module diffs itself. */
  readonly framesPerSecond: number | null;
  /** Cumulative count. inbound-rtp.framesDecoded -- diffed into a rate by
   * diffWebrtcStatsSnapshots below, the same cumulative-to-rate shape
   * jitterBufferEmittedCount already uses. */
  readonly framesDecoded: number | null;
};

/** §7.6 ① + ③ + ⑦, in one extraction pass. Pure: no deltas, no time comparison -- diffWebrtcStatsSnapshots is where two of these become rates. */
export function extractWebrtcStatsSnapshot(report: RTCStatsReport, sampleAt: number): WebrtcStatsSnapshot {
  const selected = findSelectedCandidatePair(report);
  const localCandidateType = selected?.local?.candidateType ?? null;
  const remoteCandidateType = selected?.remote?.candidateType ?? null;

  const pairStat = (selected?.pair ?? null) as (RTCStats & Record<string, unknown>) | null;
  const currentRoundTripTimeSec = readNumber(pairStat, "currentRoundTripTime");
  const availableOutgoingBitrateBps = readNumber(pairStat, "availableOutgoingBitrate");

  // PLAN_REF.MD §5.2 rule 4: no remote-inbound-rtp fallback -- see
  // roundTripTimeMs's own doc comment above for why this project's
  // receive-only viewer structurally never produces that report at all.
  const roundTripTimeMs = currentRoundTripTimeSec !== null ? currentRoundTripTimeSec * 1_000 : null;

  const inboundRtp = findVideoReport(report, "inbound-rtp");
  const outboundRtp = findVideoReport(report, "outbound-rtp");

  return {
    sampleAt,
    selectedPairId: selected?.pair.id ?? null,
    transportPath: classifyTransportPath(localCandidateType, remoteCandidateType),
    localCandidateType,
    remoteCandidateType,
    roundTripTimeMs,
    availableOutgoingBitrateBps,
    videoBytesReceived: readNumber(inboundRtp, "bytesReceived"),
    videoBytesSent: readNumber(outboundRtp, "bytesSent"),
    jitterBufferDelay: readNumber(inboundRtp, "jitterBufferDelay"),
    jitterBufferEmittedCount: readNumber(inboundRtp, "jitterBufferEmittedCount"),
    frameWidth: readNumber(inboundRtp, "frameWidth"),
    frameHeight: readNumber(inboundRtp, "frameHeight"),
    framesPerSecond: readNumber(inboundRtp, "framesPerSecond"),
    framesDecoded: readNumber(inboundRtp, "framesDecoded"),
  };
}

/** Rates derived from two consecutive snapshots -- everything here needs a delta, unlike WebrtcStatsSnapshot's already-instantaneous fields. */
export type WebrtcStatsRates = {
  readonly sampleAt: number;
  /** ms between the two snapshots. null when not comparable -- see nonNegativeDelta. */
  readonly intervalMs: number | null;
  /** bps, from bytesReceived deltas -- §7.6 ③'s primary bitrate, NOT availableOutgoingBitrate. */
  readonly videoReceiveBitrateBps: number | null;
  readonly videoSendBitrateBps: number | null;
  /** ms per emitted frame: §7.6 ④'s Δ jitterBufferDelay / Δ jitterBufferEmittedCount, unit-converted. null whenever the emitted-count delta is 0 -- a poll landing between emitted frames must read as "no new evidence this interval", never "0ms of buffering". */
  readonly jitterBufferDelayMsPerFrame: number | null;
  /** fps, from framesDecoded's cumulative delta -- WP-4's "browser actually decoded this many frames per second", distinct from framesPerSecond's own already-instantaneous reading (kept as a raw snapshot field, not duplicated here). */
  readonly framesDecodedPerSecond: number | null;
};

/**
 * A counter going backwards between two samples means they span two
 * different connections (a fresh RTCPeerConnection's inbound-rtp/outbound-rtp
 * objects start back at 0) or were supplied out of order -- not comparable,
 * exactly the same guard and the same reasoning as rung-selection.ts's own
 * computeIntervals ("a counter went backwards ... cannot be judged").
 */
function nonNegativeDelta(current: number | null, previous: number | null): number | null {
  if (current === null || previous === null) return null;
  const delta = current - previous;
  return delta >= 0 ? delta : null;
}

/**
 * Turns two consecutive extractWebrtcStatsSnapshot() results into rates.
 * Both must come from the SAME RTCPeerConnection's getStats() polling loop.
 *
 * Deliberately does NOT special-case an ICE re-selection between `previous`
 * and `current` (a different selectedPairId): the RTP byte and jitter-buffer
 * counters this function diffs belong to the media stream (inbound-rtp/
 * outbound-rtp), not to the candidate pair, so they do not reset just because
 * ICE picked a new transport underneath the same stream. Treating
 * re-selection as a fresh interval here would manufacture exactly the "gap in
 * the series" §7.6 ⑥ warns against. Re-selection is instead surfaced as its
 * own marked event by appendWebrtcStatsSample, alongside an uninterrupted
 * numeric series.
 */
export function diffWebrtcStatsSnapshots(previous: WebrtcStatsSnapshot, current: WebrtcStatsSnapshot): WebrtcStatsRates {
  const intervalMs = current.sampleAt > previous.sampleAt ? current.sampleAt - previous.sampleAt : null;

  const bitrateBps = (deltaBytes: number | null): number | null => {
    if (deltaBytes === null || intervalMs === null || intervalMs === 0) return null;
    return (deltaBytes * 8 * 1_000) / intervalMs;
  };

  const receivedDelta = nonNegativeDelta(current.videoBytesReceived, previous.videoBytesReceived);
  const sentDelta = nonNegativeDelta(current.videoBytesSent, previous.videoBytesSent);

  const delayDelta = nonNegativeDelta(current.jitterBufferDelay, previous.jitterBufferDelay);
  const emittedDelta = nonNegativeDelta(current.jitterBufferEmittedCount, previous.jitterBufferEmittedCount);
  const jitterBufferDelayMsPerFrame = delayDelta !== null && emittedDelta !== null && emittedDelta > 0
    ? (delayDelta / emittedDelta) * 1_000
    : null;

  const framesDecodedDelta = nonNegativeDelta(current.framesDecoded, previous.framesDecoded);
  const framesDecodedPerSecond = framesDecodedDelta !== null && intervalMs !== null && intervalMs > 0
    ? (framesDecodedDelta * 1_000) / intervalMs
    : null;

  return {
    sampleAt: current.sampleAt,
    intervalMs,
    videoReceiveBitrateBps: bitrateBps(receivedDelta),
    videoSendBitrateBps: bitrateBps(sentDelta),
    jitterBufferDelayMsPerFrame,
    framesDecodedPerSecond,
  };
}

/** §7.5 point 1's contract, applied to every individual number this module reports: value + unit + sampleAt + a freshness read, not a bare number a caller might mistake for "the browser said 0".
 *
 * "pkt/s" (PLAN_CAM_NEXT.md WP-5): the one unit domain/camera/webrtc-stats.ts
 * itself never produces -- it exists so domain/camera/media-chain.ts can wrap
 * encoder-facts.ts's CameraEncoderRates.inputPacketsPerSecond/
 * droppedPacketsPerSecond in this SAME WebrtcMetric shape rather than growing
 * a second, parallel "metric" type. WP-5's own node type is spelled
 * `metrics: WebrtcMetric[]` -- reusing this type, not duplicating it, is the
 * point; access-units/decoded-frames rates reuse "fps" (an access unit is one
 * encoded frame's NAL units, and NVDEC's decoded_frames counter is literally
 * a frame count, so both are already "frames per second" in the sense this
 * unit already means here). */
export type WebrtcMetric = {
  readonly value: number | null;
  readonly unit: "bps" | "ms" | "px" | "fps" | "pkt/s";
  readonly sampleAt: number;
  /** "measured": this sample's RTCStatsReport (or the pair of samples, for a rate) produced a usable number. "unavailable": no reading this sample -- never a stale copy of the last known number, never 0. Matches §7.6 ⑤. */
  readonly freshness: "measured" | "unavailable";
};

/** Exported (PLAN_CAM_NEXT.md WP-5) so domain/camera/media-chain.ts builds
 * its own WebrtcMetric values the SAME way toRawStatsSample below does,
 * rather than re-implementing the two-line freshness rule a second time. */
export function metric(value: number | null, unit: WebrtcMetric["unit"], sampleAt: number): WebrtcMetric {
  return { value, unit, sampleAt, freshness: value === null ? "unavailable" : "measured" };
}

/**
 * The debug-facing "原始样本" (§7.5 point 1) -- every number wrapped as a
 * WebrtcMetric, every categorical fact left as-is. `rates` is null when this
 * is the first sample of a series (nothing to diff against yet); its
 * absence still produces a fully-formed WebrtcRawStatsSample with every
 * rate-derived metric reading "unavailable", never a partial object.
 */
export type WebrtcRawStatsSample = {
  readonly sampleAt: number;
  readonly transportPath: TransportPath;
  readonly localCandidateType: string | null;
  readonly remoteCandidateType: string | null;
  readonly roundTripTime: WebrtcMetric;
  readonly availableOutgoingBitrate: WebrtcMetric;
  readonly videoReceiveBitrate: WebrtcMetric;
  readonly videoSendBitrate: WebrtcMetric;
  readonly jitterBufferDelayPerFrame: WebrtcMetric;
  readonly frameWidth: WebrtcMetric;
  readonly frameHeight: WebrtcMetric;
  readonly framesPerSecond: WebrtcMetric;
  readonly framesDecodedPerSecond: WebrtcMetric;
};

export function toRawStatsSample(snapshot: WebrtcStatsSnapshot, rates: WebrtcStatsRates | null): WebrtcRawStatsSample {
  return {
    sampleAt: snapshot.sampleAt,
    transportPath: snapshot.transportPath,
    localCandidateType: snapshot.localCandidateType,
    remoteCandidateType: snapshot.remoteCandidateType,
    roundTripTime: metric(snapshot.roundTripTimeMs, "ms", snapshot.sampleAt),
    availableOutgoingBitrate: metric(snapshot.availableOutgoingBitrateBps, "bps", snapshot.sampleAt),
    videoReceiveBitrate: metric(rates?.videoReceiveBitrateBps ?? null, "bps", snapshot.sampleAt),
    videoSendBitrate: metric(rates?.videoSendBitrateBps ?? null, "bps", snapshot.sampleAt),
    jitterBufferDelayPerFrame: metric(rates?.jitterBufferDelayMsPerFrame ?? null, "ms", snapshot.sampleAt),
    frameWidth: metric(snapshot.frameWidth, "px", snapshot.sampleAt),
    frameHeight: metric(snapshot.frameHeight, "px", snapshot.sampleAt),
    framesPerSecond: metric(snapshot.framesPerSecond, "fps", snapshot.sampleAt),
    framesDecodedPerSecond: metric(rates?.framesDecodedPerSecond ?? null, "fps", snapshot.sampleAt),
  };
}

/**
 * PLAN_CAM_NEXT.md WP-4's "画质" line (§0/§10③ elder wording table): buckets
 * the REAL received frame height into the SAME three tier labels
 * features/camera/components/camera-quality-selector.tsx already uses for
 * the configured-quality picker ("流畅 480p"/"标准 720p"/"高清 1080p") --
 * reusing the exact wording, not inventing a fourth vocabulary for the same
 * idea. Deliberately buckets the MEASURED height (what this viewer is
 * actually receiving, per inbound-rtp), not the requested tier -- WP-4 fact
 * 2: what go2rtc's own producer JSON reports has no resolution at all once a
 * stream is active, so the configured tier is not even available here, and
 * the received one is more honest regardless.
 *
 * `null` (renders as "—", never a raw "160x120") both when no reading exists
 * yet and when a real reading exists but is below every defined tier -- this
 * project only ever configures 480/720/1080, so a lower reading has no
 * elder-facing bucket to fall into rather than inventing one.
 */
export function summarizeResolutionForElder(frameHeight: number | null): "高清 1080p" | "标准 720p" | "流畅 480p" | null {
  if (frameHeight === null) return null;
  if (frameHeight >= 1080) return "高清 1080p";
  if (frameHeight >= 720) return "标准 720p";
  if (frameHeight >= 480) return "流畅 480p";
  return null;
}

// --- §7.6 ⑥: time-series keying by connection session, not stat id --------

export type WebrtcStatsSeriesEvent =
  | { readonly kind: "sample"; readonly snapshot: WebrtcStatsSnapshot; readonly rates: WebrtcStatsRates | null }
  | {
      readonly kind: "ice-reselected";
      readonly at: number;
      readonly previousPairId: string | null;
      readonly nextPairId: string | null;
      readonly previousPath: TransportPath;
      readonly nextPath: TransportPath;
    };

/**
 * §7.6 ⑥: "objects can disappear and be replaced as the connection
 * evolves. Keying your time-series on stat IDs alone will break when ICE
 * re-selects a pair." That is not a corner case here -- it is this project's
 * entire selling point (COTURN downgrade on a failed hole-punch, and the 30s
 * cooldown direct-promotion recheck in camera-go2rtc-ice.ts /
 * PLAN_REF.MD §10.8.1's Chromium non-renomination note). A chart keyed on
 * candidate-pair id would show exactly the moment worth looking at as a gap.
 *
 * `sessionKey` is therefore something the CALLER controls and keeps stable
 * across a re-selection -- the same kind of id PLAN_REF.MD §3.2 requires
 * iceSessionIdRef to keep across a lock-screen resume, or live-whep-session's
 * per-tab session id -- never a value read off the RTCStatsReport itself.
 */
export type WebrtcStatsSeries = {
  readonly sessionKey: string;
  readonly entries: readonly WebrtcStatsSeriesEvent[];
};

export function createWebrtcStatsSeries(sessionKey: string): WebrtcStatsSeries {
  return { sessionKey, entries: [] };
}

function lastSample(entries: readonly WebrtcStatsSeriesEvent[]): Extract<WebrtcStatsSeriesEvent, { kind: "sample" }> | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.kind === "sample") return entry;
  }
  return null;
}

/**
 * The pure core of series-building: given a series and one already-extracted
 * WebrtcStatsSnapshot, decide what to append. Split out from
 * appendWebrtcStatsSample specifically so this reducer is testable with
 * hand-built WebrtcStatsSnapshot literals -- exactly as legitimate as
 * rung-selection.ts's tests hand-building RungStatsSample literals, because a
 * WebrtcStatsSnapshot is this module's OWN already-normalized output, not a
 * guess at what a browser's RTCStatsReport looks like. Reading the actual
 * RTCStatsReport is extractWebrtcStatsSnapshot's job alone, and that one is
 * verified only against real captured getStats() output (tests/domain's
 * real-webrtc-stats fixture-based tests), never a hand-built Map.
 *
 * Returns a NEW series (immutable, matching rung-selection.ts /
 * first-frame-watchdog.ts's own pure-function convention) rather than
 * mutating in place.
 *
 * When the selected pair changed since the previous sample, this inserts an
 * `ice-reselected` marker immediately before the new `sample` entry -- a
 * distinct event a chart can render as a vertical line (§7.5 point 2's
 * "图表可回看并与事件相连"), never a gap in the numeric series and never a
 * silent reset: the new `sample` entry's rates are still computed against
 * the immediately preceding sample (see diffWebrtcStatsSnapshots's own
 * comment for why that stays valid across a re-selection).
 *
 * No event is emitted for the very first sample in a series (there is
 * nothing yet to compare it against) or when the pair id is unchanged.
 */
export function appendWebrtcStatsSnapshot(series: WebrtcStatsSeries, snapshot: WebrtcStatsSnapshot): WebrtcStatsSeries {
  const previous = lastSample(series.entries);
  const rates = previous ? diffWebrtcStatsSnapshots(previous.snapshot, snapshot) : null;

  const entries = [...series.entries];
  if (previous && previous.snapshot.selectedPairId !== snapshot.selectedPairId) {
    entries.push({
      kind: "ice-reselected",
      at: snapshot.sampleAt,
      previousPairId: previous.snapshot.selectedPairId,
      nextPairId: snapshot.selectedPairId,
      previousPath: previous.snapshot.transportPath,
      nextPath: snapshot.transportPath,
    });
  }
  entries.push({ kind: "sample", snapshot, rates });
  return { sessionKey: series.sessionKey, entries };
}

/**
 * The thin boundary wrapper: extract, then delegate to the pure reducer
 * above. This is the function a real caller (a polling loop holding a real
 * RTCPeerConnection) actually calls; appendWebrtcStatsSnapshot is what tests
 * call directly.
 */
export function appendWebrtcStatsSample(series: WebrtcStatsSeries, report: RTCStatsReport, sampleAt: number): WebrtcStatsSeries {
  return appendWebrtcStatsSnapshot(series, extractWebrtcStatsSnapshot(report, sampleAt));
}
