// PLAN_CAMERA.md §3.2/§6.4 (阶段 C2): "编解码轴由 go2rtc 自动处理…带宽轴 go2rtc 不
// 管，由客户端驱动：先连档0，getStats() 观察到持续丢包/framesDropped 上升再切档1."
//
// This is the pure half of that rule. Given a rolling window of real
// RTCStatsReport samples (already read by the caller -- this function does no
// browser I/O, no timers, no RTCPeerConnection), decide whether to escalate
// from 档0 (go2rtc passthrough) to 档1 (go2rtc's adaptive transcode, formerly
// served by the now-retired camd service). Both rungs
// are driven by features/camera/live-whep-session.ts; the separate
// go2rtc-preview-session.ts this comment used to name was a ws:// client to
// the camera host, which https pages block outright, and it was deleted on
// 2026-09-09 as dead code. The caller
// owns the getStats() polling and the rolling-window bookkeeping; this
// function owns only the decision -- the same evidence/decision split as
// daily-narrative-status.ts (DailyRecordingEvidence + PipelineLivenessCheck ->
// DailyNarrativeDecision), for the same reason: a pure function taking plain
// data is fully unit-testable without a real browser.
//
// PLAN_CAMERA.md §9.3's own acceptance wording is why "sustained" is enforced
// strictly, not as an average: "偶发卡顿可接受，长时间黑屏或花屏不可接受"
// (occasional stutter is acceptable; long black-screen or corruption is not).
// §3.2 also states the default bias explicitly: "转码器是兜底不是默认"
// (the transcoder is a fallback, not the default). So this function only
// escalates when EVERY interval across the whole analysis window shows
// degradation -- never on an aggregate/average that one bad interval could
// drag over threshold, and never on too few samples to call anything
// "sustained" at all. A single dropped frame or one lossy interval must not
// flip the decision.
//
// 2026-09-08 correction (team-lead's own real-input test, caught before this
// was wired into the live component): a window where the counters never
// move at all -- zero new packets, zero new lost, zero new dropped frames,
// every single interval -- used to fall through to {escalate:false,
// reason:"healthy"}. That is exactly backwards: counters that stop moving
// entirely mean the stream is frozen/dead (PLAN_CAMERA.md §9.3's own
// "长时间黑屏…不可接受"), not that everything is fine -- the same class of
// bug this codebase already fixed once in daily-narrative-status.ts
// (conflating "genuinely nothing happened" with "the pipeline is broken").
// A fully stalled window now reports a distinct `action: "reconnect"`
// outcome instead of silently agreeing to "healthy". Escalating to 档1
// would not be the right response either: zero packet flow means the 档0
// connection itself has died, which 档1's adaptive transcoder cannot fix
// (it still depends on the same underlying network path) -- what's needed
// is a fresh 档0 connection attempt, a decision left to the caller (see
// features/camera/components/camera-live-preview.tsx), not this function.
//
// De-escalation (dropping back from 档1 to 档0 once the link recovers) is
// deliberately out of scope here: PLAN_CAMERA.md's own C2 gate text only
// describes the upgrade direction ("先连档0…再切档1"), and building a
// downgrade path invites oscillation/flapping design questions the plan does
// not answer. If that is wanted, it needs its own explicit ask.

export type RungStatsSample = {
  /**
   * Wall-clock ms this sample was taken, from the caller's own clock (e.g.
   * performance.now() or Date.now()). Used only to detect samples supplied
   * out of order -- the cumulative counters below are what degradation is
   * actually computed from.
   */
  readonly atMs: number;
  /** Cumulative, from RTCInboundRtpStreamStats.packetsLost. */
  readonly packetsLost: number;
  /** Cumulative, from RTCInboundRtpStreamStats.packetsReceived. */
  readonly packetsReceived: number;
  /** Cumulative, from RTCInboundRtpStreamStats.framesDropped. */
  readonly framesDropped: number;
};

export type RungSelectionConfig = {
  /**
   * Minimum samples required in the window before any decision can be made.
   * Fewer than this is "not enough evidence yet", never treated as degraded
   * -- matches the fallback-not-default bias above. Default 3 (2 real
   * intervals): the smallest window that can show degradation across more
   * than one interval, i.e. actually "sustained" and not a single blip.
   */
  readonly minSamples: number;
  /**
   * An interval's own packetsLost/(packetsLost+packetsReceived) ratio must
   * exceed this in EVERY interval of the window to count as sustained loss.
   * Default 0.05 (5%): general WebRTC operating guidance treats >5%
   * sustained loss as materially degraded for interactive video. Not a
   * number PLAN_CAMERA.md itself specifies -- a documented judgment call,
   * same spirit as camera-live-preview.tsx's CONNECT_TIMEOUT_MS.
   */
  readonly lossRatioThreshold: number;
  /**
   * An interval's own framesDropped delta must exceed this in EVERY interval
   * of the window to count as sustained frame-dropping (decode/jitter-buffer
   * falling behind -- a distinct signal from network packet loss). Default 1
   * (more than one dropped frame per ~2s poll interval, sustained across the
   * whole window): a single dropped frame every interval is real but escalating
   * to 档1 is not free -- it starts an NVENC session that is mutually
   * exclusive with the VLM narrative batch job's GPU budget (PLAN_CAMERA.md
   * §5.3) -- so this threshold deliberately sits a notch above "any drop at
   * all" to avoid paying that cost for marginal, barely-there dropping.
   */
  readonly framesDroppedThreshold: number;
};

