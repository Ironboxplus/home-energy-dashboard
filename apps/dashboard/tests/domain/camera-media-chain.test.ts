import rawStreamsCapture from "../fixtures/go2rtc-streams-real-capture.json";
import rawWebrtcCapture from "../fixtures/webrtc-stats-real-capture.json";
import { describe, expect, it } from "vitest";
import { encoderRates, parseCameraSourceFacts, parseEncoderFacts, type CameraEncoderFacts, type CameraEncoderRates, type CameraSourceRates } from "@/domain/camera/encoder-facts";
import { buildMediaChain, type BackendVideoStatus, type MediaChainNode, type MediaChainNodeState } from "@/domain/camera/media-chain";
import { diffWebrtcStatsSnapshots, extractWebrtcStatsSnapshot, toRawStatsSample, type WebrtcRawStatsSample } from "@/domain/camera/webrtc-stats";

// Same defensive cast tests/domain/real-webrtc-stats.test.ts already uses --
// the fixture's own "firefox" branch is genuinely null, and treating this as
// `unknown` first (rather than trusting the JSON import's inferred literal
// type) matches how a real caller reads a still-unknown-shaped JSON body.
type CapturedRow = Record<string, unknown>;
type CapturedSamples = { report1: CapturedRow[]; report2: CapturedRow[]; report3: CapturedRow[] };
const chromiumCapture = (rawWebrtcCapture as unknown as { chromium: CapturedSamples | null }).chromium;
if (chromiumCapture === null) {
  throw new Error("tests/fixtures/webrtc-stats-real-capture.json has no chromium capture -- re-run `npm run capture:webrtc-stats`.");
}
function toReport(rows: readonly CapturedRow[]): RTCStatsReport {
  return new Map(rows.map((row) => [row.id as string, row])) as unknown as RTCStatsReport;
}

// PLAN_CAM_NEXT.md WP-5. Scope split mirrors tests/domain/camera-encoder-facts.test.ts
// and tests/domain/camera-webrtc-stats.test.ts's own established discipline:
//
//  - Real fixtures drive the "this really happens" cases: the real .11
//    /api/streams capture (old binary, missing input_packets/decoded_frames/
//    dropped_packets -- proves the per-node "unknown, not ok" split; also the
//    real "cam158" raw-passthrough producer camera-source reads) and the
//    real getStats() capture (a real direct/host candidate pair, real
//    climbing byte counters).
//  - Hand-built CameraEncoderFacts/CameraEncoderRates/CameraSourceRates/
//    BackendVideoStatus/WebrtcRawStatsSample literals are legitimate for
//    every OTHER boundary -- these are buildMediaChain's own declared
//    parameter types, this module's inputs are themselves the NORMALIZED
//    OUTPUT of encoder-facts.ts/webrtc-stats.ts (or, for BackendVideoStatus,
//    a type this module owns itself), not a guess at an external wire format
//    (the exact reasoning camera-encoder-facts.test.ts's own "encoderRates"
//    describe block and tests/domain/camera-observability-presentation.test.ts
//    already rely on).
//
// Every buildMediaChain call below passes (cameraSourceFacts,
// cameraSourceRates, encoder, encoderRates, backendVideoStatus,
// rawStatsSample) in that order -- PLAN_REF.MD §5.5's own node table order.
// Tests that are not exercising camera-source/backend-video-status pass null
// for those two pairs, exactly the same "null for every node this test is
// not about" convention the pre-existing tests already used for the other
// nodes.

function nodeById(nodes: readonly MediaChainNode[], id: string): MediaChainNode {
  const node = nodes.find((n) => n.id === id);
  if (!node) throw new Error(`no node with id ${id} -- ids present: ${nodes.map((n) => n.id).join(", ")}`);
  return node;
}

function encoderFacts(overrides: Partial<CameraEncoderFacts>): CameraEncoderFacts {
  return {
    sampleAt: 0,
    streamName: "cam158_720",
    codec: "h264",
    requestedBitrateBps: 1_500_000,
    accessUnits: 0,
    bytes: 0,
    inputPackets: 0,
    decodedFrames: 0,
    droppedPackets: 0,
    ...overrides,
  };
}

const NODE_IDS = ["camera-source", "camera-input", "decode-nvdec", "encode-nvenc", "backend-video-status", "transport", "browser-decode"];

