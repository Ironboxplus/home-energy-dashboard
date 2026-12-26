import { afterEach, describe, expect, it } from "vitest";
import { browserSupportsH265Receive, listIncludesH265 } from "@/domain/camera/hevc-receive-capability";

// PLAN_GO2RTC.md §7.8: real Chrome/Brave list `video/H265` in
// RTCRtpReceiver.getCapabilities("video"); real Edge does not, while still
// decoding HEVC fine through the unrelated WebCodecs pipeline.
//
// listIncludesH265 below is pure (no browser global involved at all) and
// needs nothing special. browserSupportsH265Receive reads the WebRTC global
// RTCRtpReceiver, which this vitest environment ("node", vitest.config.ts)
// does not provide at all -- there is no real implementation of it to call
// in a non-browser process, unlike e.g. fetch or an HTTP server, so this is
// not a case of choosing a fake over a real collaborator; there is no real
// collaborator reachable from here. That is exactly why
// tests/e2e/camera-live-preview-hevc-capability-chrome.spec.ts and
// ...-edge.spec.ts exist, running headed against real installed Chrome and
// real installed Edge (PLAN_GO2RTC.md §7.8 / 任务 #19).
//
// Claim-by-claim split (2026-09-10 audit) of what this file used to assert
// by stubbing the global RTCRtpReceiver via vitest's mocking API:
//   1. "returns true for Chrome/Brave's real shape" -- DELETED here. Proven
//      for real by the Chrome spec's "passthrough stays enabled" assertion:
//      that assertion is only true if browserSupportsH265Receive() returned
//      true in that real browser, so a fake reproducing the same codec list
//      would only be re-proving a fact the e2e run already establishes
//      end-to-end, against the real API, in the real browser.
//   2. "returns false for Edge's real shape" -- DELETED here. Proven for
//      real by the Edge spec's "原画 · 直通不转码 is disabled" assertion, same
//      reasoning: only true if browserSupportsH265Receive() returned false
//      in real Edge.
//   3. "returns null when RTCRtpReceiver does not exist at all", "...exists
//      but getCapabilities is not a function", "...getCapabilities answers
//      null", and "queries capabilities for video specifically" -- KEPT
//      below. No real, currently-relevant browser exhibits any of these
//      shapes (every browser this feature targets has a working
//      RTCRtpReceiver.getCapabilities), so e2e cannot cover them and never
//      will; they are this function's own defensive branches (an unknown
//      capability query must fail open, never crash, and must ask about
//      "video" specifically), not a fact about any real browser to go
//      capture. Exercised via direct assignment to the global this function
//      actually reads at runtime -- not a mocking-library stand-in for a
//      real collaborator, since none exists here to stand in for.

describe("listIncludesH265", () => {
  it("finds an H265 entry among other codecs, case-insensitively and regardless of position", () => {
    expect(listIncludesH265([{ mimeType: "video/VP8" }, { mimeType: "video/h265" }, { mimeType: "video/AV1" }])).toBe(true);
    expect(listIncludesH265([{ mimeType: "video/H265" }])).toBe(true);
  });

  it("also matches the HEVC spelling some stacks use instead of H265", () => {
    expect(listIncludesH265([{ mimeType: "video/HEVC" }])).toBe(true);
  });

  it("returns false for a codec list with no HEVC entry -- Edge's real shape", () => {
    expect(listIncludesH265([{ mimeType: "video/VP8" }, { mimeType: "video/H264" }, { mimeType: "video/AV1" }, { mimeType: "video/VP9" }])).toBe(false);
  });

  it("returns false for an empty list", () => {
    expect(listIncludesH265([])).toBe(false);
  });

  it("does not match a substring or unrelated mimeType that merely contains the letters", () => {
    // Guards against a careless regex (e.g. /h265/i with no anchors) that
    // would also match something like "video/x-h265-extended" or
    // "audio/h265-unrelated".
    expect(listIncludesH265([{ mimeType: "video/x-h265-experimental" }])).toBe(false);
    expect(listIncludesH265([{ mimeType: "audio/h265" }])).toBe(false);
  });

  it("requires the mimeType to be exactly video/h265 or video/hevc, not merely contain it as a substring", () => {
    // No real RTCRtpCodecCapability reports a suffixed variant like this, but
    // the match must still be an equality check, not a "contains" check --
    // an unanchored /video\/(h265|hevc)/i would wrongly accept this.
    expect(listIncludesH265([{ mimeType: "video/h265oops" }])).toBe(false);
  });
});

describe("browserSupportsH265Receive", () => {
  // Not vitest's mocking API: this is a direct, restorable assignment to the
  // exact global the function under test reads (globalThis.RTCRtpReceiver), which
  // vitest's "node" environment leaves undefined by default -- the same
  // starting state a very old or non-WebRTC runtime would have for real.
  const globalScope = globalThis as unknown as { RTCRtpReceiver?: unknown };
  const hadOwnProperty = Object.prototype.hasOwnProperty.call(globalScope, "RTCRtpReceiver");
  const original = globalScope.RTCRtpReceiver;

  afterEach(() => {
    if (hadOwnProperty) globalScope.RTCRtpReceiver = original;
    else delete globalScope.RTCRtpReceiver;
  });

  it("returns null when RTCRtpReceiver does not exist at all -- unknown, not unsupported", () => {
    delete globalScope.RTCRtpReceiver;
    expect(browserSupportsH265Receive()).toBeNull();
  });

  it("returns null when RTCRtpReceiver exists but getCapabilities is not a function", () => {
    globalScope.RTCRtpReceiver = {};
    expect(browserSupportsH265Receive()).toBeNull();
  });

  it("returns null when getCapabilities itself answers null", () => {
    globalScope.RTCRtpReceiver = { getCapabilities: () => null };
    expect(browserSupportsH265Receive()).toBeNull();
  });

  it('queries capabilities for "video" specifically, not some other kind', () => {
    const kindsQueried: string[] = [];
    globalScope.RTCRtpReceiver = {
      getCapabilities: (kind: string) => {
        kindsQueried.push(kind);
        return kind === "video" ? { codecs: [{ mimeType: "video/H265" }] } : { codecs: [] };
      },
    };
    browserSupportsH265Receive();
    expect(kindsQueried).toEqual(["video"]);
  });
});
