// PLAN_CAMERA.md §9.2 point 8 and §10: three separate defects measured on
// 2026-09-08 all land the viewer in the same place -- a connection that
// negotiated successfully, reports itself connected, and then shows a black
// rectangle forever:
//
//  1. go2rtc answers 201 to an offer whose H.264 profile it does not actually
//     send (Codec.Match() ignores fmtp), so a decoder that only handles
//     Baseline gets a High-profile stream it cannot decode.
//  2. camd's WHEP handlePost has no liveness check on the media pipeline:
//     with hwaccel forced off, media.Open() succeeds, pumpAccessUnits dies on
//     its first NextAU, and the endpoint still returns 201 and reaches
//     "connected" with nothing behind it.
//  3. The AU pump blocks synchronously in WriteSample, so a viewer attaching
//     can starve the very pipeline that owes it bytes.
//
// This is the pure decision half of the countermeasure. §9.3's acceptance
// wording is the standard being applied: "偶发卡顿可接受，长时间黑屏或花屏
// 不可接受" -- and the project-wide rule that a genuinely quiet period and a
// broken pipeline must never look the same on screen (see
// domain/camera/daily-narrative-status.ts, which enforces the same idea for
// the narrative). A frozen black frame that an elderly viewer could read as
// "the house is quiet" is the specific outcome being ruled out.
//
// Same split as rung-selection.ts: the caller owns getStats() polling and the
// rolling window; this function owns only the decision, so it is fully
// unit-testable without a real browser. It is also transport-agnostic on
// purpose -- it reads counters, not connections -- so it survives PLAN_CAMERA
// §7.2's move to same-origin signalling unchanged.

export type FirstFrameSample = {
  /** Wall-clock ms from the caller's own clock, e.g. performance.now(). */
  readonly atMs: number;
  /** Cumulative, from RTCInboundRtpStreamStats.bytesReceived. */
  readonly bytesReceived: number;
  /** Cumulative, from RTCInboundRtpStreamStats.framesDecoded. */
  readonly framesDecoded: number;
};

export type FirstFrameWatchdogConfig = {
  /**
   * How long after the first sample to keep waiting before calling a
   * still-frameless connection broken.
   *
   * Default 5000ms, and unlike most timeouts in this feature it is not a
   * guess: PLAN_CAMERA.md §9.3's 30-rep measurement of the real deployment
   * (2026-09-08) put connected->framesDecoded>0 at min 245ms, median 386ms,
   * p90 1315ms, max 1666ms. 5s is ~3x the worst real observation, so a
   * healthy-but-slow start is never called broken, while the failure modes
   * above -- which never produce a frame at all -- are surfaced in seconds
   * rather than never.
   *
   * Deliberately far below opera's own 20s first-frame watchdog
   * (features/opera/components/opera-lab-client.tsx, PLAN_CAMERA.md §6.3):
   * that one guards a WASM decoder starting on a large recorded file, this
   * one guards a live stream whose whole point is immediacy.
   */
  readonly firstFrameBudgetMs: number;
};

export const DEFAULT_FIRST_FRAME_WATCHDOG_CONFIG: FirstFrameWatchdogConfig = {
  firstFrameBudgetMs: 5_000,
};

export type FirstFrameWatchdogDecision =
  /** A frame decoded. Nothing to do; the caller should stop running this check. */
  | { readonly action: "none"; readonly reason: "decoding" }
  /** Still inside the budget, or too little evidence to judge. Keep waiting. */
  | { readonly action: "none"; readonly reason: "within-budget" | "insufficient-samples" }
  /**
   * Budget spent with bytes arriving but nothing ever decoded. The stream is
   * being delivered and rejected -- profile/codec mismatch is the measured
   * cause (defect 1 above). Distinguished from "no bytes" because it is a
   * different fault with a different remedy, and because collapsing the two
   * is what produced the guessed "请确认在家中 Wi-Fi 下查看" message that
   * sent a viewer to check their router while the real fault was elsewhere.
   */
  | { readonly action: "fail"; readonly reason: "bytes-without-frames" }
  /**
   * Budget spent with no bytes at all. Signalling succeeded but nothing is
   * being sent -- the measured cause is a server that accepted the session
   * while its media pipeline was dead or starved (defects 2 and 3 above).
   */
  | { readonly action: "fail"; readonly reason: "no-bytes" };

/**
 * `window` must be ordered oldest-first and come from a single connection.
 * The caller resets it on reconnect, exactly as it already does for
 * evaluateRungSelection -- counters from two different RTCPeerConnections are
 * not comparable.
 */
export function evaluateFirstFrameWatchdog(
  window: readonly FirstFrameSample[],
  config: FirstFrameWatchdogConfig = DEFAULT_FIRST_FRAME_WATCHDOG_CONFIG,
): FirstFrameWatchdogDecision {
  if (window.length === 0) return { action: "none", reason: "insufficient-samples" };

  const first = window[0]!;
  const latest = window[window.length - 1]!;

  // Success is checked before anything else and against the whole window, not
  // just the latest sample: once any frame has decoded, this watchdog's job is
  // over regardless of what the counters do afterwards. Ongoing degradation
  // after a successful start is rung-selection.ts's problem, not this one --
  // two decisions, two functions, no overlap.
  if (window.some((sample) => sample.framesDecoded > 0)) return { action: "none", reason: "decoding" };

  // A window whose clock went backwards spans a reset or an out-of-order
  // caller; it cannot be timed. Same conservative reading as
  // computeIntervals(): report "not enough evidence" and let the next clean
  // window decide, rather than failing a connection on unusable data.
  if (latest.atMs < first.atMs) return { action: "none", reason: "insufficient-samples" };
  if (latest.atMs - first.atMs < config.firstFrameBudgetMs) return { action: "none", reason: "within-budget" };

  // Any byte at any point in the window counts, not just the latest delta:
  // the question this answers is "did the far end ever send us anything",
  // which is what separates "delivered but undecodable" from "never sent".
  const everReceivedBytes = window.some((sample) => sample.bytesReceived > 0);
  return everReceivedBytes
    ? { action: "fail", reason: "bytes-without-frames" }
    : { action: "fail", reason: "no-bytes" };
}
