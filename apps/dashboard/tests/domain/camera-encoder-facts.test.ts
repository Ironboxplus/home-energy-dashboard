import rawStreamsCapture from "../fixtures/go2rtc-streams-real-capture.json";
import { describe, expect, it } from "vitest";
import {
  cameraSourceRates,
  classifyEncoderHealth,
  encoderRates,
  parseCameraSourceFacts,
  parseEncoderFacts,
  summarizeEncoderHealthForElder,
  type CameraEncoderFacts,
  type CameraSourceFacts,
} from "@/domain/camera/encoder-facts";

// PLAN_CAM_NEXT.md WP-4. Scope split mirrors domain/camera/webrtc-stats.ts's
// own real-webrtc-stats.test.ts / camera-webrtc-stats.test.ts split:
//
//  - parseEncoderFacts reads raw, external go2rtc JSON -- exercised ONLY
//    against the REAL capture below (tests/fixtures/go2rtc-streams-real-capture.json,
//    pulled live off `.11` 2026-09-10 by the team lead), never a hand-built
//    literal claiming to be what go2rtc's /api/streams returns. A Map/object
//    claiming to be a real upstream's JSON is the same "fake executor wearing
//    a fixture's clothes" the team lead already ruled out for RTCStatsReport
//    (JOURNAL.md 2026-09-10 续十一) -- the discipline applies just as much to
//    a second external system's wire format.
//  - encoderRates / classifyEncoderHealth / summarizeEncoderHealthForElder
//    consume CameraEncoderFacts -- this module's OWN normalized output, not a
//    guess at an external shape -- so hand-built CameraEncoderFacts literals
//    below are exactly as legitimate as camera-webrtc-stats.test.ts's
//    hand-built WebrtcStatsSnapshot literals.

describe("parseEncoderFacts against the real .11 /api/streams capture", () => {
  it("cam158_720 (the real ACTIVE tier, real consumer attached): reads codec/access_units/bytes/requested_bitrate straight off the real receivers+stats -- and never touches a `url` field, because the active producer does not have one", () => {
    const facts = parseEncoderFacts(rawStreamsCapture, "cam158_720", 1_000);
    expect(facts.streamName).toBe("cam158_720");
    expect(facts.sampleAt).toBe(1_000);
    expect(facts.codec).toBe("h264");
    expect(facts.accessUnits).toBe(117);
    expect(facts.bytes).toBe(1_525_342);
    // Fact: requested_bitrate_bps is REAL and PRESENT in this capture, with
    // value 0 (the control loop has not asked for a change) -- this must
    // stay 0, not null. Present-and-zero is a different fact from missing.
    expect(facts.requestedBitrateBps).toBe(0);
  });

  it("[the central hard-constraint-5 claim] the three loss-attribution counters are genuinely absent from this real (pre-BUG-7-fix binary) capture -- they parse as null, never 0", () => {
    const facts = parseEncoderFacts(rawStreamsCapture, "cam158_720", 0);
    const raw = rawStreamsCapture as unknown as { cam158_720: { producers: [{ stats: Record<string, unknown> }] } };
    // Prove the absence is real, not an artifact of this test's own reading:
    expect(Object.keys(raw.cam158_720.producers[0].stats)).not.toContain("input_packets");
    expect(facts.inputPackets).toBeNull();
    expect(facts.decodedFrames).toBeNull();
    expect(facts.droppedPackets).toBeNull();
  });

  it("idle tiers (cam158_1080/cam158_480/cam158_nvenc: config-only producer, only a `url` field, no consumer ever connected) parse as entirely null, including codec -- never reading resolution/bitrate back out of the url string", () => {
    for (const streamName of ["cam158_1080", "cam158_480", "cam158_nvenc"]) {
      const facts = parseEncoderFacts(rawStreamsCapture, streamName, 0);
      expect(facts.codec, `${streamName}.codec`).toBeNull();
      expect(facts.requestedBitrateBps, `${streamName}.requestedBitrateBps`).toBeNull();
      expect(facts.accessUnits, `${streamName}.accessUnits`).toBeNull();
      expect(facts.bytes, `${streamName}.bytes`).toBeNull();
      expect(facts.inputPackets, `${streamName}.inputPackets`).toBeNull();
      expect(facts.decodedFrames, `${streamName}.decodedFrames`).toBeNull();
      expect(facts.droppedPackets, `${streamName}.droppedPackets`).toBeNull();
    }
  });

  it("the raw camera source (\"cam158\": an rtsp producer, H265 passthrough, real receivers+bytes_recv but no nvenc `stats` object at all -- a fourth, distinct shape from both the active-nvenc and idle-nvenc cases above) reads whatever codec its receivers report and null for every encoder-only counter, never fabricating encoder stats for a stream nvenc never touches", () => {
    const facts = parseEncoderFacts(rawStreamsCapture, "cam158", 0);
    // format_name is "rtsp", not "nvenc" -- this producer has no `stats` field
    // at all (that field only exists on pkg/nvenc.Producer's own MarshalJSON),
    // so every stats-derived reading must be null, not 0.
    expect(facts.requestedBitrateBps).toBeNull();
    expect(facts.accessUnits).toBeNull();
    expect(facts.bytes).toBeNull();
    expect(facts.inputPackets).toBeNull();
    expect(facts.decodedFrames).toBeNull();
    expect(facts.droppedPackets).toBeNull();
    // codec still reads honestly off this producer's OWN real receivers
    // (video/hevc, skipping the audio/aac receiver ahead of it in the
    // array) -- this is the camera's real passthrough codec, not a nvenc
    // encoder's, and nothing here claims it is one.
    expect(facts.codec).toBe("hevc");
  });

  it("a stream name absent from the snapshot entirely (e.g. querying a tier that was never configured) parses as entirely null rather than throwing", () => {
    const facts = parseEncoderFacts(rawStreamsCapture, "cam158_does_not_exist", 0);
    expect(facts.codec).toBeNull();
    expect(facts.accessUnits).toBeNull();
  });

  it("also accepts the single-stream shape /api/streams?src=cam158_720 actually returns (unwrapped, no outer name key) -- the shape the observability route's own already-fetched snapshot is in", () => {
    const singleStreamShape = (rawStreamsCapture as { cam158_720: unknown }).cam158_720;
    const facts = parseEncoderFacts(singleStreamShape, "cam158_720", 0);
    expect(facts.codec).toBe("h264");
    expect(facts.accessUnits).toBe(117);
  });

  it("handles null/undefined/malformed input defensively rather than throwing", () => {
    expect(parseEncoderFacts(null, "cam158_720", 0).codec).toBeNull();
    expect(parseEncoderFacts(undefined, "cam158_720", 0).codec).toBeNull();
    expect(parseEncoderFacts("not an object", "cam158_720", 0).codec).toBeNull();
    expect(parseEncoderFacts({ cam158_720: { producers: "not an array" } }, "cam158_720", 0).codec).toBeNull();
  });
});

