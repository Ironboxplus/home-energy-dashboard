import { expect, test } from "@playwright/test";

// PLAN_GO2RTC.md §7.8 / 任务 #19: real Edge lists WebCodecs HEVC support but
// does NOT list `video/H265` in RTCRtpReceiver.getCapabilities("video"). This
// is a fact about the REAL, installed browser; Playwright's own bundled
// Chromium answers differently (no HEVC decoder at all, in any pipeline) and
// headless changes the codec picture even on a real channel (f3-playback's
// own finding, repeated here rather than re-derived: headless disables the
// GPU path). This spec only runs headed, against the real installed Edge,
// gated behind CAMERA_E2E_REAL_BROWSERS=1 (playwright.config.ts) so an
// ordinary collection never depends on which browsers happen to be installed
// on the machine running it.
//
// `channel`/`headless` must be set at module (file) level, not inside a
// describe() -- Playwright forces a new worker per worker-scoped option and
// refuses to allow it nested (measured, not assumed).
test.use({ serviceWorkers: "block", channel: "msedge", headless: false });

async function openCameraDetail(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
  // 画质 sits behind the picture's top-left button since 2026-09-26.
  await page.getByTestId("camera-live-settings-toggle").click();
}

test("原画 · 直通不转码 is disabled with an honest, non-technical reason, and the default lands on 高清 1080p", async ({ page }) => {
  await openCameraDetail(page);

  const passthrough = page.getByRole("radio", { name: "原画 · 直通不转码" });
  await expect(passthrough).toBeVisible();
  await expect(passthrough).toBeDisabled();
  // The reason is visible text on the page, not a tooltip an elderly viewer
  // on a touchscreen could never trigger, and it names no jargon (no
  // "HEVC", "H.265", "WebRTC", "codec") -- day-narrative-presentation.ts's
  // register: state the fact and the remedy plainly.
  await expect(page.getByText("这台设备的浏览器暂时打不开原画·直通不转码，请选择其他画质。")).toBeVisible();

  // Never told something untrue: the default is a tier that IS usable, not
  // the disabled one presented as if nothing were wrong. A genuine HTML
  // `disabled` button (asserted above) cannot be tapped into at all -- the
  // browser itself withholds the click event from any handler -- which is
  // the actual guarantee against a dead end; nothing further to demonstrate
  // by attempting to force one through.
  await expect(page.getByRole("radio", { name: "高清 1080p（默认）" })).toHaveAttribute("aria-checked", "true");
});

test("a stored preference of passthrough from before this was known is corrected on load, not left pointing at a dead end", async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem("camera-preview-quality", "passthrough"));
  await openCameraDetail(page);

  await expect(page.getByRole("radio", { name: "高清 1080p（默认）" })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("radio", { name: "原画 · 直通不转码" })).toHaveAttribute("aria-checked", "false");
});
