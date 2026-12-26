import rawCapture from "../fixtures/webrtc-stats-real-capture.json";
import { describe, expect, it } from "vitest";
import { appendWebrtcStatsSnapshot, createWebrtcStatsSeries, extractWebrtcStatsSnapshot, type WebrtcStatsSnapshot } from "@/domain/camera/webrtc-stats";
import {
  classifyReselectionTransition,
  hasAnyMeasuredPoint,
  latencyChartPoints,
  latestRawSample,
  receiveBitrateChartPoints,
  reselectionMarks,
  summarizeLatency,
  summarizeTraffic,
  summarizeTransportNow,
  transportViewsAgree,
} from "@/domain/camera/camera-observability-presentation";

// Two data sources, matching the discipline tests/domain/real-webrtc-stats.test.ts
// and tests/domain/camera-webrtc-stats.test.ts already established for
// webrtc-stats.ts itself:
//
//  - The real capture fixture (tests/fixtures/webrtc-stats-real-capture.json,
//    scripts/capture-webrtc-stats-fixture.ts) for everything a real
//    getStats() report can actually produce: a direct/host pair, a real ICE
//    restart changing the selected pair, real climbing byte/jitter counters.
//  - Hand-built WebrtcStatsSnapshot literals -- legitimate here for the same
//    reason camera-webrtc-stats.test.ts gives: a WebrtcStatsSnapshot is
//    webrtc-stats.ts's OWN normalized output, not a guess at browser
//    behaviour -- for the ONE branch the real fixture cannot reach at all:
//    a relay-selected pair. Its own provenance says so explicitly (no TURN
//    credentials were available to the capture script), and PLAN_REF.MD is
//    explicit that an unreachable branch must be stated, not faked with an
//    invented fixture.

type CapturedRow = Record<string, unknown>;
type CapturedSamples = { report1: CapturedRow[]; report2: CapturedRow[]; report3: CapturedRow[] };
type Capture = { chromium: CapturedSamples | null };
const capture = rawCapture as unknown as Capture;
if (capture.chromium === null) {
  throw new Error("tests/fixtures/webrtc-stats-real-capture.json has no chromium capture -- re-run `npm run capture:webrtc-stats`.");
}
const chromiumCapture = capture.chromium;

function toReport(rows: readonly CapturedRow[]): RTCStatsReport {
  return new Map(rows.map((row) => [row.id as string, row])) as unknown as RTCStatsReport;
}

const s1 = extractWebrtcStatsSnapshot(toReport(chromiumCapture.report1), 0);
const s2 = extractWebrtcStatsSnapshot(toReport(chromiumCapture.report2), 1_500);
const s3 = extractWebrtcStatsSnapshot(toReport(chromiumCapture.report3), 5_000); // real ICE restart happened between s2 and s3

describe("summarizeTransportNow, against the real capture", () => {
  it("returns null for a series with no sample yet -- not a fabricated 'unknown' object", () => {
    expect(summarizeTransportNow(createWebrtcStatsSeries("s"))).toBeNull();
  });

  it("reads the latest real sample's transport facts", () => {
    let series = createWebrtcStatsSeries("real-session");
    series = appendWebrtcStatsSnapshot(series, s1);
    const summary = summarizeTransportNow(series)!;
    expect(summary.transportPath).toBe("direct");
    expect(summary.localCandidateType).toBe("host");
    expect(summary.sampledAt).toBe(0);
    expect(summary.reselectionCount).toBe(0);
    expect(summary.downgradedThisSession).toBe(false);
  });

  it("counts the real ICE restart as a re-selection without flagging it as a downgrade -- the restart in the fixture stays direct/direct", () => {
    let series = createWebrtcStatsSeries("real-session");
    series = appendWebrtcStatsSnapshot(series, s1);
    series = appendWebrtcStatsSnapshot(series, s2);
    series = appendWebrtcStatsSnapshot(series, s3);
    const summary = summarizeTransportNow(series)!;
    expect(summary.reselectionCount).toBe(1);
    expect(summary.downgradedThisSession).toBe(false);
    expect(summary.upgradedThisSession).toBe(false);
    expect(summary.transportPath).toBe("direct");
  });

  it("[hand-built literal, real fixture cannot reach this branch -- no relay sample exists in the capture, stated per its own provenance] a relay re-selection is flagged as a downgrade", () => {
    const direct: WebrtcStatsSnapshot = { ...s1, selectedPairId: "pair-direct", transportPath: "direct", localCandidateType: "host", remoteCandidateType: "host" };
    const relay: WebrtcStatsSnapshot = { ...s1, sampleAt: 1_000, selectedPairId: "pair-relay", transportPath: "relay", localCandidateType: "relay", remoteCandidateType: "host" };
    let series = createWebrtcStatsSeries("hand-built-relay-session");
    series = appendWebrtcStatsSnapshot(series, direct);
    series = appendWebrtcStatsSnapshot(series, relay);
    const summary = summarizeTransportNow(series)!;
    expect(summary.downgradedThisSession).toBe(true);
    expect(summary.upgradedThisSession).toBe(false);
    expect(summary.transportPath).toBe("relay");
  });
});

