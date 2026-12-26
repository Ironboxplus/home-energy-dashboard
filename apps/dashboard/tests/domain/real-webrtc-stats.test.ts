import rawCapture from "../fixtures/webrtc-stats-real-capture.json";
import { describe, expect, it } from "vitest";
import {
  appendWebrtcStatsSnapshot,
  createWebrtcStatsSeries,
  diffWebrtcStatsSnapshots,
  extractWebrtcStatsSnapshot,
  findSelectedCandidatePair,
  toRawStatsSample,
} from "@/domain/camera/webrtc-stats";

// PLAN_CAM_NEXT.md WP-4 extends extractWebrtcStatsSnapshot to also read
// frameWidth/frameHeight/framesPerSecond/framesDecoded off the SAME real
// inbound-rtp rows this file already exercises -- no second fixture, per the
// WP-4 task book's own instruction ("不要新抓夹具，不要新建第二个 stats
// 层"). The real capture's three chromium reports (report1/2/3) each carry
// all four fields on the one inbound-rtp row (12 occurrences total).

// PLAN_REF.MD §7.6: this is the ONLY file that exercises
// findSelectedCandidatePair / extractWebrtcStatsSnapshot -- the two functions
// that read raw RTCStats fields off an RTCStatsReport -- and it does so
// exclusively against a REAL captured getStats() report, never a hand-built
// Map. That is a standing project rule (team-lead correction, 2026-09-10):
// a Map claiming to be Chrome's or Firefox's getStats() output is a fake
// executor wearing a fixture's clothes, and testing against it would only
// prove this code matches this author's assumptions -- exactly the mistake
// PLAN_REF.MD §10.9/§11 already spent a full day re-learning, twice, about
// Agent DVR's HTTP API.
//
// The fixture (tests/fixtures/webrtc-stats-real-capture.json) is produced by
// scripts/capture-webrtc-stats-fixture.ts -- read that file's header for
// exactly how: two real RTCPeerConnections in one page, no signalling
// server, real ICE/DTLS/SRTP over loopback, a real canvas.captureStream()
// video track, and a real pc1.restartIce() + renegotiation partway through.
// Re-run `npm run capture:webrtc-stats` to refresh it against a newer
// browser; this test file only ever reads the frozen result, so the fast
// domain suite needs no browser at all.
//
// tests/domain/camera-webrtc-stats.test.ts covers everything DOWNSTREAM of
// extraction (classification, diffing, series-keying) with hand-built
// WebrtcStatsSnapshot literals -- legitimate there because a
// WebrtcStatsSnapshot is this module's OWN normalized output, not a guess at
// browser behaviour.

type CapturedRow = Record<string, unknown>;
type CapturedSamples = { report1: CapturedRow[]; report2: CapturedRow[]; report3: CapturedRow[] };
type Capture = {
  provenance: {
    captured_at: string;
    chromium: { userAgent: string; version: string } | null;
    firefox: { userAgent: string; version: string } | null;
  };
  chromium: CapturedSamples | null;
  firefox: CapturedSamples | null;
};

const capture = rawCapture as unknown as Capture;

function toReport(rows: readonly CapturedRow[]): RTCStatsReport {
  return new Map(rows.map((row) => [row.id as string, row])) as unknown as RTCStatsReport;
}

const chromiumCapture = capture.chromium;
if (chromiumCapture === null) {
  throw new Error(
    "tests/fixtures/webrtc-stats-real-capture.json has no chromium capture -- re-run `npm run capture:webrtc-stats` " +
      "before running this suite; it cannot be faked with a hand-built report.",
  );
}

// report1/report2 are the same real ICE session, ~1.5s apart.
// report3 follows a real pc1.restartIce() + renegotiation.
const report1 = toReport(chromiumCapture.report1);
const report2 = toReport(chromiumCapture.report2);
const report3 = toReport(chromiumCapture.report3);