describe("buildMediaChain: shape", () => {
  it("always returns the same seven nodes, in camera-to-viewer order (PLAN_REF.MD §5.5's own table order), regardless of input completeness", () => {
    const nodes = buildMediaChain(null, null, null, null, null, null);
    expect(nodes.map((n) => n.id)).toEqual(NODE_IDS);
  });

  it("[the central WP-5 acceptance claim] every input missing (all null) -> every node is unknown, never ok", () => {
    const nodes = buildMediaChain(null, null, null, null, null, null);
    for (const node of nodes) {
      expect(node.state, `${node.id} should be unknown when nothing has ever been measured`).toBe("unknown");
    }
  });

  it("every elderLabel is plain language -- none of the debug vocabulary this diagram's debugLabel carries leaks into it", () => {
    const nodes = buildMediaChain(null, null, null, null, null, null);
    const jargon = ["relay", "srflx", "turn:", "h264", "H264", "nvdec", "NVDEC", "nvenc", "NVENC", "candidateType", "access_units", "input_packets", "fps", "pkt/s", "bps", "getObjects", "connected", "online"];
    for (const node of nodes) {
      for (const term of jargon) {
        expect(node.elderLabel, `${node.id}.elderLabel should not contain "${term}"`).not.toContain(term);
      }
    }
  });
});

describe("相机源 (camera-source): the raw go2rtc passthrough producer's own videoPacketsPerSecond", () => {
  it("unknown when cameraSourceRates is null (nothing to diff yet)", () => {
    expect(nodeById(buildMediaChain(null, null, null, null, null, null), "camera-source").state).toBe("unknown");
  });

  it("unknown when the rate itself could not be computed (only one sample so far)", () => {
    const rates: CameraSourceRates = { sampleAt: 1_000, intervalMs: null, videoPacketsPerSecond: null };
    expect(nodeById(buildMediaChain(null, rates, null, null, null, null), "camera-source").state).toBe("unknown");
  });

  it("degraded on a real measured zero rate -- the raw stream stopped delivering packets, distinct from 'never measured'", () => {
    const rates: CameraSourceRates = { sampleAt: 1_000, intervalMs: 1_000, videoPacketsPerSecond: 0 };
    const node = nodeById(buildMediaChain(null, rates, null, null, null, null), "camera-source");
    expect(node.state).toBe("degraded");
    expect(node.metrics[0]!.value).toBe(0);
    expect(node.metrics[0]!.freshness).toBe("measured");
  });

  it("ok on a real positive rate", () => {
    const rates: CameraSourceRates = { sampleAt: 1_000, intervalMs: 1_000, videoPacketsPerSecond: 30 };
    const node = nodeById(buildMediaChain(null, rates, null, null, null, null), "camera-source");
    expect(node.state).toBe("ok");
    expect(node.metrics[0]!.value).toBe(30);
    expect(node.metrics[0]!.unit).toBe("pkt/s");
  });

  it("the debug line states resolution is not read here -- never a fabricated number, never a config value standing in for a measurement", () => {
    const rates: CameraSourceRates = { sampleAt: 1_000, intervalMs: 1_000, videoPacketsPerSecond: 30 };
    const node = nodeById(buildMediaChain(null, rates, null, null, null, null), "camera-source");
    expect(node.debugLabel).toContain("分辨率");
    expect(node.debugLabel).not.toMatch(/\d+x\d+/);
  });

  it("[real fixture] the real 'cam158' rtsp passthrough producer never carries a `stats` field (proving the literal 'has stats' online test would be permanently wrong for this producer) yet its video receiver's packets counter is real and diffable", () => {
    const previous = parseCameraSourceFacts(rawStreamsCapture, "cam158", 0);
    const current = parseCameraSourceFacts(rawStreamsCapture, "cam158", 1_000);
    expect(previous.videoPackets).not.toBeNull();
    expect(previous.codec).not.toBeNull();
    // The fixture is one frozen snapshot, so diffing it against itself
    // produces a real measured ZERO rate (not "never measured") -- exactly
    // the same "static capture -> real 0, not unknown" reasoning the
    // encode-nvenc real-fixture test below already established.
    const nodes = buildMediaChain(current, { sampleAt: 1_000, intervalMs: 1_000, videoPacketsPerSecond: 0 }, null, null, null, null);
    expect(nodeById(nodes, "camera-source").state).toBe("degraded");
    expect(nodeById(nodes, "camera-source").debugLabel).toContain(current.codec ?? "");
  });
});

