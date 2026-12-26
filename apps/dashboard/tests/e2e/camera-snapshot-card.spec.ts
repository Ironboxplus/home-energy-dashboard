import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

// PLAN_CAMERA.md §1.1: "首屏那张卡只有静态快照，不自动起任何视频流." The whole
// point of building the camera card as a plain <img> (camera-snapshot-cover.tsx)
// rather than a video/WebRTC element is that the home screen -- which an
// elderly reader opens many times a day -- must never pay for a live stream
// just by being on screen. This test is the guard against a future change
// accidentally wiring live preview into the card itself instead of gating it
// behind the detail view.
//
// The detail view's own live-preview lifecycle (④a, now built --
// CameraLivePreview) has the opposite claim and lives in its own spec,
// camera-live-preview.spec.ts: opening the dialog now legitimately does
// open exactly one WebSocket connection attempt.
//
// Must run against `next start` (production), not `next dev`: confirmed for
// real (2026-09-08) that dev mode's own Fast Refresh socket
// (ws://.../_next/hmr?id=...) fires `page.on("websocket")` on every page
// load regardless of any camera code, which flips websocketOpened() to
// true and fails this test for a reason that has nothing to do with the
// claim under test. Not a bug in the app or in this test -- a property of
// `next dev` itself -- but real enough to have actually produced a false
// failure here, so it is recorded rather than left to be rediscovered.
function watchForStreamActivity(page: Page) {
  const streamUrls: string[] = [];
  let websocketOpened = false;
  page.on("websocket", (socket) => {
    websocketOpened = true;
    streamUrls.push(`ws:${socket.url()}`);
  });
  page.on("request", (request) => {
    const url = request.url();
    // go2rtc's WHEP/ws endpoints, Agent DVR's own live outputs, and RTSP all
    // have distinctive path/scheme markers that a plain JPEG snapshot GET
    // never produces -- the snapshot request itself (/api/v1/camera/snapshot)
    // does not match any of these.
    if (/rtsp:|\/api\/ws\b|video\.(mjpg|mp4|webm)|\bwhep\b|\bwebrtc\b/i.test(url)) {
      streamUrls.push(`http:${url}`);
    }
  });
  return { streamUrls, websocketOpened: () => websocketOpened };
}

test("home screen renders the camera snapshot card without opening any video/WS stream", async ({ page }) => {
  const activity = watchForStreamActivity(page);
  await page.goto("/");

  const card = page.getByTestId("domain-card-camera");
  await expect(card).toBeVisible();
  await expect(page.getByRole("button", { name: "打开家里摄像头详情" })).toBeVisible();

  // The cover's own <img> genuinely attempts a same-origin fetch -- this is
  // not a claim that no network request ever happens, only that it is never
  // a persistent stream. Give it a moment to settle (load or error) before
  // asserting on stream activity, so a slow real snapshot fetch can't be
  // mistaken for "no request happened at all".
  await page.waitForTimeout(2_000);

  expect(activity.websocketOpened()).toBe(false);
  expect(activity.streamUrls).toEqual([]);
});