function facts(overrides: Partial<CameraEncoderFacts>): CameraEncoderFacts {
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

describe("encoderRates (own-normalized-output reducer, hand-built samples legitimate)", () => {
  it("computes real per-second rates from two samples 1000ms apart", () => {
    const previous = facts({ sampleAt: 0, accessUnits: 0, bytes: 0, inputPackets: 0, decodedFrames: 0, droppedPackets: 0 });
    const current = facts({ sampleAt: 1_000, accessUnits: 15, bytes: 20_000, inputPackets: 15, decodedFrames: 15, droppedPackets: 0 });
    const rates = encoderRates(previous, current);
    expect(rates.intervalMs).toBe(1_000);
    expect(rates.accessUnitsPerSecond).toBe(15);
    expect(rates.bitrateBps).toBe(160_000);
    expect(rates.inputPacketsPerSecond).toBe(15);
    expect(rates.decodedFramesPerSecond).toBe(15);
    expect(rates.droppedPacketsPerSecond).toBe(0);
  });

  it("a counter going backwards (two different producer lifetimes) is not comparable -- null, not a negative rate", () => {
    const previous = facts({ sampleAt: 0, accessUnits: 500 });
    const current = facts({ sampleAt: 1_000, accessUnits: 10 });
    expect(encoderRates(previous, current).accessUnitsPerSecond).toBeNull();
  });

  it("either sample missing a counter (null, e.g. old binary) makes that rate null, never a fabricated number", () => {
    const previous = facts({ sampleAt: 0, inputPackets: null });
    const current = facts({ sampleAt: 1_000, inputPackets: 15 });
    expect(encoderRates(previous, current).inputPacketsPerSecond).toBeNull();
  });
});

describe("classifyEncoderHealth / summarizeEncoderHealthForElder (§0/§10③ three states)", () => {
  it("all three loss-attribution counters null -> unmeasured -> 尚无实测数据 (never 0, never 画面正常)", () => {
    const health = classifyEncoderHealth({ inputPackets: null, decodedFrames: null, droppedPackets: null });
    expect(health).toBe("unmeasured");
    expect(summarizeEncoderHealthForElder(health)).toBe("尚无实测数据");
  });

  it("counters present, droppedPackets is a real measured 0 -> healthy -> 画面正常", () => {
    const health = classifyEncoderHealth({ inputPackets: 150, decodedFrames: 150, droppedPackets: 0 });
    expect(health).toBe("healthy");
    expect(summarizeEncoderHealthForElder(health)).toBe("画面正常");
  });

  it("droppedPackets is a real measured positive count -> degraded -> 画面有丢失", () => {
    const health = classifyEncoderHealth({ inputPackets: 150, decodedFrames: 120, droppedPackets: 30 });
    expect(health).toBe("degraded");
    expect(summarizeEncoderHealthForElder(health)).toBe("画面有丢失");
  });

  it("[the WP-4 acceptance claim] the REAL cam158_720 capture (old binary) classifies as unmeasured end to end, not healthy -- parsed straight off the real fixture, not a hand-built literal", () => {
    const parsed = parseEncoderFacts(rawStreamsCapture, "cam158_720", 0);
    const health = classifyEncoderHealth(parsed);
    expect(health).toBe("unmeasured");
    expect(summarizeEncoderHealthForElder(health)).toBe("尚无实测数据");
  });
});

// PLAN_CAM_NEXT.md WP-5's "相机源" node (added on team-lead review,
// 2026-09-11): parseCameraSourceFacts/cameraSourceRates read the RAW
// passthrough stream ("cam158"), a genuinely different producer shape from
// every case above (rtsp format, no `stats` object at all, `url` present
// even though real receivers/bytes/packets are also present -- unlike an
// nvenc producer, where fact 1 above means url and stats are mutually
// exclusive).
describe("parseCameraSourceFacts / cameraSourceRates against the real .11 capture's \"cam158\" entry", () => {
  it("reads the real hevc passthrough producer's codec and video receiver counters", () => {
    const facts = parseCameraSourceFacts(rawStreamsCapture, "cam158", 0);
    expect(facts.streamName).toBe("cam158");
    expect(facts.codec).toBe("hevc");
    expect(facts.videoPackets).toBe(3_402);
    expect(facts.videoBytes).toBe(3_803_126);
  });

  it("a stream name with no producer at all (idle nvenc tier, or a name that does not exist) parses as entirely null, not throwing", () => {
    for (const streamName of ["cam158_1080", "cam158_does_not_exist"]) {
      const facts = parseCameraSourceFacts(rawStreamsCapture, streamName, 0);
      expect(facts.codec, streamName).toBeNull();
      expect(facts.videoPackets, streamName).toBeNull();
      expect(facts.videoBytes, streamName).toBeNull();
    }
  });

  it("also accepts the single-stream shape a filtered /api/streams?src=cam158 would return (unwrapped, no outer name key)", () => {
    const singleStreamShape = (rawStreamsCapture as { cam158: unknown }).cam158;
    const facts = parseCameraSourceFacts(singleStreamShape, "cam158", 0);
    expect(facts.codec).toBe("hevc");
    expect(facts.videoPackets).toBe(3_402);
  });

  it("handles null/undefined/malformed input defensively rather than throwing", () => {
    expect(parseCameraSourceFacts(null, "cam158", 0).codec).toBeNull();
    expect(parseCameraSourceFacts(undefined, "cam158", 0).codec).toBeNull();
    expect(parseCameraSourceFacts({ cam158: { producers: "not an array" } }, "cam158", 0).codec).toBeNull();
  });
});

function sourceFacts(overrides: Partial<CameraSourceFacts>): CameraSourceFacts {
  return { sampleAt: 0, streamName: "cam158", codec: "hevc", videoPackets: 0, videoBytes: 0, ...overrides };
}

describe("cameraSourceRates (own-normalized-output reducer, hand-built samples legitimate)", () => {
  it("computes a real per-second packet rate from two samples 1000ms apart", () => {
    const previous = sourceFacts({ sampleAt: 0, videoPackets: 1_000 });
    const current = sourceFacts({ sampleAt: 1_000, videoPackets: 1_015 });
    expect(cameraSourceRates(previous, current).videoPacketsPerSecond).toBe(15);
  });

  it("a real measured zero rate (two identical cumulative readings) is 0, not null -- the camera stopped delivering NEW packets this interval", () => {
    const previous = sourceFacts({ sampleAt: 0, videoPackets: 3_402 });
    const current = sourceFacts({ sampleAt: 1_000, videoPackets: 3_402 });
    expect(cameraSourceRates(previous, current).videoPacketsPerSecond).toBe(0);
  });

  it("a counter going backwards (go2rtc restarted, producer reset) is not comparable -- null, not a negative rate", () => {
    const previous = sourceFacts({ sampleAt: 0, videoPackets: 5_000 });
    const current = sourceFacts({ sampleAt: 1_000, videoPackets: 10 });
    expect(cameraSourceRates(previous, current).videoPacketsPerSecond).toBeNull();
  });

  it("either sample missing the counter (producer not found that poll) makes the rate null, never fabricated", () => {
    const previous = sourceFacts({ sampleAt: 0, videoPackets: null });
    const current = sourceFacts({ sampleAt: 1_000, videoPackets: 15 });
    expect(cameraSourceRates(previous, current).videoPacketsPerSecond).toBeNull();
  });
});