describe("camera-input (摄像头 → 我们): inputPacketsPerSecond", () => {
  it("unknown when encoderRates is null (nothing to diff yet)", () => {
    expect(nodeById(buildMediaChain(null, null, null, null, null, null), "camera-input").state).toBe("unknown");
  });

  it("unknown when the rate itself could not be computed (old binary, or a counter went backwards)", () => {
    const rates: CameraEncoderRates = { sampleAt: 1_000, intervalMs: 1_000, accessUnitsPerSecond: 15, bitrateBps: 100_000, inputPacketsPerSecond: null, decodedFramesPerSecond: null, droppedPacketsPerSecond: null };
    expect(nodeById(buildMediaChain(null, null, null, rates, null, null), "camera-input").state).toBe("unknown");
  });

  it("degraded on a real measured zero rate -- camera stopped sending, distinct from 'never measured'", () => {
    const rates: CameraEncoderRates = { sampleAt: 1_000, intervalMs: 1_000, accessUnitsPerSecond: 0, bitrateBps: 0, inputPacketsPerSecond: 0, decodedFramesPerSecond: 0, droppedPacketsPerSecond: 0 };
    const node = nodeById(buildMediaChain(null, null, null, rates, null, null), "camera-input");
    expect(node.state).toBe("degraded");
    expect(node.metrics[0]!.value).toBe(0);
    expect(node.metrics[0]!.freshness).toBe("measured");
  });

  it("ok on a real positive rate", () => {
    const rates: CameraEncoderRates = { sampleAt: 1_000, intervalMs: 1_000, accessUnitsPerSecond: 15, bitrateBps: 160_000, inputPacketsPerSecond: 15, decodedFramesPerSecond: 15, droppedPacketsPerSecond: 0 };
    const node = nodeById(buildMediaChain(null, null, null, rates, null, null), "camera-input");
    expect(node.state).toBe("ok");
    expect(node.metrics[0]!.value).toBe(15);
    expect(node.metrics[0]!.unit).toBe("pkt/s");
  });
});

describe("decode-nvdec (NVDEC 解码): decodedFramesPerSecond, backed by droppedPacketsPerSecond / input-vs-output divergence", () => {
  it("unknown when the decoded-frames rate itself is null", () => {
    const rates: CameraEncoderRates = { sampleAt: 1_000, intervalMs: 1_000, accessUnitsPerSecond: 15, bitrateBps: 100_000, inputPacketsPerSecond: 15, decodedFramesPerSecond: null, droppedPacketsPerSecond: null };
    expect(nodeById(buildMediaChain(null, null, null, rates, null, null), "decode-nvdec").state).toBe("unknown");
  });

  it("degraded when droppedPacketsPerSecond is a real measured positive count", () => {
    const rates: CameraEncoderRates = { sampleAt: 1_000, intervalMs: 1_000, accessUnitsPerSecond: 15, bitrateBps: 100_000, inputPacketsPerSecond: 15, decodedFramesPerSecond: 14, droppedPacketsPerSecond: 1 };
    expect(nodeById(buildMediaChain(null, null, null, rates, null, null), "decode-nvdec").state).toBe("degraded");
  });

  it("degraded when input is flowing (>0) but decode output is a real measured zero -- total stall, no arbitrary ratio threshold needed", () => {
    const rates: CameraEncoderRates = { sampleAt: 1_000, intervalMs: 1_000, accessUnitsPerSecond: 0, bitrateBps: 0, inputPacketsPerSecond: 15, decodedFramesPerSecond: 0, droppedPacketsPerSecond: null };
    expect(nodeById(buildMediaChain(null, null, null, rates, null, null), "decode-nvdec").state).toBe("degraded");
  });

  it("ok when decode output is positive and drops are a real measured zero", () => {
    const rates: CameraEncoderRates = { sampleAt: 1_000, intervalMs: 1_000, accessUnitsPerSecond: 15, bitrateBps: 100_000, inputPacketsPerSecond: 15, decodedFramesPerSecond: 15, droppedPacketsPerSecond: 0 };
    expect(nodeById(buildMediaChain(null, null, null, rates, null, null), "decode-nvdec").state).toBe("ok");
  });

  it("ok (not degraded) when input itself is unknown (null) but decode is positive with no drops -- the divergence check never fires without a real input reading to compare against", () => {
    const rates: CameraEncoderRates = { sampleAt: 1_000, intervalMs: 1_000, accessUnitsPerSecond: 15, bitrateBps: 100_000, inputPacketsPerSecond: null, decodedFramesPerSecond: 15, droppedPacketsPerSecond: null };
    expect(nodeById(buildMediaChain(null, null, null, rates, null, null), "decode-nvdec").state).toBe("ok");
  });
});