describe(`real Chromium ${capture.provenance.chromium?.version ?? "?"} loopback getStats() capture (captured ${capture.provenance.captured_at})`, () => {
  it("finds the real selected candidate pair via transport.selectedCandidatePairId", () => {
    const selected = findSelectedCandidatePair(report1);
    expect(selected).not.toBeNull();
    expect(selected!.pair.type).toBe("candidate-pair");
    expect(selected!.local?.candidateType).toBe("host");
    expect(selected!.remote?.candidateType).toBe("host");
  });

  it("classifies the real host/host loopback pair as direct", () => {
    const snapshot = extractWebrtcStatsSnapshot(report1, 0);
    expect(snapshot.transportPath).toBe("direct");
    expect(snapshot.selectedPairId).not.toBeNull();
  });

  it("[present-and-zero must stay 0, the mirror image of §7.6 ⑤] a real loopback currentRoundTripTime of 0 reads as 0, not null -- a real field that is genuinely present with value 0 must never be conflated with a field that was never reported at all", () => {
    const snapshot = extractWebrtcStatsSnapshot(report1, 0);
    expect(snapshot.roundTripTimeMs).toBe(0);
  });

  it("reads the real availableOutgoingBitrate reported on the candidate-pair", () => {
    const snapshot = extractWebrtcStatsSnapshot(report1, 0);
    expect(snapshot.availableOutgoingBitrateBps).not.toBeNull();
    expect(snapshot.availableOutgoingBitrateBps!).toBeGreaterThan(0);
  });

  it("reads real, positive cumulative video counters off inbound-rtp", () => {
    const snapshot = extractWebrtcStatsSnapshot(report1, 0);
    expect(snapshot.videoBytesReceived).not.toBeNull();
    expect(snapshot.videoBytesReceived!).toBeGreaterThan(0);
    expect(snapshot.jitterBufferEmittedCount).not.toBeNull();
    expect(snapshot.jitterBufferEmittedCount!).toBeGreaterThan(0);
  });

  it("[PLAN_CAM_NEXT.md WP-4] reads the real frameWidth/frameHeight/framesPerSecond/framesDecoded off the real inbound-rtp row -- a real 160x120 canvas-captured track at ~15fps, not a guess", () => {
    const snapshot = extractWebrtcStatsSnapshot(report1, 0);
    expect(snapshot.frameWidth).toBe(160);
    expect(snapshot.frameHeight).toBe(120);
    expect(snapshot.framesPerSecond).toBe(15);
    expect(snapshot.framesDecoded).toBe(22);

    const hasAllFourFields = (row: CapturedRow) =>
      typeof row.frameWidth === "number" && typeof row.frameHeight === "number"
      && typeof row.framesPerSecond === "number" && typeof row.framesDecoded === "number";
    const rowsWithAllFour = [...chromiumCapture.report1, ...chromiumCapture.report2, ...chromiumCapture.report3].filter(hasAllFourFields);
    expect(rowsWithAllFour).toHaveLength(3); // one inbound-rtp row per report, matching the task book's "12 处" (4 fields x 3 reports)
  });

  it("[PLAN_CAM_NEXT.md WP-4] framesDecoded (cumulative) keeps climbing across the three real reports, and diffWebrtcStatsSnapshots turns it into a real positive framesDecodedPerSecond -- never a raw cumulative count shown as-is", () => {
    const s1 = extractWebrtcStatsSnapshot(report1, 0);
    const s2 = extractWebrtcStatsSnapshot(report2, 1_500);
    expect(s2.framesDecoded!).toBeGreaterThan(s1.framesDecoded!);
    const rates = diffWebrtcStatsSnapshots(s1, s2);
    expect(rates.framesDecodedPerSecond).not.toBeNull();
    expect(rates.framesDecodedPerSecond!).toBeGreaterThan(0);
  });

  it("[PLAN_CAM_NEXT.md WP-4] toRawStatsSample wraps the real resolution/framerate readings as WebrtcMetric, freshness \"measured\" -- the debug-facing shape a device-info panel would read", () => {
    const s1 = extractWebrtcStatsSnapshot(report1, 0);
    const raw = toRawStatsSample(s1, null);
    expect(raw.frameWidth).toEqual({ value: 160, unit: "px", sampleAt: 0, freshness: "measured" });
    expect(raw.frameHeight).toEqual({ value: 120, unit: "px", sampleAt: 0, freshness: "measured" });
    expect(raw.framesPerSecond).toEqual({ value: 15, unit: "fps", sampleAt: 0, freshness: "measured" });
    // No `rates` supplied (first sample of a series) -- the rate-derived
    // metric must read "unavailable", never a stale or fabricated number.
    expect(raw.framesDecodedPerSecond).toEqual({ value: null, unit: "fps", sampleAt: 0, freshness: "unavailable" });
  });

  it("[genuinely missing, not guessed] videoBytesSent is null: the captured side (pc2) never calls addTrack, so real getStats() has no outbound-rtp report for it at all, on any browser", () => {
    const hasOutboundRtp = chromiumCapture.report1.some((row) => row.type === "outbound-rtp");
    expect(hasOutboundRtp).toBe(false);
    const snapshot = extractWebrtcStatsSnapshot(report1, 0);
    expect(snapshot.videoBytesSent).toBeNull();
  });

  it("computes a real positive receive bitrate and jitter-buffer ratio from two real samples 1.5s apart", () => {
    const s1 = extractWebrtcStatsSnapshot(report1, 0);
    const s2 = extractWebrtcStatsSnapshot(report2, 1_500);
    const rates = diffWebrtcStatsSnapshots(s1, s2);
    expect(rates.videoReceiveBitrateBps).not.toBeNull();
    expect(rates.videoReceiveBitrateBps!).toBeGreaterThan(0);
    expect(rates.jitterBufferDelayMsPerFrame).not.toBeNull();
    expect(rates.jitterBufferDelayMsPerFrame!).toBeGreaterThan(0);
  });

  it("[§7.6 ⑥, measured rather than assumed] a real pc1.restartIce() + renegotiation really does change the selected candidate-pair id in real Chromium", () => {
    const s2 = extractWebrtcStatsSnapshot(report2, 1_500);
    const s3 = extractWebrtcStatsSnapshot(report3, 5_000);
    expect(s3.selectedPairId).not.toBeNull();
    expect(s3.selectedPairId).not.toBe(s2.selectedPairId);
    // Still a real, working direct pair after the restart -- not a fallback
    // to relay or a broken connection.
    expect(s3.transportPath).toBe("direct");
  });

  it("[the central claim behind not treating re-selection as a reset] the real media byte/jitter counters keep climbing across that same real ICE restart", () => {
    const s2 = extractWebrtcStatsSnapshot(report2, 1_500);
    const s3 = extractWebrtcStatsSnapshot(report3, 5_000);
    expect(s3.videoBytesReceived!).toBeGreaterThan(s2.videoBytesReceived!);
    expect(s3.jitterBufferEmittedCount!).toBeGreaterThan(s2.jitterBufferEmittedCount!);
    const rates = diffWebrtcStatsSnapshots(s2, s3);
    expect(rates.videoReceiveBitrateBps).not.toBeNull();
    expect(rates.videoReceiveBitrateBps!).toBeGreaterThan(0);
  });

  it("end to end: feeding the three real reports through the actual series reducer marks the real re-selection as an event, not a gap, and the next sample's rates still compute", () => {
    const s1 = extractWebrtcStatsSnapshot(report1, 0);
    const s2 = extractWebrtcStatsSnapshot(report2, 1_500);
    const s3 = extractWebrtcStatsSnapshot(report3, 5_000);

    let series = createWebrtcStatsSeries("real-capture-session");
    series = appendWebrtcStatsSnapshot(series, s1);
    series = appendWebrtcStatsSnapshot(series, s2);
    series = appendWebrtcStatsSnapshot(series, s3);

    expect(series.entries.map((e) => e.kind)).toEqual(["sample", "sample", "ice-reselected", "sample"]);
    const reselected = series.entries[2]!;
    if (reselected.kind !== "ice-reselected") throw new Error("expected ice-reselected");
    expect(reselected.previousPairId).toBe(s2.selectedPairId);
    expect(reselected.nextPairId).toBe(s3.selectedPairId);

    const lastEntry = series.entries[3]!;
    if (lastEntry.kind !== "sample") throw new Error("expected sample");
    expect(lastEntry.rates?.videoReceiveBitrateBps).not.toBeNull();
    expect(lastEntry.rates!.videoReceiveBitrateBps!).toBeGreaterThan(0);
  });

  it("toRawStatsSample wraps the real numbers as \"measured\" and the genuinely absent send bitrate as \"unavailable\", never 0", () => {
    const snapshot = extractWebrtcStatsSnapshot(report1, 0);
    const raw = toRawStatsSample(snapshot, null);
    expect(raw.roundTripTime).toEqual({ value: 0, unit: "ms", sampleAt: 0, freshness: "measured" });
    expect(raw.videoSendBitrate).toEqual({ value: null, unit: "bps", sampleAt: 0, freshness: "unavailable" });
  });

  it("[PLAN_REF.MD §5.2 rule 4, guards against the fallback ever being re-added] a real receive-only capture has NO remote-inbound-rtp report at all (that stat belongs to the sender), and roundTripTimeMs is still populated -- proving candidate-pair.currentRoundTripTime alone is a sufficient, real source, so there is nothing for a remote-inbound-rtp fallback to ever legitimately reach", () => {
    const anyRemoteInboundRtp = [...chromiumCapture.report1, ...chromiumCapture.report2, ...chromiumCapture.report3].some(
      (row) => row.type === "remote-inbound-rtp",
    );
    expect(anyRemoteInboundRtp).toBe(false);

    const s1 = extractWebrtcStatsSnapshot(report1, 0);
    expect(s1.roundTripTimeMs).not.toBeNull();
    expect(s1.roundTripTimeMs).toBe(0); // real loopback value -- see the dedicated "present-and-zero" test above
  });

  it("known gap, stated rather than papered over: no real Firefox capture exists in this fixture -- a real STUN server and disabling Firefox's mDNS host-candidate obfuscation were both tried (see the capture script's own comment) and neither fixed real Firefox's ICE failure in this sandboxed environment", () => {
    expect(capture.provenance.firefox).toBeNull();
    expect(capture.firefox).toBeNull();
  });

  it("known gap, stated rather than papered over: no real relay-selected pair exists in this fixture -- this project's real TURN access needs minted COTURN credentials this capture script does not hold", () => {
    const anyRelayCandidate = [...chromiumCapture.report1, ...chromiumCapture.report2, ...chromiumCapture.report3].some(
      (row) => row.candidateType === "relay",
    );
    expect(anyRelayCandidate).toBe(false);
  });
});