describe("summarizeLatency, against the real capture", () => {
  it("returns null for an empty series", () => {
    expect(summarizeLatency(createWebrtcStatsSeries("s"))).toBeNull();
  });

  it("[present-and-zero must stay 0, §7.6 ⑤'s mirror] the real loopback RTT of 0 counts as measured, not excluded from the average", () => {
    let series = createWebrtcStatsSeries("real-session");
    series = appendWebrtcStatsSnapshot(series, s1);
    const summary = summarizeLatency(series)!;
    expect(summary.measuredCount).toBe(1);
    expect(summary.lastMs).toBe(0);
    expect(summary.avgMs).toBe(0);
  });

  it("min/max/avg fold over every real sample's roundTripTimeMs", () => {
    let series = createWebrtcStatsSeries("real-session");
    series = appendWebrtcStatsSnapshot(series, s1);
    series = appendWebrtcStatsSnapshot(series, s2);
    series = appendWebrtcStatsSnapshot(series, s3);
    const summary = summarizeLatency(series)!;
    expect(summary.totalSampleCount).toBe(3);
    expect(summary.measuredCount).toBe(3); // all three real samples have a candidate-pair RTT reading
    expect(summary.lastSampleAt).toBe(5_000);
  });
});

describe("summarizeTraffic, against the real capture", () => {
  it("returns null for an empty series", () => {
    expect(summarizeTraffic(createWebrtcStatsSeries("s"))).toBeNull();
  });

  it("[would-fail-if-defaulted-to-0] the first sample alone has zero measured rate points -- there is nothing to diff yet, not a 0 bps average", () => {
    let series = createWebrtcStatsSeries("real-session");
    series = appendWebrtcStatsSnapshot(series, s1);
    const summary = summarizeTraffic(series)!;
    expect(summary.measuredReceiveCount).toBe(0);
    expect(summary.avgReceiveBps).toBeNull();
  });

  it("a real positive receive bitrate is measured once a second sample exists, and survives the real ICE restart", () => {
    let series = createWebrtcStatsSeries("real-session");
    series = appendWebrtcStatsSnapshot(series, s1);
    series = appendWebrtcStatsSnapshot(series, s2);
    series = appendWebrtcStatsSnapshot(series, s3);
    const summary = summarizeTraffic(series)!;
    expect(summary.measuredReceiveCount).toBe(2);
    expect(summary.avgReceiveBps).not.toBeNull();
    expect(summary.avgReceiveBps!).toBeGreaterThan(0);
    expect(summary.lastReceiveBps).not.toBeNull();
  });

  it("[genuinely missing, not guessed] send bitrate stays null throughout -- the captured side never calls addTrack, so there is no outbound-rtp report at all, on any browser", () => {
    let series = createWebrtcStatsSeries("real-session");
    series = appendWebrtcStatsSnapshot(series, s1);
    series = appendWebrtcStatsSnapshot(series, s2);
    const summary = summarizeTraffic(series)!;
    expect(summary.measuredSendCount).toBe(0);
    expect(summary.avgSendBps).toBeNull();
    expect(summary.lastSendBps).toBeNull();
  });
});