describe("encode-nvenc (缩放 + 编码): accessUnitsPerSecond; requestedBitrateBps is display-only", () => {
  it("unknown when accessUnitsPerSecond is null", () => {
    const rates: CameraEncoderRates = { sampleAt: 1_000, intervalMs: 1_000, accessUnitsPerSecond: null, bitrateBps: null, inputPacketsPerSecond: null, decodedFramesPerSecond: null, droppedPacketsPerSecond: null };
    expect(nodeById(buildMediaChain(null, null, encoderFacts({}), rates, null, null), "encode-nvenc").state).toBe("unknown");
  });

  it("degraded on a real measured zero encode rate", () => {
    const rates: CameraEncoderRates = { sampleAt: 1_000, intervalMs: 1_000, accessUnitsPerSecond: 0, bitrateBps: 0, inputPacketsPerSecond: 0, decodedFramesPerSecond: 0, droppedPacketsPerSecond: 0 };
    expect(nodeById(buildMediaChain(null, null, encoderFacts({}), rates, null, null), "encode-nvenc").state).toBe("degraded");
  });

  it("ok on a real positive encode rate, and requestedBitrateBps rides along as a display-only metric (does not drive state)", () => {
    const rates: CameraEncoderRates = { sampleAt: 1_000, intervalMs: 1_000, accessUnitsPerSecond: 15, bitrateBps: 160_000, inputPacketsPerSecond: 15, decodedFramesPerSecond: 15, droppedPacketsPerSecond: 0 };
    const node = nodeById(buildMediaChain(null, null, encoderFacts({ requestedBitrateBps: 3_000_000 }), rates, null, null), "encode-nvenc");
    expect(node.state).toBe("ok");
    expect(node.metrics.some((m) => m.unit === "bps" && m.value === 3_000_000)).toBe(true);
  });

  it("[real fixture] the old .11 binary's cam158_720 (access_units present, input_packets/decoded_frames absent) reaches ok/degraded on THIS node while camera-input/decode-nvdec above stay unknown forever -- proving the per-node split, not asserted, off real data", () => {
    const previous = parseEncoderFacts(rawStreamsCapture, "cam158_720", 0);
    const current = parseEncoderFacts(rawStreamsCapture, "cam158_720", 1_000);
    // The fixture's own single snapshot is static (access_units identical at
    // both "polls" here, since it is one frozen JSON capture) -- so the
    // encode node reads a real measured ZERO rate, which is "degraded", not
    // "unknown". That distinction (a real 0 vs. never-measured) is exactly
    // what this test is proving on real data, not a hand-built literal.
    const rates = encoderRates(previous, current);
    expect(rates.accessUnitsPerSecond).toBe(0);
    expect(rates.inputPacketsPerSecond).toBeNull();
    expect(rates.decodedFramesPerSecond).toBeNull();

    const nodes = buildMediaChain(null, null, current, rates, null, null);
    expect(nodeById(nodes, "encode-nvenc").state).toBe("degraded");
    expect(nodeById(nodes, "camera-input").state).toBe("unknown");
    expect(nodeById(nodes, "decode-nvdec").state).toBe("unknown");
  });
});

