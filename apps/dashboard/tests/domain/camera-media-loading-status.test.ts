import { describe, expect, it } from "vitest";
import {
  WAITED_COUNTER_THRESHOLD_MS,
  advanceLiveConnectStep,
  describeLiveConnectStep,
  describeLiveFailure,
  describePlaybackFailureAt,
  describePlaybackLoadStep,
  formatWaited,
  suggestLowerQuality,
  type LiveConnectStep,
  type LiveFailureFacts,
  type LiveTrouble,
  type PlaybackLoadStep,
} from "@/domain/camera/media-loading-status";

// User item: "把加载媒体时的UI也加上正在干什么的提示，不然卡死了都不知道为啥".
// The property that matters is that every distinct wait reads DIFFERENTLY --
// two steps sharing a sentence is exactly the "frozen page" this replaces.

const LIVE_STEPS: LiveConnectStep[] = ["checking-access", "preparing-network", "contacting-camera", "opening-channel", "awaiting-first-frame"];
const PLAYBACK_STEPS: PlaybackLoadStep[] = ["finding-recording", "opening-channel", "loading-player", "reading-file", "seeking", "awaiting-first-frame"];

describe("describeLiveConnectStep", () => {
  it("gives every live step its own sentence", () => {
    const sentences = LIVE_STEPS.map((step) => describeLiveConnectStep(step));
    expect(new Set(sentences).size).toBe(LIVE_STEPS.length);
  });

  it("leads with the retry reason while an automatic retry is running, and still names the step", () => {
    const text = describeLiveConnectStep("opening-channel", "no-data");
    expect(text.startsWith("视频通道没打通")).toBe(true);
    expect(text).toContain(describeLiveConnectStep("opening-channel"));
  });

  it("tells the three automatic retries apart", () => {
    const reasons = (["undecodable", "no-data", "stalled"] as const).map((reason) => describeLiveConnectStep("contacting-camera", reason));
    expect(new Set(reasons).size).toBe(3);
  });
});

describe("advanceLiveConnectStep", () => {
  it("walks the negotiation phases in order", () => {
    let step: LiveConnectStep = "checking-access";
    step = advanceLiveConnectStep(step, { phase: "gathering" });
    expect(step).toBe("preparing-network");
    step = advanceLiveConnectStep(step, { phase: "signaling" });
    expect(step).toBe("contacting-camera");
    step = advanceLiveConnectStep(step, { phase: "answered", connection: "new" });
    expect(step).toBe("opening-channel");
    step = advanceLiveConnectStep(step, { connection: "connected" });
    expect(step).toBe("awaiting-first-frame");
  });

  it("skips straight to waiting for a frame when ICE already finished by the time the answer applies", () => {
    expect(advanceLiveConnectStep("contacting-camera", { phase: "answered", connection: "connected" })).toBe("awaiting-first-frame");
  });

  it("never moves backwards on a later connection-state blip", () => {
    expect(advanceLiveConnectStep("awaiting-first-frame", { connection: "disconnected" })).toBe("awaiting-first-frame");
    expect(advanceLiveConnectStep("awaiting-first-frame", { phase: "gathering" })).toBe("awaiting-first-frame");
  });

  it("ignores a report carrying nothing it understands", () => {
    expect(advanceLiveConnectStep("opening-channel", {})).toBe("opening-channel");
  });
});

describe("describeLiveFailure", () => {
  const facts = (overrides: Partial<LiveFailureFacts>): LiveFailureFacts => ({ cause: "signal-error", httpStatus: null, watchdogReason: null, ...overrides });

  it("says the camera service is not answering for the proxy's own 503, without a code", () => {
    expect(describeLiveFailure(facts({ cause: "signal-rejected", httpStatus: 503 }))).toBe("家里的摄像头服务没有响应");
  });

  it("keeps the status code for any other rejection, so two different faults do not read the same", () => {
    expect(describeLiveFailure(facts({ cause: "signal-rejected", httpStatus: 502 }))).toContain("（502）");
  });

  it("distinguishes undecodable data from no data at all -- different fault, different remedy", () => {
    const undecodable = describeLiveFailure(facts({ cause: "watchdog", watchdogReason: "bytes-without-frames" }));
    const noBytes = describeLiveFailure(facts({ cause: "watchdog", watchdogReason: "no-bytes" }));
    expect(undecodable).not.toBe(noBytes);
    expect(undecodable).toContain("解不出");
    // The fix is offered as a button over the picture (suggestLowerQuality), never as an instruction here.
    expect(undecodable).not.toContain("画质");
  });

  it("covers every failure cause with a non-empty sentence", () => {
    const causes: LiveFailureFacts["cause"][] = [
      "awaiting-approval", "revoked", "probe-network-error", "probe-unexpected-status",
      "signal-rejected", "signal-error", "watchdog", "stall-reconnect-exhausted",
    ];
    for (const cause of causes) expect(describeLiveFailure(facts({ cause })).length).toBeGreaterThan(0);
  });
});