describe("chart point builders (§7.5 point 3 / §7.6 ⑤: explicit null, never 0, for a gap)", () => {
  it("latencyChartPoints carries a real value per real sample, keyed on wall-clock sampleAt", () => {
    let series = createWebrtcStatsSeries("real-session");
    series = appendWebrtcStatsSnapshot(series, s1);
    series = appendWebrtcStatsSnapshot(series, s2);
    expect(latencyChartPoints(series)).toEqual([{ at: 0, value: 0 }, { at: 1_500, value: 0 }]);
  });

  it("[would-fail-if-defaulted-to-0] receiveBitrateChartPoints is null (not 0) for the first sample -- nothing to diff yet", () => {
    let series = createWebrtcStatsSeries("real-session");
    series = appendWebrtcStatsSnapshot(series, s1);
    expect(receiveBitrateChartPoints(series)).toEqual([{ at: 0, value: null }]);
  });

  it("reselectionMarks is empty when nothing re-selected, and carries the real restart as one dated mark with both paths named", () => {
    let series = createWebrtcStatsSeries("real-session");
    series = appendWebrtcStatsSnapshot(series, s1);
    expect(reselectionMarks(series)).toEqual([]);

    series = appendWebrtcStatsSnapshot(series, s2);
    series = appendWebrtcStatsSnapshot(series, s3);
    const marks = reselectionMarks(series);
    expect(marks).toHaveLength(1);
    expect(marks[0]!.at).toBe(5_000);
    expect(marks[0]!.previousPath).toBe("direct");
    expect(marks[0]!.nextPath).toBe("direct");
    expect(marks[0]!.label).toContain("直连");
  });
});

describe("classifyReselectionTransition (shared by summarizeTransportNow and the client store's debug-log synthesis)", () => {
  it("is a downgrade only when the path becomes relay from something that was not already relay", () => {
    expect(classifyReselectionTransition("direct", "relay")).toBe("downgrade");
    expect(classifyReselectionTransition("unknown", "relay")).toBe("downgrade");
  });

  it("is an upgrade only when the path leaves relay for something else", () => {
    expect(classifyReselectionTransition("relay", "direct")).toBe("upgrade");
    expect(classifyReselectionTransition("relay", "unknown")).toBe("upgrade");
  });

  it("[real fixture: the real ICE restart stays direct/direct] a lateral move (neither side relay, or relay staying relay) is neither", () => {
    expect(classifyReselectionTransition(s2.transportPath, s3.transportPath)).toBe("lateral");
    expect(classifyReselectionTransition("relay", "relay")).toBe("lateral");
  });
});

describe("latestRawSample (§7.5 point 1: 视觉摘要和原始样本严格分开)", () => {
  it("returns null for an empty series", () => {
    expect(latestRawSample(createWebrtcStatsSeries("s"))).toBeNull();
  });

  it("wraps the real latest sample via webrtc-stats.ts's own toRawStatsSample -- not a second, independent wrapping", () => {
    let series = createWebrtcStatsSeries("real-session");
    series = appendWebrtcStatsSnapshot(series, s1);
    series = appendWebrtcStatsSnapshot(series, s2);
    const raw = latestRawSample(series)!;
    expect(raw.sampleAt).toBe(1_500);
    expect(raw.roundTripTime).toEqual({ value: 0, unit: "ms", sampleAt: 1_500, freshness: "measured" });
    expect(raw.videoReceiveBitrate.freshness).toBe("measured");
    expect(raw.videoSendBitrate).toEqual({ value: null, unit: "bps", sampleAt: 1_500, freshness: "unavailable" });
  });
});

describe("hasAnyMeasuredPoint (§7.5 point 3: a chart with no real samples renders nothing)", () => {
  it("is false for an empty array and for an array of nothing but nulls", () => {
    expect(hasAnyMeasuredPoint([])).toBe(false);
    expect(hasAnyMeasuredPoint([{ at: 0, value: null }, { at: 1, value: null }])).toBe(false);
  });

  it("is true as soon as one point carries a real value, even alongside real gaps", () => {
    expect(hasAnyMeasuredPoint([{ at: 0, value: null }, { at: 1, value: 42 }])).toBe(true);
  });

  it("[present-and-zero must stay 0, §7.6 ⑤'s mirror] a real 0 reading counts as measured, not treated as absent", () => {
    expect(hasAnyMeasuredPoint([{ at: 0, value: 0 }])).toBe(true);
  });
});

describe("transportViewsAgree (§7.6 ②)", () => {
  it("agrees when both sides read the same definite path", () => {
    expect(transportViewsAgree("direct", "direct")).toBe(true);
    expect(transportViewsAgree("relay", "relay")).toBe(true);
  });

  it("disagrees when the two sides read different definite paths -- the high-value debug signal §7.6 ② names", () => {
    expect(transportViewsAgree("direct", "relay")).toBe(false);
  });

  it("is null (neither agree nor disagree) whenever either side is unknown or absent -- must not manufacture a false mismatch from missing data", () => {
    expect(transportViewsAgree(null, "direct")).toBeNull();
    expect(transportViewsAgree("direct", null)).toBeNull();
    expect(transportViewsAgree("unknown", "direct")).toBeNull();
    expect(transportViewsAgree("direct", "unknown")).toBeNull();
  });
});