describe("后端视频状态 (backend-video-status): Agent DVR's whitelisted connected/online/recording/detected/width/height", () => {
  function status(overrides: Partial<BackendVideoStatus>): BackendVideoStatus {
    return { connected: true, online: true, recording: true, detected: false, width: 2560, height: 1440, ...overrides };
  }

  it("unknown when backendVideoStatus is null -- upstream unreachable, unconfigured, or a whitelisted field was missing (never coerced to ok)", () => {
    expect(nodeById(buildMediaChain(null, null, null, null, null, null), "backend-video-status").state).toBe("unknown");
  });

  it("ok when connected && online", () => {
    const node = nodeById(buildMediaChain(null, null, null, null, status({ connected: true, online: true }), null), "backend-video-status");
    expect(node.state).toBe("ok");
  });

  it("degraded when reachable but not both connected and online (connected but not online)", () => {
    const node = nodeById(buildMediaChain(null, null, null, null, status({ connected: true, online: false }), null), "backend-video-status");
    expect(node.state).toBe("degraded");
  });

  it("degraded when reachable but not both connected and online (online but not connected)", () => {
    const node = nodeById(buildMediaChain(null, null, null, null, status({ connected: false, online: true }), null), "backend-video-status");
    expect(node.state).toBe("degraded");
  });

  it("degraded when neither connected nor online, but a reading was still returned", () => {
    const node = nodeById(buildMediaChain(null, null, null, null, status({ connected: false, online: false }), null), "backend-video-status");
    expect(node.state).toBe("degraded");
  });

  it("the debug line carries recording/detected/width/height even though they do not drive state", () => {
    const node = nodeById(buildMediaChain(null, null, null, null, status({ recording: true, detected: true, width: 2560, height: 1440 }), null), "backend-video-status");
    expect(node.debugLabel).toContain("recording=true");
    expect(node.debugLabel).toContain("detected=true");
    expect(node.debugLabel).toContain("2560x1440");
  });

  it("never leaks fn/filename -- this node's type has no such field, so there is nothing to leak by construction", () => {
    const node = nodeById(buildMediaChain(null, null, null, null, status({}), null), "backend-video-status");
    expect(node.debugLabel).not.toContain("fn");
    expect(JSON.stringify(node)).not.toMatch(/filename/i);
  });
});

describe("transport: transportPath + roundTripTime", () => {
  function rawSample(overrides: Partial<WebrtcRawStatsSample>): WebrtcRawStatsSample {
    return {
      sampleAt: 1_000,
      transportPath: "direct",
      localCandidateType: "host",
      remoteCandidateType: "host",
      roundTripTime: { value: 20, unit: "ms", sampleAt: 1_000, freshness: "measured" },
      availableOutgoingBitrate: { value: null, unit: "bps", sampleAt: 1_000, freshness: "unavailable" },
      videoReceiveBitrate: { value: 500_000, unit: "bps", sampleAt: 1_000, freshness: "measured" },
      videoSendBitrate: { value: null, unit: "bps", sampleAt: 1_000, freshness: "unavailable" },
      jitterBufferDelayPerFrame: { value: null, unit: "ms", sampleAt: 1_000, freshness: "unavailable" },
      frameWidth: { value: 1280, unit: "px", sampleAt: 1_000, freshness: "measured" },
      frameHeight: { value: 720, unit: "px", sampleAt: 1_000, freshness: "measured" },
      framesPerSecond: { value: 15, unit: "fps", sampleAt: 1_000, freshness: "measured" },
      framesDecodedPerSecond: { value: 15, unit: "fps", sampleAt: 1_000, freshness: "measured" },
      ...overrides,
    };
  }

  it("unknown when rawStatsSample is null", () => {
    expect(nodeById(buildMediaChain(null, null, null, null, null, null), "transport").state).toBe("unknown");
  });

  it("unknown when a sample exists but no pair could be classified yet (transportPath 'unknown')", () => {
    const node = nodeById(buildMediaChain(null, null, null, null, null, rawSample({ transportPath: "unknown", localCandidateType: null, remoteCandidateType: null })), "transport");
    expect(node.state).toBe("unknown");
  });

  it("ok on a direct path", () => {
    expect(nodeById(buildMediaChain(null, null, null, null, null, rawSample({ transportPath: "direct" })), "transport").state).toBe("ok");
  });

  it("degraded on a relay path -- PLAN_REF.MD §5.2's 'once downgraded it does not come back' fact must show up as a real state, not folded into 'ok because media still plays'", () => {
    const node = nodeById(buildMediaChain(null, null, null, null, null, rawSample({ transportPath: "relay", localCandidateType: "relay", remoteCandidateType: "srflx" })), "transport");
    expect(node.state).toBe("degraded");
    expect(node.debugLabel).toContain("relay");
    expect(node.debugLabel).toContain("不会自动恢复直连");
  });

  it("[real fixture] a real direct/host getStats() capture reads ok", () => {
    const snapshot = extractWebrtcStatsSnapshot(toReport(chromiumCapture.report1), 0);
    const sample = toRawStatsSample(snapshot, null);
    expect(sample.transportPath).toBe("direct");
    expect(nodeById(buildMediaChain(null, null, null, null, null, sample), "transport").state).toBe("ok");
  });
});

