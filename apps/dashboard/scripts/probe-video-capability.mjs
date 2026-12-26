// Capability probe, not a test. It asks each engine directly what it can
// decode, rather than inferring it from a failing assertion -- those two
// answers differ, and only the direct one tells us whether a viewer's phone can
// play a recording at all.
//
// Run: node scripts/probe-video-capability.mjs [origin]
// The origin must be a secure context (localhost counts); WebCodecs is not
// exposed otherwise, and probing on a non-secure page would report a false
// "unsupported" that says nothing about the real device.

import { chromium, webkit, firefox } from "playwright";

const origin = process.argv[2] ?? "http://127.0.0.1:3100";

// The codec strings that matter here, and why each one is in the list:
//
// hvc1/hev1 .1.6.L150.B0 -- HEVC Main, level 5.0. This is what Agent DVR
//   actually writes: `ffprobe` on a real recording reports hevc / Main /
//   level 150 / 2560x1440. Tier 1 hands those bytes to Movi unchanged, so this
//   single line decides whether tier 1 can work on a given device.
// avc1.42E01E / avc1.4D401F -- H.264 Baseline 3.0 and Main 3.1. Tier 2 encodes
//   with nvenc and the live path's rung 1 template already picks h264, so this
//   is the fallback's decode requirement.
const codecs = [
  { label: "HEVC Main L5.0 (hvc1)", codec: "hvc1.1.6.L150.B0", width: 2560, height: 1440 },
  { label: "HEVC Main L5.0 (hev1)", codec: "hev1.1.6.L150.B0", width: 2560, height: 1440 },
  { label: "H.264 Baseline 3.0", codec: "avc1.42E01E", width: 1280, height: 720 },
  { label: "H.264 Main 3.1", codec: "avc1.4D401F", width: 1920, height: 1080 },
];

async function probe(browserType, name) {
  const browser = await browserType.launch();
  try {
    const page = await browser.newPage();
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    return await page.evaluate(async (configs) => {
      const result = {
        userAgent: navigator.userAgent,
        secureContext: window.isSecureContext,
        hasVideoDecoder: typeof VideoDecoder !== "undefined",
        hasVideoEncoder: typeof VideoEncoder !== "undefined",
        hasMediaSource: typeof MediaSource !== "undefined",
        hasManagedMediaSource: typeof ManagedMediaSource !== "undefined",
        hasWebAssembly: typeof WebAssembly !== "undefined",
        hasRTCPeerConnection: typeof RTCPeerConnection !== "undefined",
        webcodecs: {},
        elementCanPlay: {},
        mediaSourceIsTypeSupported: {},
        webrtcReceiveVideoCodecs: null,
      };

      const video = document.createElement("video");
      for (const config of configs) {
        // Three independent questions about the same codec. A device can have
        // an <video> that plays HEVC while WebCodecs cannot decode it, because
        // they are different pipelines; conflating them is how you conclude the
        // wrong thing about whether Movi will work.
        const mime = config.codec.startsWith("avc1")
          ? `video/mp4; codecs="${config.codec}"`
          : `video/mp4; codecs="${config.codec}"`;
        result.elementCanPlay[config.label] = video.canPlayType(mime) || "";
        try {
          result.mediaSourceIsTypeSupported[config.label] =
            typeof MediaSource !== "undefined" && typeof MediaSource.isTypeSupported === "function"
              ? MediaSource.isTypeSupported(mime)
              : null;
        } catch (error) {
          result.mediaSourceIsTypeSupported[config.label] = `threw: ${String(error)}`;
        }

        if (typeof VideoDecoder === "undefined") {
          result.webcodecs[config.label] = "no VideoDecoder";
          continue;
        }
        try {
          const support = await VideoDecoder.isConfigSupported({
            codec: config.codec,
            codedWidth: config.width,
            codedHeight: config.height,
          });
          result.webcodecs[config.label] = support.supported === true ? "supported" : "not supported";
        } catch (error) {
          // A throw is a distinct answer from `supported: false`: it usually
          // means the string was rejected as unparseable rather than the codec
          // being unavailable.
          result.webcodecs[config.label] = `threw: ${error instanceof Error ? error.name + ": " + error.message : String(error)}`;
        }
      }

      try {
        if (typeof RTCRtpReceiver !== "undefined" && RTCRtpReceiver.getCapabilities) {
          const capabilities = RTCRtpReceiver.getCapabilities("video");
          result.webrtcReceiveVideoCodecs = capabilities
            ? [...new Set(capabilities.codecs.map((entry) => entry.mimeType))].sort()
            : null;
        }
      } catch (error) {
        result.webrtcReceiveVideoCodecs = `threw: ${String(error)}`;
      }

      return result;
    }, codecs);
  } finally {
    await browser.close();
  }
}

const engines = [[chromium, "chromium"], [webkit, "webkit"], [firefox, "firefox"]];
const report = {};
for (const [browserType, name] of engines) {
  try {
    report[name] = await probe(browserType, name);
  } catch (error) {
    report[name] = { error: String(error) };
  }
}
console.log(JSON.stringify(report, null, 2));
