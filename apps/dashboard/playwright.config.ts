import { existsSync, readFileSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";

// PLAN_GO2RTC.md §7.8 / 任务 #19: real Edge does not list video/H265 in
// RTCRtpReceiver.getCapabilities("video") even though it decodes HEVC fine
// through WebCodecs -- a fact about the REAL, installed browser, invisible to
// Playwright's own bundled Chromium (no HEVC in any pipeline there at all).
// Headed because headless disables the GPU path and changes what a real
// channel reports.
// CAMERA_E2E_REAL_BROWSERS=1 opts in; per-describe test.use({channel}) inside
// the spec itself picks Edge vs. Chrome, so one project covers both.
const realBrowserHevcSpecs = ["**/camera-live-preview-hevc-capability-edge.spec.ts", "**/camera-live-preview-hevc-capability-chrome.spec.ts"];
const realBrowserHevcProjects = process.env.CAMERA_E2E_REAL_BROWSERS === "1"
  ? [{
      name: "camera-live-preview-hevc-capability",
      testMatch: realBrowserHevcSpecs,
      use: { ...devices["Desktop Chrome"], headless: false },
    }]
  : [];

// PLAN-2026-12-27 §3: specs that run against the REAL stack started by
// scripts/start-ci-real-e2e.ts (real go2rtc + ffmpeg + coturn + Agent DVR +
// SQLite + `next start`), read from tests/support/real-e2e-env.ts's runtime
// file. They only make sense with that stack up, so they get their own project,
// present exactly when the runtime file is (CI_E2E_RUNTIME_FILE, or the
// default path), and are kept out of the plain projects. They share one
// go2rtc, one Agent DVR, one fault proxy and one SQLite file, and assert
// consumer counts, so that run is serial (workers: 1).
//
// Declared before every project list that ignores it (a `const` read before
// its declaration is a TDZ error the moment PLAYWRIGHT_WEBKIT=1).
const realStackSpecs = [
  "**/camera-live-preview.spec.ts",
  "**/camera-quality-switching.spec.ts",
  "**/camera-media-chain.spec.ts",
  "**/whep-trickle-delivery.spec.ts",
  "**/camera-controls-local.spec.ts",
  "**/camera-daily-headline.spec.ts",
  "**/camera-device-info-section.spec.ts",
  "**/camera-device-management.spec.ts",
  "**/camera-event-log.spec.ts",
  "**/camera-fullscreen.spec.ts",
  "**/camera-observability-panel.spec.ts",
  "**/camera-status-badge.spec.ts",
  "**/camera-status-sheet.spec.ts",
  "**/camera-timeline-density.spec.ts",
  "**/camera-timeline-header.spec.ts",
  "**/camera-timeline-layout.spec.ts",
  "**/camera-timeline-day.spec.ts",
  "**/camera-timeline-live.spec.ts",
  "**/camera-detection-toast-swipe.spec.ts",
  "**/offline-recovery.spec.ts",
];

// Not iOS Safari, but a genuinely different engine, and every camera claim in
// this repo was otherwise measured on one engine wearing two viewport sizes.
// Run it with PLAYWRIGHT_WEBKIT=1.
//
// Gated rather than default for one honest reason: it is not currently
// trustworthy. `camera-event-log`, `camera-daily-headline` and
// `camera-timeline-playback` fail intermittently on WebKit at `page.goto("/")`,
// roughly 1 run in 2, while Chromium is 36/36 green against the same server.
// `retries` was considered and rejected -- it converts "fails half the time"
// into "passed", which is the same family of lie as an assertion that measures
// nothing.
//
// Narrowing already done, so the next person does not repeat it: it is NOT
// plain navigation (8/8 clean gotos on the bare page, both waitUntil modes) and
// NOT `page.route` interception (8/8 clean with four handlers registered).
// Whatever it is needs the full spec context. Root cause unknown; that is the
// open question this gate is holding, not a conclusion.
//
// Two live specs are excluded outright for a different and settled reason:
// Playwright's WebKit on this Windows box has NO RTCPeerConnection, no
// WebCodecs and no MediaSource (measured -- scripts/probe-video-capability.mjs).
// Specs asserting that a WebRTC session works can only ever be red here. That
// says nothing about real Safari, which has shipped WebRTC since Safari 11.
const webkitProjects = process.env.PLAYWRIGHT_WEBKIT === "1"
  ? [{
      name: "webkit",
      testIgnore: [...realBrowserHevcSpecs, ...realStackSpecs, "**/camera-fullscreen.spec.ts"],
      use: { ...devices["Desktop Safari"] },
    }]
  : [];

const realStackRuntimeFile = process.env.CI_E2E_RUNTIME_FILE ?? ".local-secrets/ci-e2e-runtime.json";
const realStackEnabled = existsSync(realStackRuntimeFile);
const realStackBaseUrl = (() => {
  if (!realStackEnabled) return undefined;
  try {
    const baseUrl = (JSON.parse(readFileSync(realStackRuntimeFile, "utf8")) as { baseUrl?: unknown }).baseUrl;
    return typeof baseUrl === "string" && baseUrl.length > 0 ? baseUrl : undefined;
  } catch {
    return undefined;
  }
})();
const realStackProjects = realStackEnabled
  ? [{
      name: "real-chromium",
      testMatch: realStackSpecs,
      // A cold go2rtc tier (ffmpeg spin-up + first GOP) and the server's own 20s signal budget both fit inside this.
      timeout: 180_000,
      expect: { timeout: 15_000 },
      use: {
        ...devices["Desktop Chrome"],
        ...(realStackBaseUrl ? { baseURL: realStackBaseUrl } : {}),
        launchOptions: {
          // Real host candidates instead of mDNS names go2rtc cannot resolve, and autoplay for the live <video>.
          args: ["--disable-features=WebRtcHideLocalIpsWithMdns", "--autoplay-policy=no-user-gesture-required"],
        },
      },
    }]
  : [];

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 45_000,
  workers: realStackEnabled ? 1 : undefined,
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3100",
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chromium-desktop", testIgnore: [...realBrowserHevcSpecs, ...realStackSpecs], use: { ...devices["Desktop Chrome"] } },
    { name: "chromium-android", testIgnore: [...realBrowserHevcSpecs, ...realStackSpecs], use: { ...devices["Pixel 7"] } },
    ...webkitProjects,
    ...realBrowserHevcProjects,
    ...realStackProjects,
  ],
});
