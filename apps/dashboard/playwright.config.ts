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
      testIgnore: [...realBrowserHevcSpecs, "**/camera-live-preview.spec.ts", "**/camera-fullscreen.spec.ts"],
      use: { ...devices["Desktop Safari"] },
    }]
  : [];

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 45_000,
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3100",
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chromium-desktop", testIgnore: [...realBrowserHevcSpecs], use: { ...devices["Desktop Chrome"] } },
    { name: "chromium-android", testIgnore: [...realBrowserHevcSpecs], use: { ...devices["Pixel 7"] } },
    ...webkitProjects,
    ...realBrowserHevcProjects,
  ],
});