export const DEFAULT_RUNG_SELECTION_CONFIG: RungSelectionConfig = {
  minSamples: 3,
  lossRatioThreshold: 0.05,
  framesDroppedThreshold: 1,
};

export type RungSelectionDecision =
  | { readonly action: "none"; readonly reason: "insufficient-samples" | "healthy" }
  | { readonly action: "escalate"; readonly reason: "sustained-packet-loss" | "sustained-frame-drops" }
  | { readonly action: "reconnect"; readonly reason: "stalled" };

type Interval = { readonly lossRatio: number | null; readonly framesDroppedDelta: number };

/**
 * Turns N cumulative samples into N-1 per-interval deltas. Returns null if
 * the window is not comparable at all -- a counter went backwards (packet
 * counters reset, e.g. a reconnect produced a fresh RTCPeerConnection mid-
 * window) or a sample's timestamp did not advance. Both mean this window
 * spans two different connections/clock readings and cannot be judged as
 * "sustained" across it; the caller's next window (built entirely from
 * samples after the reset) gets a clean shot at a real answer instead.
 */
function computeIntervals(window: readonly RungStatsSample[]): Interval[] | null {
  const intervals: Interval[] = [];
  for (let i = 1; i < window.length; i++) {
    const previous = window[i - 1]!;
    const current = window[i]!;
    if (current.atMs <= previous.atMs) return null;
    const lostDelta = current.packetsLost - previous.packetsLost;
    const receivedDelta = current.packetsReceived - previous.packetsReceived;
    const framesDroppedDelta = current.framesDropped - previous.framesDropped;
    if (lostDelta < 0 || receivedDelta < 0 || framesDroppedDelta < 0) return null;
    const total = lostDelta + receivedDelta;
    // No packets at all this interval is not evidence of loss either way --
    // leave lossRatio unknown rather than treating 0/0 as 0% (falsely
    // healthy) or NaN (silently poisoning the `every` check below). It IS,
    // however, evidence toward "stalled" (see isStalledInterval below) --
    // the two checks read this same null differently on purpose.
    intervals.push({ lossRatio: total > 0 ? lostDelta / total : null, framesDroppedDelta });
  }
  return intervals;
}

/** No new packets and no new dropped frames this interval: nothing moved at all. */
function isStalledInterval(interval: Interval): boolean {
  return interval.lossRatio === null && interval.framesDroppedDelta === 0;
}

export function evaluateRungSelection(
  window: readonly RungStatsSample[],
  config: RungSelectionConfig = DEFAULT_RUNG_SELECTION_CONFIG,
): RungSelectionDecision {
  if (window.length < config.minSamples) return { action: "none", reason: "insufficient-samples" };

  const intervals = computeIntervals(window);
  if (intervals === null || intervals.length === 0) return { action: "none", reason: "insufficient-samples" };

  // Checked first and separately from "sustained loss": a fully stalled
  // window naturally fails both the loss and frame-drop checks below (null
  // lossRatio, zero framesDroppedDelta everywhere), which would otherwise
  // fall through to "healthy" -- the exact bug this function used to have.
  // A window with SOME stalled intervals and some real (lossy or flowing)
  // ones is deliberately left as "healthy"/no-action here, not specially
  // classified as anything worse: that is genuinely ambiguous evidence, not
  // a clear "the connection is dead" signal, and the same conservative bias
  // applies -- if the stall is real and ongoing, the next poll's window
  // (once the older, non-stalled sample ages out of it) sees it as fully
  // stalled and reconnects then, a few seconds later at most.
  if (intervals.every(isStalledInterval)) return { action: "reconnect", reason: "stalled" };

  const sustainedLoss = intervals.every((interval) => interval.lossRatio !== null && interval.lossRatio > config.lossRatioThreshold);
  if (sustainedLoss) return { action: "escalate", reason: "sustained-packet-loss" };

  const sustainedFrameDrops = intervals.every((interval) => interval.framesDroppedDelta > config.framesDroppedThreshold);
  if (sustainedFrameDrops) return { action: "escalate", reason: "sustained-frame-drops" };

  return { action: "none", reason: "healthy" };
}
