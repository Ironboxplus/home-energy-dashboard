import { describe, expect, it } from "vitest";
import {
  appendWebrtcStatsSnapshot,
  classifyTransportPath,
  createWebrtcStatsSeries,
  diffWebrtcStatsSnapshots,
  summarizeResolutionForElder,
  summarizeTransportPathForElder,
  toRawStatsSample,
  type WebrtcStatsSnapshot,
} from "@/domain/camera/webrtc-stats";

// Scope of this file: everything DOWNSTREAM of extraction --
// classifyTransportPath, diffWebrtcStatsSnapshots, toRawStatsSample/metric,
// and the WebrtcStatsSeries reducer (appendWebrtcStatsSnapshot). All of these
// take a WebrtcStatsSnapshot -- this module's OWN already-normalized output
// -- not a raw RTCStatsReport. Hand-building a WebrtcStatsSnapshot literal
// here is exactly as legitimate as camera-rung-selection.test.ts hand-building
// RungStatsSample literals: both are testing this codebase's OWN reducer
// logic against controlled, already-normalized inputs, not guessing at what
// a browser's getStats() report looks like.
//
// findSelectedCandidatePair / extractWebrtcStatsSnapshot -- the functions
// that actually read raw RTCStats fields -- are deliberately NOT exercised
// here. A hand-written Map claiming to be a browser's RTCStatsReport would
// only prove this code matches this author's assumptions about what browsers
// emit, which is the exact mistake PLAN_REF.MD §10.9/§11 already spent a full
// day re-learning about Agent DVR's API. Those two functions are verified
// only against a REAL captured getStats() report in
// tests/domain/real-webrtc-stats.test.ts.

function snapshot(overrides: Partial<WebrtcStatsSnapshot>): WebrtcStatsSnapshot {
  return {
    sampleAt: 0,
    selectedPairId: "pair-1",
    transportPath: "direct",
    localCandidateType: "host",
    remoteCandidateType: "host",
    roundTripTimeMs: 10,
    availableOutgoingBitrateBps: 1_000_000,
    videoBytesReceived: 0,
    videoBytesSent: null,
    jitterBufferDelay: 0,
    jitterBufferEmittedCount: 0,
    frameWidth: 1920,
    frameHeight: 1080,
    framesPerSecond: 15,
    framesDecoded: 0,
    ...overrides,
  };
}

describe("classifyTransportPath (§7.6 ①/②)", () => {
  it("is direct when neither side is relay", () => {
    expect(classifyTransportPath("host", "host")).toBe("direct");
    expect(classifyTransportPath("host", "srflx")).toBe("direct");
    // Peer-reflexive counts as non-relay too -- only literal "relay" flips it,
    // matching camera-go2rtc-ice.ts's own classifyHolePunch definition.
    expect(classifyTransportPath("prflx", "srflx")).toBe("direct");
  });

  it("is relay when EITHER side is relay -- matches camera-go2rtc-ice.ts's classifyHolePunch definition exactly, so client and server never disagree", () => {
    expect(classifyTransportPath("relay", "host")).toBe("relay");
    expect(classifyTransportPath("host", "relay")).toBe("relay");
    expect(classifyTransportPath("relay", "relay")).toBe("relay");
  });

  it("is unknown only when NEITHER side could be read at all -- never silently defaults to direct", () => {
    expect(classifyTransportPath(null, null)).toBe("unknown");
  });

  it("does not read Firefox's non-standard fields or the deprecated priority/readable/writable -- there is nothing here to read them from in the first place, by construction: this function only ever sees the two candidateType strings", () => {
    // Documented rather than asserted directly (there is no `.selected` field
    // in this function's signature to accidentally read) -- see
    // findSelectedCandidatePair's own doc comment for where that guarantee
    // actually lives.
    expect(classifyTransportPath("host", "host")).toBe("direct");
  });
});

describe("summarizeTransportPathForElder (§10③)", () => {
  it("maps every TransportPath to a human sentence fragment, never a raw enum value", () => {
    expect(summarizeTransportPathForElder("direct")).toBe("直连");
    expect(summarizeTransportPathForElder("relay")).toBe("中转");
    expect(summarizeTransportPathForElder("unknown")).toBe("连接中");
  });
});

