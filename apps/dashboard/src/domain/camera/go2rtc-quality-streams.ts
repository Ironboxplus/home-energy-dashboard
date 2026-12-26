// The one map from a viewer-chosen `quality` value to the go2rtc stream name
// that serves it -- moved out of app/api/v1/camera/signal/route.ts (task #18)
// so it can be imported, not retyped, by the two things that must never
// drift from it silently:
//
//   - tests/integration/go2rtc-stream-parity.test.ts, which checks these
//     values are all real stream names in deploy/camera-go2rtc/go2rtc.yaml.example.
//   - apps/dashboard/scripts/preflight-go2rtc-streams.ts, which asks a LIVE
//     go2rtc host whether each of these names actually resolves, before a
//     deploy changes which one the dashboard defaults to.
//
// Both are the same self-referential trap task #15 closed for
// compose.yaml/env.ts, on its third edge (PLAN_GO2RTC.md §9): that task was
// "code vs. a deploy file", this is "code vs. another machine's runtime
// config", and the fix is the same shape -- read the real value once, from
// the one place that defines it, instead of hand-copying a list of names
// that a check would then compare against itself. The 2026-09-09 near-miss
// this exists to prevent: the dashboard's default quality tier pointed at
// `cam158_720`, `.11` still ran the old single-stream `go2rtc.yaml` with no
// such stream, and only the accident of the container image being built
// before the quality-tier feature landed kept every viewer from a 404
// instead of a picture.
//
// No "server-only" and no other imports here, on purpose: both consumers
// above run as plain Node (the test under vitest, the script under
// `node --import tsx`), outside Next's server graph entirely.
// route.ts's own "server-only" marker exists to poison a DIFFERENT failure
// mode (this map leaking into a browser bundle) that has nothing to do with
// either of them, and importing route.ts itself from a bare Node script
// would hit that poison pill immediately (server-only's package throws
// unconditionally on import, relying on Next's bundler to alias it away --
// a bundler neither the test runner nor a standalone script provides).

/**
 * PLAN_CAMERA_QUALITY.md §2: the only path from an untrusted query string to
 * the go2rtc `src` name that ends up on the upstream URL. The browser never
 * gets to name a go2rtc stream directly -- every value here is one of the
 * four streams deploy/camera-go2rtc/go2rtc.yaml.example defines (passthrough
 * = cam158_hd, cam158's zero-transcode picture plus the camera's sound as
 * Opus; the other three are fixed-bitrate H.264 tiers with the same sound).
 */
export const QUALITY_TO_STREAM: Readonly<Record<string, string | undefined>> = {
  passthrough: "cam158_hd",
  "1080": "cam158_1080",
  "720": "cam158_720",
  "480": "cam158_480",
};

// PLAN_CAMERA_QUALITY.md §2's explicit choice, not a carry-over of go2rtc's
// own OLD per-viewer codec negotiation: before this feature, an HEVC-capable
// browser got cam158's producer 0 (full-resolution passthrough) automatically
// and every other browser fell through to producer 1 (720p H.264) -- exactly
// the split this plan exists to remove, because passthrough is the path
// measured undeliverable off the home LAN (PLAN_CAMERA_QUALITY.md's table:
// H.265 2560x1440 passthrough, 13-19 PLIs, 0 frames decoded, from a real
// remote browser). Defaulting every viewer who doesn't ask for something
// else to the same fixed 720p tier makes that a deliberate choice instead of
// an accident of which codec their browser happened to advertise.
export const DEFAULT_QUALITY = "720";
