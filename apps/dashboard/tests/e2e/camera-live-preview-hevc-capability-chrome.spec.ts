import { expect, test } from "@playwright/test";

// PLAN_GO2RTC.md §7.8 / 任务 #19: pins that a browser which CAN receive
// H.265 over WebRTC sees literally no change from this feature. Real Chrome
// lists `video/H265` in RTCRtpReceiver.getCapabilities("video") (Brave does
// too, confirmed separately via scripts/probe-real-browser-hevc.mjs; Brave is
// not a Playwright-recognised `channel` so it is not driven here -- the codec
// fact is Chrome's and Brave's in common). Headed for the same reason the
// Edge spec is: headless changes the codec picture even on a real channel.
//
// `channel`/`headless` must be set at module (file) level, not inside a
// describe() -- see camera-live-preview-hevc-capability-edge.spec.ts's own
// comment; same constraint, same reason.
test.use({ serviceWorkers: "block", channel: "chrome", headless: false });

async function openCameraDetail(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
  // 画质 sits behind the picture's top-left button since 2026-09-26.
  await page.getByTestId("camera-live-settings-toggle").click();
}

test("passthrough stays enabled, unlabelled, and behaves exactly as it did before this feature existed", async ({ page }) => {
  await openCameraDetail(page);

  for (const label of ["流畅 480p", "标准 720p", "高清 1080p（默认）", "原画 · 直通不转码"]) {
    const radio = page.getByRole("radio", { name: label });
    await expect(radio).toBeVisible();
    await expect(radio).toBeEnabled();
  }
  await expect(page.getByRole("radio", { name: "高清 1080p（默认）" })).toHaveAttribute("aria-checked", "true");
  // No disabled-reason text anywhere on the page for a browser this was
  // never true of.
  await expect(page.getByText("暂时打不开原画")).toHaveCount(0);

  await page.getByRole("radio", { name: "原画 · 直通不转码" }).click();
  // A pick closes the menu; reopened to read the selection back.
  await page.getByTestId("camera-live-settings-toggle").click();
  await expect(page.getByRole("radio", { name: "原画 · 直通不转码" })).toHaveAttribute("aria-checked", "true");
});