describe("diffWebrtcStatsSnapshots (§7.6 ③/④/⑤)", () => {
  it("computes bitrate from real byte deltas over the real interval, not from availableOutgoingBitrate", () => {
    const previous = snapshot({ sampleAt: 0, videoBytesReceived: 0 });
    const current = snapshot({ sampleAt: 1_000, videoBytesReceived: 12_500 }); // 100,000 bits / 1s
    const rates = diffWebrtcStatsSnapshots(previous, current);
    expect(rates.intervalMs).toBe(1_000);
    expect(rates.videoReceiveBitrateBps).toBe(100_000);
  });

  it("[would-fail-if-defaulted-to-0] returns null bitrate when a field was never measured in either sample, never 0", () => {
    const previous = snapshot({ sampleAt: 0, videoBytesReceived: null });
    const current = snapshot({ sampleAt: 1_000, videoBytesReceived: null });
    const rates = diffWebrtcStatsSnapshots(previous, current);
    // A naive implementation might compute `(current ?? 0) - (previous ?? 0)`
    // and report 0 bps here -- that would be indistinguishable from "we
    // measured zero bytes flowing", which is a materially different, false
    // claim from "we never measured this at all". This must stay null.
    expect(rates.videoReceiveBitrateBps).toBeNull();
  });

  it("[would-fail-if-defaulted-to-0] a counter that goes backwards (a reconnect mid-window) yields null, not a negative or zeroed rate", () => {
    const previous = snapshot({ sampleAt: 0, videoBytesReceived: 50_000 });
    const current = snapshot({ sampleAt: 1_000, videoBytesReceived: 1_000 }); // fresh RTCPeerConnection, counters reset
    const rates = diffWebrtcStatsSnapshots(previous, current);
    expect(rates.videoReceiveBitrateBps).toBeNull();
  });

  it("§7.6 ④: jitterBufferDelay ratio is Δdelay/Δemitted, not the raw cumulative value", () => {
    const previous = snapshot({ sampleAt: 0, jitterBufferDelay: 1.0, jitterBufferEmittedCount: 50 });
    const current = snapshot({ sampleAt: 1_000, jitterBufferDelay: 1.5, jitterBufferEmittedCount: 100 }); // Δ0.5s / Δ50 frames = 10ms/frame
    const rates = diffWebrtcStatsSnapshots(previous, current);
    expect(rates.jitterBufferDelayMsPerFrame).toBeCloseTo(10, 5);
  });

  it("[would-fail-if-defaulted-to-0] §7.6 ④'s own words: returns null, not 0, when the emitted-count delta is exactly 0 -- a poll that landed between emitted frames is not evidence of zero buffering delay", () => {
    const previous = snapshot({ sampleAt: 0, jitterBufferDelay: 1.0, jitterBufferEmittedCount: 50 });
    const current = snapshot({ sampleAt: 1_000, jitterBufferDelay: 1.2, jitterBufferEmittedCount: 50 }); // delay moved, emitted count did not
    const rates = diffWebrtcStatsSnapshots(previous, current);
    // A naive `delayDelta / (emittedDelta || 1)` would produce 200 (wrong: it
    // silently reassigns the denominator) and a naive
    // `emittedDelta > 0 ? ratio : 0` would produce 0 (wrong: conflates "no
    // evidence this interval" with "measured zero delay"). Both are bugs this
    // guards against.
    expect(rates.jitterBufferDelayMsPerFrame).toBeNull();
  });

  it("intervalMs is null (not 0, not negative) when samples are out of order or simultaneous", () => {
    const previous = snapshot({ sampleAt: 1_000 });
    const current = snapshot({ sampleAt: 1_000 });
    expect(diffWebrtcStatsSnapshots(previous, current).intervalMs).toBeNull();
    expect(diffWebrtcStatsSnapshots(snapshot({ sampleAt: 2_000 }), snapshot({ sampleAt: 1_000 })).intervalMs).toBeNull();
  });

  it("[PLAN_CAM_NEXT.md WP-4] framesDecodedPerSecond is Δframesdecoded/Δt, computed the same way videoReceiveBitrateBps already is", () => {
    const previous = snapshot({ sampleAt: 0, framesDecoded: 0 });
    const current = snapshot({ sampleAt: 1_000, framesDecoded: 15 }); // 15 frames / 1s
    expect(diffWebrtcStatsSnapshots(previous, current).framesDecodedPerSecond).toBe(15);
  });

  it("[would-fail-if-defaulted-to-0] framesDecodedPerSecond is null, not 0, when framesDecoded was never measured in either sample", () => {
    const previous = snapshot({ sampleAt: 0, framesDecoded: null });
    const current = snapshot({ sampleAt: 1_000, framesDecoded: null });
    expect(diffWebrtcStatsSnapshots(previous, current).framesDecodedPerSecond).toBeNull();
  });

  it("[would-fail-if-defaulted-to-0] framesDecodedPerSecond is null, not negative, when the counter goes backwards (a reconnect)", () => {
    const previous = snapshot({ sampleAt: 0, framesDecoded: 500 });
    const current = snapshot({ sampleAt: 1_000, framesDecoded: 10 });
    expect(diffWebrtcStatsSnapshots(previous, current).framesDecodedPerSecond).toBeNull();
  });
});

