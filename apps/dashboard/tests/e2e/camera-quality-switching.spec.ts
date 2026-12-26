import { expect, test } from "@playwright/test";

// PLAN_CAM_NEXT.md WP-6. Real .11 production measurement (PLAN_ENCODER_REBUILD.MD
// BUG-2, JOURNAL.md 2026-09-11): cold-starting a picked quality tier takes
// 1.9~2.7s in practice, ceiling 4s -- it is exactly the camera's own GOP (60
// frames @ 15fps), and apps/go2rtc/pkg/rtsp has no path to ask the camera for
// a keyframe early. That wait cannot be made to go away by anything in this
// dashboard; what WP-6 changes is what the viewer sees while it happens --
// camera-live-preview.tsx's new "switching" state, which must clear on a REAL
// first frame, never a guessed duration.
//
// The load-bearing property this file exists to prove is the one a
// timer-based implementation would also pass if only asked "did a loading
// sentence appear": that the loading state's LENGTH tracks when the real
// frame actually arrives, not a fixed budget. Two tests below force that
// apart in opposite directions -- a frame delivered almost immediately must
// clear the overlay almost immediately (a multi-second fixed timer would
// still be spinning), and a frame withheld past BUG-2's own 4s ceiling must
// keep the overlay up past that same point (a short fixed timer would
// already have given up and shown a black picture as "playing").
//
// Same service-worker blind spot documented at length in
// camera-live-preview.spec.ts (sw.js re-answers same-origin /api/ requests
// from the worker context, invisible to page.route()) -- required at file
// scope for the identical reason.
test.use({ serviceWorkers: "block" });

/**
 * A real (not vi.mock'd) `RTCPeerConnection` double, the same technique
 * camera-live-preview.spec.ts's "no-bytes retry"/"rung 1 escalation"/
 * "lock-screen resume" describes already use: getting a real browser through
 * a full SDP/ICE/DTLS exchange against a real go2rtc, deterministically, on
 * every CI run, is infrastructure this suite does not have, so the
 * RTCPeerConnection constructor itself is replaced with a class this test
 * fully controls.
 *
 * What this adds beyond those existing doubles: the MediaStream it dispatches
 * on "track" carries a REAL, decodable video track this test controls
 * frame-by-frame via `MediaStreamTrackGenerator` + `VideoFrame` (Insertable
 * Streams), not an empty `new MediaStream()`. `HTMLCanvasElement.
 * captureStream(0)` was tried first and rejected: measured here, it still
 * delivers the canvas's current bitmap as an initial frame within ~10ms of
 * `srcObject` assignment regardless of the 0-fps argument -- "0 fps" throttles
 * ongoing updates, it does not withhold the first one, which defeats the
 * entire point of this fixture. A `MediaStreamTrackGenerator`'s writable
 * stream, by contrast, delivers NOTHING to a `<video>` consumer until this
 * test calls `writer.write()` (measured: `loadeddata` does not fire at all
 * before the first write, then fires promptly after) -- genuine control over
 * "no frame exists yet".
 *
 * That split is exactly what this suite needs: the "track" event (standing in
 * for go2rtc's negotiation completing, either rung -- camd used to serve
 * rung 1, now retired and folded into go2rtc) fires immediately, exactly like
 * production's real ontrack does long before the camera's next keyframe --
 * but no <video> `loadeddata` event fires until this test decides a "frame"
 * has arrived, via window.__deliverFrame(). That is the one lever
 * camera-live-preview.tsx's handleVideoLoadedData reacts to, and it is a real
 * browser producing a real decodable frame, not a simulated DOM event.
 */
