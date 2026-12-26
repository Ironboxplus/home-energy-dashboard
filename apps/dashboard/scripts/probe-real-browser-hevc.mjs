// Companion to probe-video-capability.mjs, and a correction to how its results
// were read. That script launches Playwright's *bundled* Chromium, which is a
// Chrome-for-Testing build: proprietary codecs and platform hardware decoders
// are not the same set a shipped Chrome/Edge/Brave has, and headless disables
// GPU paths besides. Concluding "no browser can decode HEVC" from it was a
// conclusion about the test harness, not about the family's devices.
//
// This one asks the browsers actually installed on this machine, headed, so the
// GPU stack is live -- the only configuration whose answer describes a real
// viewer. Run: node scripts/probe-real-browser-hevc.mjs [origin]
import { chromium } from "playwright";

const origin = process.argv[2] ?? "http://127.0.0.1:3100";

const codecs = [
  { label: "HEVC Main L5.0 (hvc1)", codec: "hvc1.1.6.L150.B0", width: 2560, height: 1440 },
  { label: "HEVC Main L5.0 (hev1)", codec: "hev1.1.6.L150.B0", width: 2560, height: 1440 },
  { label: "H.264 Main 3.1", codec: "avc1.4D401F", width: 1920, height: 1080 },
];

// Each entry is one real browser on this box. `channel` picks the installed
// build rather than Playwright's own; executablePath covers Brave, which has no
// channel name.
const targets = [
  { name: "chrome (installed)", launch: { channel: "chrome", headless: false } },
  { name: "msedge (installed)", launch: { channel: "msedge", headless: false } },
  {
    name: "brave (installed)",
    launch: { executablePath: "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe", headless: false },
  },
  { name: "playwright chromium headless (control)", launch: { headless: true } },
];

async function probe(launch) {
  const browser = await chromium.launch(launch);
  try {
    const page = await browser.newPage();
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    return await page.evaluate(async (configs) => {
      const out = { userAgent: navigator.userAgent, webcodecs: {}, elementCanPlay: {}, webrtcReceiveVideoCodecs: null };
      const video = document.createElement("video");
      for (const config of configs) {
        const mime = `video/mp4; codecs="${config.codec}"`;
        out.elementCanPlay[config.label] = video.canPlayType(mime) || "(empty)";
        if (typeof VideoDecoder === "undefined") {
          out.webcodecs[config.label] = "no VideoDecoder";
          continue;
        }
        try {
          const support = await VideoDecoder.isConfigSupported({ codec: config.codec, codedWidth: config.width, codedHeight: config.height });
          // hardwareAcceleration is reported back in the resolved config, so a
          // "supported" answer still distinguishes hardware from software.
          out.webcodecs[config.label] = support.supported === true ? `supported (${support.config?.hardwareAcceleration ?? "unspecified"})` : "not supported";
        } catch (error) {
          out.webcodecs[config.label] = `threw: ${error instanceof Error ? error.name : String(error)}`;
        }
      }
      try {
        const capabilities = RTCRtpReceiver.getCapabilities("video");
        out.webrtcReceiveVideoCodecs = capabilities ? [...new Set(capabilities.codecs.map((entry) => entry.mimeType))].sort() : null;
      } catch (error) {
        out.webrtcReceiveVideoCodecs = `threw: ${String(error)}`;
      }
      return out;
    }, codecs);
  } finally {
    await browser.close();
  }
}

const report = {};
for (const target of targets) {
  try {
    report[target.name] = await probe(target.launch);
  } catch (error) {
    report[target.name] = { error: String(error) };
  }
}
console.log(JSON.stringify(report, null, 2));