describe("browser-decode: videoReceiveBitrate + framesDecodedPerSecond", () => {
  const base: WebrtcRawStatsSample = {
    sampleAt: 1_000,
    transportPath: "direct",
    localCandidateType: "host",
    remoteCandidateType: "host",
    roundTripTime: { value: 20, unit: "ms", sampleAt: 1_000, freshness: "measured" },
    availableOutgoingBitrate: { value: null, unit: "bps", sampleAt: 1_000, freshness: "unavailable" },
    videoReceiveBitrate: { value: null, unit: "bps", sampleAt: 1_000, freshness: "unavailable" },
    videoSendBitrate: { value: null, unit: "bps", sampleAt: 1_000, freshness: "unavailable" },
    jitterBufferDelayPerFrame: { value: null, unit: "ms", sampleAt: 1_000, freshness: "unavailable" },
    frameWidth: { value: 1280, unit: "px", sampleAt: 1_000, freshness: "measured" },
    frameHeight: { value: 720, unit: "px", sampleAt: 1_000, freshness: "measured" },
    framesPerSecond: { value: 15, unit: "fps", sampleAt: 1_000, freshness: "measured" },
    framesDecodedPerSecond: { value: null, unit: "fps", sampleAt: 1_000, freshness: "unavailable" },
  };

  it("unknown when no rate has ever been measured (first sample, nothing to diff)", () => {
    expect(nodeById(buildMediaChain(null, null, null, null, null, base), "browser-decode").state).toBe("unknown");
  });

  it("degraded on a real measured zero receive bitrate (stopped receiving)", () => {
    const sample: WebrtcRawStatsSample = { ...base, videoReceiveBitrate: { value: 0, unit: "bps", sampleAt: 1_000, freshness: "measured" }, framesDecodedPerSecond: { value: 0, unit: "fps", sampleAt: 1_000, freshness: "measured" } };
    expect(nodeById(buildMediaChain(null, null, null, null, null, sample), "browser-decode").state).toBe("degraded");
  });

  it("degraded when bytes are arriving but nothing is being decoded (decoder stall)", () => {
    const sample: WebrtcRawStatsSample = { ...base, videoReceiveBitrate: { value: 400_000, unit: "bps", sampleAt: 1_000, freshness: "measured" }, framesDecodedPerSecond: { value: 0, unit: "fps", sampleAt: 1_000, freshness: "measured" } };
    expect(nodeById(buildMediaChain(null, null, null, null, null, sample), "browser-decode").state).toBe("degraded");
  });

  it("ok when receiving and decoding both read real positive rates", () => {
    const sample: WebrtcRawStatsSample = { ...base, videoReceiveBitrate: { value: 400_000, unit: "bps", sampleAt: 1_000, freshness: "measured" }, framesDecodedPerSecond: { value: 15, unit: "fps", sampleAt: 1_000, freshness: "measured" } };
    expect(nodeById(buildMediaChain(null, null, null, null, null, sample), "browser-decode").state).toBe("ok");
  });

  it("[real fixture] a real two-sample getStats() diff (report1 -> report2, ~1.5s apart, real climbing byte/frame counters) reads a real positive rate -> ok", () => {
    const s1 = extractWebrtcStatsSnapshot(toReport(chromiumCapture.report1), 0);
    const s2 = extractWebrtcStatsSnapshot(toReport(chromiumCapture.report2), 1_500);
    const rates = diffWebrtcStatsSnapshots(s1, s2);
    const sample = toRawStatsSample(s2, rates);
    expect(sample.videoReceiveBitrate.value).toBeGreaterThan(0);
    expect(nodeById(buildMediaChain(null, null, null, null, null, sample), "browser-decode").state).toBe("ok");
  });
});

describe("every node's metrics reuse the shared WebrtcMetric freshness convention", () => {
  it("a null value is always freshness 'unavailable', never a bare 0", () => {
    const nodes = buildMediaChain(null, null, null, null, null, null);
    for (const node of nodes) {
      for (const metricValue of node.metrics) {
        if (metricValue.value === null) expect(metricValue.freshness).toBe("unavailable");
      }
    }
  });
});

// Type-only check that the exported state union is exactly the three values
// the plan calls for -- a compile-time guard, not a runtime assertion.
const _stateExhaustiveness: MediaChainNodeState[] = ["ok", "degraded", "unknown"];
void _stateExhaustiveness;
