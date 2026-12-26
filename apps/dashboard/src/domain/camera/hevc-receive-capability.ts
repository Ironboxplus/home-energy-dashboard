/**
 * PLAN_GO2RTC.md §7.8: real Edge 152 (headed, scripts/probe-real-browser-hevc.mjs)
 * supports HEVC fine in WebCodecs, but does NOT list `video/H265` in
 * `RTCRtpReceiver.getCapabilities("video")` -- Chrome and Brave do. Those are
 * two independent decode pipelines, and this module only ever answers the
 * WebRTC-receive one. The live passthrough tier (camera-quality-selector.tsx's
 * "原画 · 直通不转码") sends the camera's own H.265 stream unmodified over
 * WebRTC; a browser that does not list H.265 here cannot negotiate video for
 * it at all, independent of whether it could decode the bytes some other way.
 *
 * This is a CAPABILITY check, not camera-live-preview.tsx's existing
 * `hevcExcludedRef` SYMPTOM check ("bytes arrived, no frames came out"). The
 * symptom check presupposes negotiation already succeeded; a browser that
 * declines H.265 at the SDP level produces a different symptom (no usable
 * video codec in common at all), most likely surfacing as a generic no-bytes
 * failure the symptom check was never built to recognise -- §7.8's own
 * finding: "a symptom-based capability check only ever covers the symptom it
 * was built from". Both checks stay: this one runs up front, before any
 * negotiation is attempted; hevcExcludedRef remains the backstop for
 * capabilities reported optimistically, or negotiation failures unrelated to
 * codecs entirely -- the same reasoning session.go:229-234 gives for keeping
 * the pacer and the writability gate as separate limits on separate
 * quantities, applied here to two separate signals about the same outcome.
 */

const HEVC_MIME_TYPE = /^video\/(h265|hevc)$/i;

/**
 * Pure: does this codec list include an H.265/HEVC entry? Takes the
 * already-extracted codec list (rather than an RTCRtpCapabilities object)
 * so it is unit-testable without mocking the WebRTC global -- the same split
 * live-whep-session.ts's hideHevcFromOffer keeps between "read the browser's
 * answer" and "decide what it means".
 */
export function listIncludesH265(codecs: readonly { readonly mimeType: string }[]): boolean {
  return codecs.some((codec) => HEVC_MIME_TYPE.test(codec.mimeType));
}

/**
 * Whether THIS browser can negotiate to RECEIVE H.265 over WebRTC at all --
 * queried once, synchronously, no network round trip. `null` means the query
 * itself is unavailable (a very old browser, or no WebRTC support at all),
 * which this module treats as "unknown, do not disable" -- the same
 * fail-open posture live-whep-session.ts's hideHevcFromOffer already takes
 * when `setCodecPreferences` does not exist: best-effort capability
 * narrowing, not a gate that gets stricter the less it actually knows.
 */
export function browserSupportsH265Receive(): boolean | null {
  if (typeof RTCRtpReceiver === "undefined" || typeof RTCRtpReceiver.getCapabilities !== "function") return null;
  const capabilities = RTCRtpReceiver.getCapabilities("video");
  if (!capabilities) return null;
  return listIncludesH265(capabilities.codecs);
}