describe("summarizeResolutionForElder (§0/§10③ WP-4 \"画质\" line)", () => {
  it("buckets a real received height into the SAME three tier labels camera-quality-selector.tsx already uses for the configured tier", () => {
    expect(summarizeResolutionForElder(1080)).toBe("高清 1080p");
    expect(summarizeResolutionForElder(1440)).toBe("高清 1080p"); // above the top tier still reads as the top label, not a fourth vocabulary
    expect(summarizeResolutionForElder(720)).toBe("标准 720p");
    expect(summarizeResolutionForElder(480)).toBe("流畅 480p");
  });

  it("[would-fail-if-defaulted-to-0] null (renders \"—\") when nothing has been measured yet -- never a fabricated tier", () => {
    expect(summarizeResolutionForElder(null)).toBeNull();
  });

  it("null (not a raw pixel count) when a real reading exists but is below every defined tier -- this project only ever configures 480/720/1080", () => {
    expect(summarizeResolutionForElder(120)).toBeNull();
  });
});

describe("toRawStatsSample / WebrtcMetric (§7.5 point 1)", () => {
  it("wraps a present value with unit + sampleAt + freshness \"measured\"", () => {
    const raw = toRawStatsSample(snapshot({ sampleAt: 42, roundTripTimeMs: 55 }), null);
    expect(raw.roundTripTime).toEqual({ value: 55, unit: "ms", sampleAt: 42, freshness: "measured" });
  });

  it("[would-fail-if-defaulted-to-0] wraps a genuinely missing value as {value: null, freshness: \"unavailable\"}, never {value: 0}", () => {
    const raw = toRawStatsSample(snapshot({ sampleAt: 42, roundTripTimeMs: null, availableOutgoingBitrateBps: null }), null);
    expect(raw.roundTripTime).toEqual({ value: null, unit: "ms", sampleAt: 42, freshness: "unavailable" });
    expect(raw.availableOutgoingBitrate).toEqual({ value: null, unit: "bps", sampleAt: 42, freshness: "unavailable" });
  });

  it("rate-derived metrics read \"unavailable\" (not 0) when rates is null -- the very first sample of a series has nothing to diff against yet", () => {
    const raw = toRawStatsSample(snapshot({ sampleAt: 0 }), null);
    expect(raw.videoReceiveBitrate).toEqual({ value: null, unit: "bps", sampleAt: 0, freshness: "unavailable" });
    expect(raw.jitterBufferDelayPerFrame).toEqual({ value: null, unit: "ms", sampleAt: 0, freshness: "unavailable" });
  });

  it("[PLAN_CAM_NEXT.md WP-4, would-fail-if-defaulted-to-0] wraps frameWidth/frameHeight/framesPerSecond as \"px\"/\"fps\" metrics, and a genuinely missing reading as unavailable, never 0", () => {
    const present = toRawStatsSample(snapshot({ sampleAt: 7, frameWidth: 1280, frameHeight: 720, framesPerSecond: 15 }), null);
    expect(present.frameWidth).toEqual({ value: 1280, unit: "px", sampleAt: 7, freshness: "measured" });
    expect(present.frameHeight).toEqual({ value: 720, unit: "px", sampleAt: 7, freshness: "measured" });
    expect(present.framesPerSecond).toEqual({ value: 15, unit: "fps", sampleAt: 7, freshness: "measured" });

    const missing = toRawStatsSample(snapshot({ sampleAt: 7, frameWidth: null, frameHeight: null, framesPerSecond: null }), null);
    expect(missing.frameWidth).toEqual({ value: null, unit: "px", sampleAt: 7, freshness: "unavailable" });
    expect(missing.frameHeight).toEqual({ value: null, unit: "px", sampleAt: 7, freshness: "unavailable" });
    expect(missing.framesPerSecond).toEqual({ value: null, unit: "fps", sampleAt: 7, freshness: "unavailable" });
  });

  it("separates the categorical facts (transportPath, candidateType) from the wrapped numeric metrics -- §7.5's visual-summary/raw-sample split lives in the data, not in a render-time branch", () => {
    const raw = toRawStatsSample(snapshot({ transportPath: "relay", localCandidateType: "relay", remoteCandidateType: "host" }), null);
    expect(raw.transportPath).toBe("relay");
    expect(raw.localCandidateType).toBe("relay");
    expect(raw.remoteCandidateType).toBe("host");
  });
});