describe("describePlaybackLoadStep / describePlaybackFailureAt", () => {
  it("gives every playback step its own sentence", () => {
    const sentences = PLAYBACK_STEPS.map(describePlaybackLoadStep);
    expect(new Set(sentences).size).toBe(PLAYBACK_STEPS.length);
  });

  it("appends the step a failure happened on, keeping a plain Chinese message intact", () => {
    expect(describePlaybackFailureAt("reading-file", "编码回放暂时不可用。")).toBe("编码回放暂时不可用。（卡在：正在读取录像文件）");
  });

  // What a viewer once saw: playback signal rejected (502): {"error":"..."}（卡在：...）
  it.each([
    "playback signal rejected (502): {\"error\":\"编码回放暂时不可用。\"}",
    "ICE gathering timed out",
    "The play() request was interrupted",
    "source buffer is gone",
    "MEDIA_ELEMENT_ERROR: Format error",
    "",
  ])("never shows developer text to the viewer: %j", (raw) => {
    const shown = describePlaybackFailureAt("opening-channel", raw);
    expect(shown).not.toMatch(/[A-Za-z{}"\\]/);
    expect(shown).toMatch(/[\u4e00-\u9fff]/);
    expect(shown).toContain("（卡在：正在和家里的电脑建立连接）");
  });
});

describe("formatWaited", () => {
  it("stays hidden while a normal load is still inside the threshold", () => {
    expect(formatWaited(0)).toBeNull();
    expect(formatWaited(WAITED_COUNTER_THRESHOLD_MS - 1)).toBeNull();
  });

  it("counts whole seconds once the wait is long enough to be worth showing", () => {
    expect(formatWaited(WAITED_COUNTER_THRESHOLD_MS)).toBe("已等待 3 秒");
    expect(formatWaited(12_900)).toBe("已等待 12 秒");
  });

  it("never renders a nonsense counter for a non-finite elapsed time", () => {
    expect(formatWaited(Number.NaN)).toBeNull();
  });
});

describe("suggestLowerQuality", () => {
  const failed = (facts: Partial<LiveFailureFacts> & Pick<LiveFailureFacts, "cause">): LiveTrouble => ({ kind: "failed", facts: { httpStatus: null, watchdogReason: null, ...facts } });

  it("steps passthrough and 1080p down to 720p, and 720p to 480p, while stalling", () => {
    const stalling: LiveTrouble = { kind: "retrying", retry: "stalled" };
    expect(suggestLowerQuality("passthrough", stalling)).toBe("720");
    expect(suggestLowerQuality("1080", stalling)).toBe("720");
    expect(suggestLowerQuality("720", stalling)).toBe("480");
    expect(suggestLowerQuality("480", stalling)).toBeNull();
  });

  it("offers it for pictures that arrive but cannot be decoded, and after giving up on stalls", () => {
    expect(suggestLowerQuality("1080", failed({ cause: "watchdog", watchdogReason: "bytes-without-frames" }))).toBe("720");
    expect(suggestLowerQuality("1080", failed({ cause: "stall-reconnect-exhausted" }))).toBe("720");
  });

  it("stays quiet where a lower quality cannot help -- the path never opened at all", () => {
    expect(suggestLowerQuality("1080", failed({ cause: "watchdog", watchdogReason: "no-bytes" }))).toBeNull();
    expect(suggestLowerQuality("1080", failed({ cause: "signal-rejected", httpStatus: 503 }))).toBeNull();
    expect(suggestLowerQuality("1080", { kind: "retrying", retry: "no-data" })).toBeNull();
    expect(suggestLowerQuality("1080", null)).toBeNull();
  });
});
