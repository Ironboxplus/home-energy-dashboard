/**
 * Whether a recording may play in this device's own <video> (user,
 * 2026-09-28: "设备应该是始终硬件解码"). A `copy` stream plays the camera's H.265
 * as-is; it is only allowed where the browser both takes it through Media
 * Source AND says the decode is hardware (MediaCapabilities `powerEfficient`).
 * Everything else gets go2rtc's NVENC H.264 (`h264` stream variant), which
 * every device decodes in hardware -- never a software decoder.
 */

/**
 * What the camera records (Agent DVR passes the main stream through
 * untouched): 2560x1440 at 15 fps, ~3.3 Mbps measured, rounded up. The fMP4
 * index carries no picture size, and the camera is the only source.
 */
export const CAMERA_RECORDING_VIDEO = { width: 2560, height: 1440, framerate: 15, bitrate: 4_000_000 } as const;

/** What a `copy` stream of the camera's recordings declares (HEVC main, level 5.0, + AAC LC): asked of the browser before the stream exists. */
export const RECORDING_HEVC_MIME = 'video/mp4; codecs="hvc1.1.6.L150.90,mp4a.40.2"';

const VIDEO_CODEC = /^(hvc1|hev1|avc1|avc3|av01|vp09)\b/i;

/**
 * `video/mp4; codecs="hvc1.1.6.L150.90,mp4a.40.2"` -> `video/mp4;
 * codecs="hvc1.1.6.L150.90"`: MediaCapabilities asks about one video codec
 * at a time. Null when the file has no video codec this recognises.
 */
export function videoContentType(mimeType: string): string | null {
  const container = mimeType.split(";")[0]?.trim();
  const codecs = /codecs\s*=\s*"?([^"]*)"?/i.exec(mimeType)?.[1];
  if (!container || !codecs) return null;
  const video = codecs.split(",").map((codec) => codec.trim()).find((codec) => VIDEO_CODEC.test(codec));
  return video ? `${container}; codecs="${video}"` : null;
}

/** The MediaCapabilities query for one recording, or null when there is nothing to ask. */
export function recordingDecodingConfiguration(mimeType: string): MediaDecodingConfiguration | null {
  const contentType = videoContentType(mimeType);
  if (!contentType) return null;
  return { type: "media-source", video: { contentType, ...CAMERA_RECORDING_VIDEO } };
}

/** Supported alone is not enough: a software decode is exactly what this rules out. */
export function isHardwareDecode(info: Pick<MediaCapabilitiesDecodingInfo, "supported" | "powerEfficient">): boolean {
  return info.supported && info.powerEfficient;
}