async function installFrameControllablePeerConnection(page: import("@playwright/test").Page): Promise<void> {
  await page.addInitScript(() => {
    const Generator = (window as unknown as { MediaStreamTrackGenerator: new (init: { kind: string }) => MediaStreamTrack & { writable: WritableStream } }).MediaStreamTrackGenerator;
    const VideoFrameCtor = (window as unknown as { VideoFrame: new (data: Uint8Array, init: Record<string, unknown>) => unknown }).VideoFrame;
    const generator = new Generator({ kind: "video" });
    const writer = generator.writable.getWriter();
    const testStream = new MediaStream([generator]);
    const frameWidth = 320;
    const frameHeight = 180;
    (window as unknown as { __deliverFrame: () => void }).__deliverFrame = () => {
      const pixels = new Uint8Array(frameWidth * frameHeight * 4);
      const frame = new VideoFrameCtor(pixels, { format: "RGBA", codedWidth: frameWidth, codedHeight: frameHeight, timestamp: 0 });
      void writer.write(frame);
    };

    class FakePeerConnection extends EventTarget {
      iceGatheringState = "complete";
      connectionState = "connected";
      localDescription: RTCSessionDescriptionInit | null = null;
      addTransceiver() {
        return {} as RTCRtpTransceiver;
      }
      async createOffer() {
        return { type: "offer", sdp: "v=0\r\n" } as RTCSessionDescriptionInit;
      }
      async setLocalDescription(description: RTCSessionDescriptionInit) {
        this.localDescription = description;
      }
      async setRemoteDescription() {
        queueMicrotask(() => {
          const fakeEvent = new Event("track") as unknown as RTCTrackEvent;
          // Shaped like a real RTCTrackEvent: the session reads track and
          // receiver (live sound joins audio and video into one stream).
          Object.defineProperty(fakeEvent, "streams", { value: [testStream] });
          Object.defineProperty(fakeEvent, "track", { value: generator });
          Object.defineProperty(fakeEvent, "receiver", { value: {} });
          this.dispatchEvent(fakeEvent);
        });
      }
      async getStats() {
        // Growing counters so the first-frame watchdog and rung-selection
        // never fire a "no-bytes"/"stalled" reconnect mid-test and confound
        // the single signal request each test below counts on.
        const report = new Map<string, unknown>();
        report.set("inbound-rtp-video", {
          type: "inbound-rtp",
          kind: "video",
          bytesReceived: 10_000,
          framesDecoded: 30,
          packetsReceived: 100,
          packetsLost: 0,
          framesDropped: 0,
        });
        return report as unknown as RTCStatsReport;
      }
      getReceivers() {
        return [] as RTCRtpReceiver[];
      }
      close() {}
    }
    window.RTCPeerConnection = FakePeerConnection as unknown as typeof RTCPeerConnection;
  });
}

/**
 * Stubs the access probe as allowed, fails the FIRST /signal request outright
 * (502), and answers every later one with a fake-but-well-formed 201. The
 * first failure is deliberate, not incidental: changeQuality's own reading of
 * PLAN_CAMERA_QUALITY.md §3 (camera-live-preview.tsx's own comment on the
 * function) treats "unavailable" as a state a quality pick is allowed to
 * reconnect FROM -- "the selector's own 卡住就选标准 caption only means
 * something if picking 标准 from exactly that state does something" -- so
 * this reaches the state WP-6's "switching" reconnect needs to exercise
 * without first needing a full successful negotiation, which the fake
 * PeerConnection above has no reason to simulate for these tests.
 */
async function stubAccessAllowedFirstSignalFails(page: import("@playwright/test").Page): Promise<{ signalCount: () => number }> {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/access",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
  );
  let signalCount = 0;
  await page.route(
    (url) => url.pathname === "/api/v1/camera/signal",
    (route) => {
      signalCount += 1;
      if (signalCount === 1) {
        route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "upstream_unavailable", message: "摄像头暂时不可用。", request_id: "quality-switch-loading-test" } }),
        });
        return;
      }
      route.fulfill({ status: 201, contentType: "application/sdp", body: "v=0\r\n" });
    },
  );
  return { signalCount: () => signalCount };
}

async function openCameraDetailAndReachUnavailable(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
  await expect(page.getByText("摄像头暂时不可用。")).toBeVisible();
  await openLiveSettings(page);
}

/** 画质 sits behind the picture's top-left button, and every pick closes it again. */
async function openLiveSettings(page: import("@playwright/test").Page): Promise<void> {
  const toggle = page.getByTestId("camera-live-settings-toggle");
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
}

