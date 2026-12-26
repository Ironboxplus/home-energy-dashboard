import { describe, expect, it } from "vitest";
import { CAMERA_RECORDING_VIDEO, isHardwareDecode, recordingDecodingConfiguration, videoContentType } from "@/domain/camera/recording-decode";

describe("videoContentType", () => {
  it("keeps only the video codec of a recording with sound", () => {
    expect(videoContentType('video/mp4; codecs="hvc1.1.6.L150.90,mp4a.40.2"')).toBe('video/mp4; codecs="hvc1.1.6.L150.90"');
  });

  it("finds the video codec when the audio one comes first", () => {
    expect(videoContentType('video/mp4; codecs="mp4a.40.2, avc1.64002a"')).toBe('video/mp4; codecs="avc1.64002a"');
  });

  it("handles a video-only file", () => {
    expect(videoContentType('video/mp4; codecs="hev1.1.6.L150.90"')).toBe('video/mp4; codecs="hev1.1.6.L150.90"');
  });

  it("is null without a codecs parameter or without a video codec", () => {
    expect(videoContentType("video/mp4")).toBeNull();
    expect(videoContentType('video/mp4; codecs="mp4a.40.2"')).toBeNull();
  });
});

describe("recordingDecodingConfiguration", () => {
  it("asks about the camera's picture through Media Source", () => {
    expect(recordingDecodingConfiguration('video/mp4; codecs="hvc1.1.6.L150.90,mp4a.40.2"')).toEqual({
      type: "media-source",
      video: { contentType: 'video/mp4; codecs="hvc1.1.6.L150.90"', ...CAMERA_RECORDING_VIDEO },
    });
  });

  it("is null when there is no video codec to ask about", () => {
    expect(recordingDecodingConfiguration('video/mp4; codecs="mp4a.40.2"')).toBeNull();
  });
});

describe("isHardwareDecode", () => {
  it("needs both supported and power-efficient", () => {
    expect(isHardwareDecode({ supported: true, powerEfficient: true })).toBe(true);
    expect(isHardwareDecode({ supported: true, powerEfficient: false })).toBe(false);
    expect(isHardwareDecode({ supported: false, powerEfficient: false })).toBe(false);
  });
});
