import { describe, expect, it } from "vitest";
import { DEFAULT_RUNG_SELECTION_CONFIG, evaluateRungSelection, type RungStatsSample } from "@/domain/camera/rung-selection";

// PLAN_CAMERA.md §3.2/§6.4 (阶段 C2): "先连档0，getStats() 观察到持续丢包/
// framesDropped 上升再切档1." Real getStats() counters (packetsLost,
// packetsReceived, framesDropped) are cumulative -- every fixture below
// builds a plausible cumulative sequence, not pre-computed deltas, the same
// shape the real caller will hand this function.

function sample(atMs: number, packetsLost: number, packetsReceived: number, framesDropped: number): RungStatsSample {
  return { atMs, packetsLost, packetsReceived, framesDropped };
}

describe("evaluateRungSelection", () => {
  it("does not act with fewer than minSamples (default 3) -- no window is not evidence of degradation", () => {
    const window = [sample(0, 0, 100, 0), sample(2000, 50, 100, 0)]; // 2 samples, 1 interval, ~33% loss
    expect(evaluateRungSelection(window)).toEqual({ action: "none", reason: "insufficient-samples" });
  });

  it("does not act on a healthy window (packets flowing, no loss, no dropped frames)", () => {
    const window = [sample(0, 0, 100, 0), sample(2000, 0, 200, 0), sample(4000, 0, 300, 0)];
    expect(evaluateRungSelection(window)).toEqual({ action: "none", reason: "healthy" });
  });

  it("escalates on sustained packet loss (every interval over the 5% default threshold)", () => {
    // Each interval: 10 lost / 100 received = 10% loss, well over 5%, in both intervals.
    const window = [sample(0, 0, 0, 0), sample(2000, 10, 100, 0), sample(4000, 20, 200, 0)];
    expect(evaluateRungSelection(window)).toEqual({ action: "escalate", reason: "sustained-packet-loss" });
  });

  it("[fixed-would-be-bug] does NOT escalate when only ONE of two intervals is lossy -- a single blip must not flip the decision (PLAN_CAMERA.md §9.3: 偶发卡顿可接受)", () => {
    const window = [
      sample(0, 0, 0, 0),
      sample(2000, 20, 100, 0), // interval 1: 20/(20+100) = 16.7% loss, well over threshold
      sample(4000, 20, 200, 0), // interval 2: 0/(0+100) = 0% loss -- recovered
    ];
    expect(evaluateRungSelection(window)).toEqual({ action: "none", reason: "healthy" });
  });

  it("escalates on sustained frame drops with zero packet loss (a distinct signal from network loss)", () => {
    // Default framesDroppedThreshold is 1 (must exceed it): 2 and then 3 more (delta) both qualify.
    const window = [sample(0, 0, 0, 0), sample(2000, 0, 100, 2), sample(4000, 0, 200, 5)];
    expect(evaluateRungSelection(window)).toEqual({ action: "escalate", reason: "sustained-frame-drops" });
  });

  it("[boundary] a frame-drop delta of exactly 1 (the default threshold) does not escalate -- threshold is exclusive, matches the loss-ratio boundary convention", () => {
    const window = [sample(0, 0, 0, 0), sample(2000, 0, 100, 1), sample(4000, 0, 200, 2)]; // delta of 1 in both intervals
    expect(evaluateRungSelection(window)).toEqual({ action: "none", reason: "healthy" });
  });

  it("does not escalate when frame drops occur in only one of two intervals", () => {
    const window = [sample(0, 0, 0, 0), sample(2000, 0, 100, 3), sample(4000, 0, 200, 3)]; // interval 2: 0 new drops
    expect(evaluateRungSelection(window)).toEqual({ action: "none", reason: "healthy" });
  });

  it("[boundary] a loss ratio exactly at the threshold (5%) does not escalate -- threshold is exclusive", () => {
    const window = [sample(0, 0, 0, 0), sample(2000, 5, 95, 0), sample(4000, 10, 190, 0)]; // 5/(5+95) = 5.0% exactly, both intervals
    expect(evaluateRungSelection(window)).toEqual({ action: "none", reason: "healthy" });
  });

  it("[boundary] a loss ratio just over the threshold (5.01%) escalates in every interval", () => {
    const window = [sample(0, 0, 0, 0), sample(2000, 501, 9499, 0), sample(4000, 1002, 18998, 0)]; // 501/10000 = 5.01%
    expect(evaluateRungSelection(window)).toEqual({ action: "escalate", reason: "sustained-packet-loss" });
  });

  it("[fixed-would-be-bug, real regression found by team-lead before this was wired into the live component] a fully stalled window (counters never move at all) reports reconnect, NOT healthy -- a frozen/dead stream must never look the same as a genuinely quiet one", () => {
    const window = [sample(0, 0, 100, 0), sample(2000, 0, 100, 0), sample(4000, 0, 100, 0), sample(6000, 0, 100, 0)];
    expect(evaluateRungSelection(window)).toEqual({ action: "reconnect", reason: "stalled" });
  });

  it("a window with a mix of one stalled interval and one genuinely lossy interval is ambiguous, not a clear stall or a clear escalation -- stays 'healthy' (none) rather than guessing either way", () => {
    // interval 1 (sample0->1): 0 lost, 0 received delta -- stalled.
    // interval 2 (sample1->2): 20 lost / (20+100) received delta = 16.7% loss -- real, well over threshold.
    // Neither "every interval stalled" nor "every interval lossy" holds.
    const window = [sample(0, 0, 100, 0), sample(2000, 0, 100, 0), sample(4000, 20, 200, 0)];
    expect(evaluateRungSelection(window)).toEqual({ action: "none", reason: "healthy" });
  });

  it("treats a counter reset (packetsReceived went backwards, e.g. a reconnect mid-window) as inconclusive, not as negative loss or a stall", () => {
    const window = [sample(0, 0, 500, 0), sample(2000, 0, 50, 0), sample(4000, 0, 150, 0)]; // received dropped from 500 to 50
    expect(evaluateRungSelection(window)).toEqual({ action: "none", reason: "insufficient-samples" });
  });

  it("treats an out-of-order timestamp as inconclusive", () => {
    const window = [sample(2000, 0, 100, 0), sample(0, 0, 200, 0), sample(4000, 0, 300, 0)];
    expect(evaluateRungSelection(window)).toEqual({ action: "none", reason: "insufficient-samples" });
  });

  it("respects a custom config instead of the hardcoded default", () => {
    const window = [sample(0, 0, 0, 0), sample(2000, 1, 99, 0), sample(4000, 2, 198, 0)]; // 1% loss every interval
    expect(evaluateRungSelection(window, DEFAULT_RUNG_SELECTION_CONFIG)).toEqual({ action: "none", reason: "healthy" }); // under 5% default
    expect(evaluateRungSelection(window, { ...DEFAULT_RUNG_SELECTION_CONFIG, lossRatioThreshold: 0.005 })).toEqual({ action: "escalate", reason: "sustained-packet-loss" }); // 0.5% threshold: 1% now qualifies
  });

  it("respects a custom minSamples (a 4-sample window with only 2 samples must not decide)", () => {
    const window = [sample(0, 0, 0, 0), sample(2000, 50, 100, 0)];
    expect(evaluateRungSelection(window, { ...DEFAULT_RUNG_SELECTION_CONFIG, minSamples: 4 })).toEqual({ action: "none", reason: "insufficient-samples" });
  });

  it("respects a custom framesDroppedThreshold (a delta of exactly 1 escalates once the threshold is lowered to 0)", () => {
    const window = [sample(0, 0, 0, 0), sample(2000, 0, 100, 1), sample(4000, 0, 200, 2)];
    expect(evaluateRungSelection(window, DEFAULT_RUNG_SELECTION_CONFIG)).toEqual({ action: "none", reason: "healthy" }); // delta of 1 does not exceed default threshold of 1
    expect(evaluateRungSelection(window, { ...DEFAULT_RUNG_SELECTION_CONFIG, framesDroppedThreshold: 0 })).toEqual({ action: "escalate", reason: "sustained-frame-drops" });
  });

  it("a longer, realistic-shaped degrading sequence (5 samples, 4 intervals, all lossy) still escalates", () => {
    const window = [
      sample(0, 0, 0, 0),
      sample(2000, 8, 92, 0),
      sample(4000, 16, 184, 0),
      sample(6000, 24, 276, 0),
      sample(8000, 32, 368, 0),
    ]; // each interval: 8/100 = 8% loss
    expect(evaluateRungSelection(window)).toEqual({ action: "escalate", reason: "sustained-packet-loss" });
  });

  it("a longer, realistic-shaped stalled sequence (5 samples, all counters frozen) reconnects, not just the minimal 4-sample case", () => {
    const window = [sample(0, 12, 340, 4), sample(2000, 12, 340, 4), sample(4000, 12, 340, 4), sample(6000, 12, 340, 4), sample(8000, 12, 340, 4)];
    expect(evaluateRungSelection(window)).toEqual({ action: "reconnect", reason: "stalled" });
  });
});