describe("WebrtcStatsSeries / appendWebrtcStatsSnapshot (§7.6 ⑥)", () => {
  it("the first sample in a series produces no event -- nothing to compare it against yet", () => {
    const series = appendWebrtcStatsSnapshot(createWebrtcStatsSeries("session-a"), snapshot({ sampleAt: 0, selectedPairId: "pair-1" }));
    expect(series.entries).toHaveLength(1);
    expect(series.entries[0]!.kind).toBe("sample");
  });

  it("an unchanged selected pair produces no ice-reselected event between samples", () => {
    let series = createWebrtcStatsSeries("session-a");
    series = appendWebrtcStatsSnapshot(series, snapshot({ sampleAt: 0, selectedPairId: "pair-1" }));
    series = appendWebrtcStatsSnapshot(series, snapshot({ sampleAt: 1_000, selectedPairId: "pair-1" }));
    expect(series.entries.map((e) => e.kind)).toEqual(["sample", "sample"]);
  });

  it("[the core §7.6 ⑥ claim] a changed selected pair inserts a marked ice-reselected event, immediately before the new sample -- never a gap, never a silent reset", () => {
    let series = createWebrtcStatsSeries("session-a");
    series = appendWebrtcStatsSnapshot(series, snapshot({ sampleAt: 0, selectedPairId: "pair-1", transportPath: "direct" }));
    series = appendWebrtcStatsSnapshot(series, snapshot({ sampleAt: 1_000, selectedPairId: "pair-2", transportPath: "relay" }));

    expect(series.entries.map((e) => e.kind)).toEqual(["sample", "ice-reselected", "sample"]);
    const event = series.entries[1];
    if (event.kind !== "ice-reselected") throw new Error("expected ice-reselected");
    expect(event.previousPairId).toBe("pair-1");
    expect(event.nextPairId).toBe("pair-2");
    expect(event.previousPath).toBe("direct");
    expect(event.nextPath).toBe("relay");
    expect(event.at).toBe(1_000);
  });

  it("[the core §7.6 ⑥ claim, continued] rates for the sample AFTER a re-selection are still computed against the immediately preceding sample -- byte/jitter counters belong to the media stream, not the candidate pair, so they must not reset just because ICE picked a new transport", () => {
    let series = createWebrtcStatsSeries("session-a");
    series = appendWebrtcStatsSnapshot(series, snapshot({ sampleAt: 0, selectedPairId: "pair-1", videoBytesReceived: 0 }));
    series = appendWebrtcStatsSnapshot(series, snapshot({ sampleAt: 1_000, selectedPairId: "pair-2", videoBytesReceived: 12_500 }));

    const lastEntry = series.entries.at(-1)!;
    if (lastEntry.kind !== "sample") throw new Error("expected sample");
    expect(lastEntry.rates?.videoReceiveBitrateBps).toBe(100_000);
  });

  it("appends are immutable -- the original series object is untouched", () => {
    const original = createWebrtcStatsSeries("session-a");
    const next = appendWebrtcStatsSnapshot(original, snapshot({ sampleAt: 0 }));
    expect(original.entries).toHaveLength(0);
    expect(next.entries).toHaveLength(1);
    expect(next).not.toBe(original);
  });

  it("keys the series by the caller-supplied sessionKey, never by a stat id -- the whole point of §7.6 ⑥", () => {
    const series = createWebrtcStatsSeries("ice-session-abc123");
    expect(series.sessionKey).toBe("ice-session-abc123");
    const next = appendWebrtcStatsSnapshot(series, snapshot({ sampleAt: 0, selectedPairId: "some-stat-id-that-will-change" }));
    // The sessionKey survives untouched even though selectedPairId (a stat
    // id) is exactly the kind of value §7.6 ⑥ warns will be replaced.
    expect(next.sessionKey).toBe("ice-session-abc123");
  });
});