test("switching quality shows a plain-language loading state that outlasts the real cold-start wait -- not a fixed timer that gives up early", async ({ page }) => {
  test.setTimeout(30_000);
  await installFrameControllablePeerConnection(page);
  await stubAccessAllowedFirstSignalFails(page);

  await openCameraDetailAndReachUnavailable(page);
  await page.getByRole("radio", { name: "标准 720p" }).click();

  const overlay = page.getByText(/正在切换到/);
  await expect(overlay).toBeVisible();
  await expect(overlay).toHaveText("正在切换到标准…");

  // §0's hard layering rule: the elderly-facing sentence must never carry the
  // technical vocabulary BUG-2's own root cause is described in.
  await expect(page.getByText(/关键帧|IDR|GOP|缓冲/)).toHaveCount(0);

  // WP-6's other stated requirement: no repeated clicks while a switch is in
  // flight, so a mash of the selector cannot layer a second cold start on top
  // of the one already paying for the wait.
  await openLiveSettings(page);
  await expect(page.getByRole("radio", { name: "标准 720p" })).toBeDisabled();
  await expect(page.getByRole("radio", { name: "流畅 480p" })).toBeDisabled();

  // No real frame has been delivered yet -- nothing has been written to the
  // MediaStreamTrackGenerator's writable, so the <video> element has never
  // reached HAVE_CURRENT_DATA (measured: readyState stays 0 until the first
  // write, then goes to 4). Wait well past BUG-2's own measured ceiling
  // (4s) and confirm the loading state is STILL up: this is the assertion a
  // fixed-duration spinner cannot pass, because by this point any plausible
  // guessed budget (the plan's own 1.9~2.7s typical, 4s ceiling) has already
  // elapsed and a timer-based implementation would have declared victory
  // against a video element that is, in fact, still black.
  await page.waitForTimeout(4_500);
  await expect(overlay).toBeVisible();
  await expect(overlay).toHaveText("正在切换到标准…");
  await expect(page.getByRole("radio", { name: "流畅 480p" })).toBeDisabled();

  // Deliver the real first frame now. The loading state must clear promptly
  // in direct response to this event -- not on whatever the next timer tick
  // would have been.
  await page.evaluate(() => (window as unknown as { __deliverFrame: () => void }).__deliverFrame());
  await expect(overlay).toHaveCount(0, { timeout: 3_000 });

  // ...and the selector is usable again.
  await expect(page.getByRole("radio", { name: "流畅 480p" })).toBeEnabled();
});

test("a first frame that arrives almost immediately clears the loading state immediately -- it is not riding out a multi-second minimum", async ({ page }) => {
  test.setTimeout(30_000);
  await installFrameControllablePeerConnection(page);
  await stubAccessAllowedFirstSignalFails(page);

  await openCameraDetailAndReachUnavailable(page);
  await page.getByRole("radio", { name: "流畅 480p" }).click();

  const overlay = page.getByText(/正在切换到/);
  await expect(overlay).toBeVisible();

  // Deliver the frame right away -- well under BUG-2's own measured floor of
  // ~1.9s for a real cold start. If this implementation were secretly waiting
  // out a fixed multi-second budget before ever checking for a real frame,
  // this assertion (a short timeout) would fail exactly where the slow test
  // above's long wait would still pass.
  await page.waitForTimeout(150);
  await page.evaluate(() => (window as unknown as { __deliverFrame: () => void }).__deliverFrame());
  await expect(overlay).toHaveCount(0, { timeout: 1_500 });
});

test("prefers-reduced-motion: the quality-switch loading overlay is not left mid-fade", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await installFrameControllablePeerConnection(page);
  await stubAccessAllowedFirstSignalFails(page);

  await openCameraDetailAndReachUnavailable(page);
  await page.getByRole("radio", { name: "标准 720p" }).click();

  const overlay = page.getByText(/正在切换到/);
  await expect(overlay).toBeVisible();
  // Read immediately, with no wait for any transition to settle -- under
  // reduced motion the opacity must already be 1 by the time this reads,
  // never mid-fade (PLAN_CAM_NEXT.md §2 point 6's judgment criterion).
  const opacity = await overlay.evaluate((node) => getComputedStyle(node).opacity);
  expect(Number(opacity)).toBe(1);
});
