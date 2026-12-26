import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { applyApprovedCameraSession } from "../support/camera-approved-session";
import { DAY, VISIT_1, barUntil, VISIT_2, VISIT_3, VISIT_5, barSeconds, expectLanded, expectPlaying, focused, frameGapsUntilSwitch, openPlayer, pauseOnNextFrame, recordSwitch, recordedFiles } from "../support/visit-continue";

// 点播 (PLAN_ONDEMAND_PLAYBACK.md), black-box with a REAL picture, through the player hosted by /dev/playback-speed
// (DASHBOARD_PLAYBACK_SPEED_HARNESS=1) on the day below. Nothing is intercepted. The stack must already be up:
//   the new go2rtc exe (a `datasession:` block with roots.recordings and thumbnails over the folder of the real
//   recordings below, byte for byte), and a dashboard on PLAYWRIGHT_BASE_URL configured as in production: the REAL Agent
//   DVR (AGENT_DVR_BASE_URL and its credentials file, read-only /q/getEvents) and CAMERA_SIGNAL_RUNG0_URL pointing at
//   that go2rtc.
// The recordings (local time UTC+8, 2026-10-10): 12:42:57 (15 s) | 12:56:19 (21 s) and 12:57:19 (31 s) | 13:04:46 (18 s) |
// 13:17:18 (16 s) | 13:27:01 (15 s) and 13:28:14 (20 s). The day window holds only these seven files, which the
// timeline's visit grouping turns into five visits; the second and the fifth have two files each.
// The yellow-mark test writes marks into the LOCAL test dashboard only, with the random token file the harness made under
// .handfree-output (YOLO_E2E_TOKEN_FILE); it refuses any other path.
// Bundled Chromium has no HEVC, so it gets the h264 stream; the installed Chrome decodes HEVC in hardware and gets copy.

test.describe.configure({ mode: "parallel" });
// Leaving the way a viewer does (pagehide, unmount), so the data session is closed rather than dropped with the context.
test.afterEach(async ({ page }) => { await page.goto("about:blank"); });

// One browser per run (a worker's browser cannot change inside a describe): E2E_ENGINE=chrome (the installed Chrome, copy) or
// chromium (bundled, h264; the default).
const engine = process.env.E2E_ENGINE === "chrome"
  ? { name: "chrome, copy", channel: "chrome" as const, variant: "copy" }
  : { name: "chromium, h264", channel: undefined, variant: "h264" };
test.use({ serviceWorkers: "block", channel: engine.channel, launchOptions: { args: ["--disable-features=WebRtcHideLocalIpsWithMdns", "--autoplay-policy=no-user-gesture-required"] } });

{
  test.describe(engine.name, () => {
    test("1x: the end of a visit carries on into the next one with a hint, keeping sound, speed and the picture", async ({ page }, info) => {
      await page.setViewportSize({ width: 360, height: 780 });
      await openPlayer(page, "2026-10-10T04:43:10.000Z");
      await expect(page.locator("video")).toHaveAttribute("data-variant", engine.variant);
      expect(await focused(page)).toBe(VISIT_1);
      expect(await page.locator("video").evaluate((video: HTMLVideoElement) => video.muted), "sound is on once the picture plays").toBe(false);
      await recordSwitch(page);

      await expect(page.getByTestId("camera-playback-next-visit")).toHaveText("下一次来访 12:56");
      expect(await focused(page)).toBe(VISIT_2);
      await expect(page.getByRole("button", { name: "从头再看" })).toHaveCount(0);
      await page.screenshot({ path: `test-results/acceptance/visit-continue-hint-${info.project.name}-${engine.variant}-360.png` });
      await expect(page.getByTestId("camera-playback-next-visit")).toHaveCount(0);

      await expectPlaying(page);
      await expect(page.getByTestId("camera-playback-speed")).toHaveText("倍速");
      expect(await page.locator("video").evaluate((video: HTMLVideoElement) => video.muted), "sound stays on across the switch").toBe(false);
      await expect(page.getByTestId("camera-playback")).toHaveAttribute("data-visit-start", VISIT_2);
      expect((await frameGapsUntilSwitch(page))?.gaps, "no stop longer than 0.3 s at the seam").toEqual([]);
    });

    for (const [label, startAt] of [
      ["2×", "2026-10-10T04:57:44.000Z"],
      ["4×", "2026-10-10T04:57:44.000Z"],
      ["10×", "2026-10-10T04:57:44.000Z"],
    ] as const) {
      test(`${label}: the second visit's end carries on into the third, still at ${label}`, async ({ page }) => {
        await page.setViewportSize({ width: 360, height: 780 });
        await openPlayer(page, startAt, label);
        expect(await page.locator("video").evaluate((video: HTMLVideoElement) => video.playbackRate)).toBe(label === "2×" ? 2 : 1);
        if (label !== "2×") await expect(page.locator("video")).toHaveAttribute("data-variant", "h264");
        await recordSwitch(page);
        await expect(page.getByTestId("camera-playback-next-visit")).toHaveText("下一次来访 13:04");
        expect(await focused(page)).toBe(VISIT_3);
        await expectPlaying(page);
        await expect(page.getByTestId("camera-playback-speed")).toHaveText(label);
        expect((await frameGapsUntilSwitch(page))?.gaps, "no stop longer than 0.3 s at the seam").toEqual([]);
      });
    }

    test("fullscreen and a muted picture stay so across the switch", async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 780 });
      await openPlayer(page, "2026-10-10T04:43:10.000Z");
      await page.getByTestId("camera-playback-sound").click();
      await expect(page.locator("video")).toHaveJSProperty("muted", true);
      const toggle = page.getByTestId("camera-playback-fullscreen-toggle");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-label", "退出全屏");
      await expect(page.getByTestId("camera-playback-next-visit")).toBeVisible({ timeout: 60_000 });
      expect(await focused(page)).toBe(VISIT_2);
      await expect(toggle).toHaveAttribute("aria-label", "退出全屏");
      await expect(page.getByTestId("camera-playback-close")).toHaveCount(0);
      await expectPlaying(page);
      expect(await page.locator("video").evaluate((video: HTMLVideoElement) => video.muted), "sound stays off across the switch").toBe(true);
    });

    test("the last visit of the day ends on 从头再看, and a click plays that visit again", async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 780 });
      // The 13:28 file is 20 s: 3 s before its end.
      await openPlayer(page, "2026-10-10T05:28:31.000Z");
      expect(await focused(page)).toBe(VISIT_5);
      const again = page.getByRole("button", { name: "从头再看" });
      await expect(again).toBeVisible({ timeout: 60_000 });
      await expect(page.getByTestId("camera-playback-next-visit")).toHaveCount(0);
      expect(await focused(page)).toBe(VISIT_5);
      await again.click();
      await expectPlaying(page);
      await expect(page.getByTestId("camera-playback-time")).toHaveText(/^13:27:0\d \/ 13:28:34$/);
    });

    test("a click on the bar plays from there, in the visit's second file", async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 780 });
      await openPlayer(page, "2026-10-10T04:56:20.000Z");
      const track = (await page.getByTestId("camera-playback-scrub").boundingBox())!;
      await page.mouse.click(track.x + track.width * 0.75, track.y + track.height / 2);
      await expectLanded(page);
      // 75% of the 52 s visit is 39 s in: 18 s into the 12:57:19 file.
      await expect(page.getByTestId("camera-playback-time")).toHaveText(/^12:57:3\d \//);
    });

    test("playing a visit from its first frame shows a picture", async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 780 });
      await openPlayer(page, VISIT_1);
      await expect(page.getByTestId("camera-playback-time")).toHaveText(/^12:42:5\d \//);
    });

    test("starting at a moment lands on that moment, within half a second, and no earlier picture is shown first", async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 780 });
      // Every frame the video presents, and when the player first showed the video (it keeps it hidden until it has landed).
      await page.addInitScript(() => {
        const seen = { frames: [] as Array<{ mediaTime: number; presentedAt: number }>, shownAt: null as number | null };
        (window as unknown as { __seen: typeof seen }).__seen = seen;
        new MutationObserver(() => {
          const video = document.querySelector("video");
          if (!video || video.dataset.watched) return;
          video.dataset.watched = "1";
          const onFrame = (_now: number, metadata: VideoFrameCallbackMetadata) => {
            seen.frames.push({ mediaTime: metadata.mediaTime, presentedAt: metadata.presentationTime });
            video.requestVideoFrameCallback(onFrame);
          };
          video.requestVideoFrameCallback(onFrame);
          new MutationObserver(() => { if (seen.shownAt === null && video.style.visibility === "visible") seen.shownAt = performance.now(); }).observe(video, { attributes: true, attributeFilter: ["style"] });
        }).observe(document, { childList: true, subtree: true });
      });
      const files = await recordedFiles(page);
      await openPlayer(page, new Date(files[2]!.startMs + 9_300).toISOString());
      const target = Number(await page.locator("video").getAttribute("data-start-target"));
      const seen = await page.evaluate(() => (window as unknown as { __seen: { frames: Array<{ mediaTime: number; presentedAt: number }>; shownAt: number } }).__seen);
      const shown = seen.frames.filter((frame) => frame.presentedAt >= seen.shownAt);
      expect(shown[0]!.mediaTime, "the first picture on show is at the moment asked for").toBeGreaterThanOrEqual(target - 0.1);
      expect(shown[0]!.mediaTime).toBeLessThan(target + 0.3);
      await pauseOnNextFrame(page);
      const played = await page.locator("video").evaluate((video: HTMLVideoElement) => video.currentTime) - target;
      const expected = files[1]!.seconds + 9.3 + played;
      await barUntil(page, { near: expected, within: 0.5 });
    });

    test("dragging lands where the bar was pressed, within half a second, inside a file and in another file", async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 780 });
      await openPlayer(page, "2026-10-10T04:56:20.000Z");
      const files = await recordedFiles(page);
      const total = files[1]!.seconds + files[2]!.seconds;
      const toggle = page.getByTestId("camera-playback-pause-toggle");
      for (const fraction of [0.3, 0.8, 0.1]) {
        const track = (await page.getByTestId("camera-playback-scrub").locator('[data-slot="slider-track"]').boundingBox())!;
        const before = await barSeconds(page);
        await page.mouse.move(track.x + track.width * fraction, track.y + track.height / 2);
        await page.mouse.down();
        // The time the bar shows under the finger is the place asked for; the picture has to land on it.
        await barUntil(page, { notEqual: before });
        const pressed = await barSeconds(page);
        expect(Math.abs(pressed - total * fraction), "the bar maps the press to the right place").toBeLessThanOrEqual(2 + total / track.width);
        await page.mouse.up();
        await expectLanded(page);
        await pauseOnNextFrame(page);
        const played = await page.locator("video").evaluate((video: HTMLVideoElement) => video.currentTime - Number(video.dataset.startTarget));
        await barUntil(page, { near: pressed + played, within: 0.5 });
        await toggle.click();
        await expect(page.locator("video")).toHaveJSProperty("paused", false);
      }
    });

    test("sound stays on after a drag and after a change of speed", async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 780 });
      await openPlayer(page, "2026-10-10T04:56:20.000Z");
      await expect(page.locator("video")).toHaveJSProperty("muted", false);
      const track = (await page.getByTestId("camera-playback-scrub").locator('[data-slot="slider-track"]').boundingBox())!;
      await page.mouse.click(track.x + track.width * 0.5, track.y + track.height / 2);
      await expectLanded(page);
      await expect(page.locator("video")).toHaveJSProperty("muted", false);
      for (const label of ["2×", "1.0×（正常）"]) {
        await page.getByTestId("camera-playback-speed").click();
        await page.locator('[data-slot="menu-radio-item"]', { hasText: label }).click();
        await expectPlaying(page);
        await expect(page.locator("video")).toHaveJSProperty("muted", false);
      }
    });

    test("changing the speed mid-visit carries on from where the picture was", async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 780 });
      await openPlayer(page, "2026-10-10T04:56:20.000Z");
      await pauseOnNextFrame(page);
      await barUntil(page, { above: 0 });
      const before = await barSeconds(page);
      await page.getByTestId("camera-playback-pause-toggle").click();
      // 4× needs the GPU build of go2rtc (E2E_NO_GPU=1: the copy-only build, which cannot).
      for (const label of process.env.E2E_NO_GPU === "1" ? ["2×", "1.0×（正常）"] : ["4×", "2×", "1.0×（正常）"]) {
        await page.getByTestId("camera-playback-speed").click();
        await page.locator('[data-slot="menu-radio-item"]', { hasText: label }).click();
        await expectPlaying(page);
        const after = await barSeconds(page);
        expect(after, `after ${label}`).toBeGreaterThanOrEqual(before - 0.5);
        expect(after, `after ${label}`).toBeLessThan(before + 20);
      }
    });

    test("pause stops the picture and play carries on", async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 780 });
      await openPlayer(page, "2026-10-10T04:56:20.000Z");
      const toggle = page.getByTestId("camera-playback-pause-toggle");
      await expect(toggle).toHaveAttribute("aria-label", "暂停播放");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-label", "继续播放");
      await expect(page.locator("video")).toHaveJSProperty("paused", true);
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-label", "暂停播放");
      await expect(page.locator("video")).toHaveJSProperty("paused", false);
      await expectPlaying(page);
    });

    test("leaving fullscreen keeps playing", async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 780 });
      await openPlayer(page, "2026-10-10T04:56:20.000Z");
      const toggle = page.getByTestId("camera-playback-fullscreen-toggle");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-label", "退出全屏");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-label", "全屏播放");
      await expect(page.locator("video")).toHaveJSProperty("paused", false);
      await expectPlaying(page);
    });

    test("a yellow mark is drawn on the bar and its reason shows while the bar is dragged over it", async ({ page, request }) => {
      await page.setViewportSize({ width: 360, height: 780 });
      // The mark is written the way `.11` writes it: a real PUT with the ingest token of the local test server.
      const tokenFile = process.env.YOLO_E2E_TOKEN_FILE ?? "";
      if (!tokenFile.replaceAll("\\", "/").includes("/.handfree-output/")) throw new Error("YOLO_E2E_TOKEN_FILE must be the random token file made under .handfree-output for the local test dashboard, never a production token");
      const token = readFileSync(tokenFile, "utf8").trim();
      const files = await recordedFiles(page);
      const instant = files[2]!.startMs + 21_000;
      const response = await request.put("/api/v1/camera/detections", {
        headers: { Authorization: `Bearer ${token}` },
        data: {
          object_id: 2,
          day_start: "2026-10-09T16:00:00.000Z",
          day_end: "2026-10-10T16:00:00.000Z",
          model_version: "yolo11n-onnx-e2e+rules-v1",
          marks: [{ start: new Date(instant - 3_000).toISOString(), end: new Date(instant + 3_000).toISOString(), instant: new Date(instant).toISOString(), patterns: ["person"], reason: "有人出现", confidence: 0.9, frame_filename: `yolo_2_${new Date(instant).toISOString().replace(/[:.]/g, "-")}.jpg` }],
        },
      });
      expect(response.status(), await response.text()).toBe(200);
      await openPlayer(page, "2026-10-10T04:56:20.000Z");
      await expect(page.getByTestId("camera-playback-mark")).toHaveCount(1);
      const track = (await page.getByTestId("camera-playback-scrub").locator('[data-slot="slider-track"]').boundingBox())!;
      const total = files[1]!.seconds + files[2]!.seconds;
      await page.mouse.move(track.x + track.width * ((files[1]!.seconds + 21) / total), track.y + track.height / 2);
      await page.mouse.down();
      await expect(page.getByTestId("camera-playback-mark-reason")).toContainText("有人出现");
      await page.mouse.move(track.x + track.width * 0.05, track.y + track.height / 2);
      await expect(page.getByTestId("camera-playback-mark-reason")).toHaveCount(0);
      await page.mouse.up();
      await expectPlaying(page);
    });

    test("two browsers watching the same visit from its start both show a picture", async ({ browser }) => {
      const pages = await Promise.all([0, 1].map(async () => {
        const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 360, height: 780 } });
        return context.newPage();
      }));
      try {
        await Promise.all(pages.map((page) => openPlayer(page, VISIT_1)));
        for (const page of pages) await expect(page.getByTestId("camera-playback-time")).toHaveText(/^12:42:5\d \//);
      } finally {
        await Promise.all(pages.map((page) => page.context().close()));
      }
    });

    test("in the timeline's day card the visit card, the day bar's thumb and the visit text move to the next visit", async ({ page }, info) => {
      await page.setViewportSize({ width: 360, height: 780 });
      await applyApprovedCameraSession(page);
      await page.goto(`/dev/playback-speed?${DAY}&start=${encodeURIComponent(VISIT_5)}&card=1`);
      const card = page.getByTestId("camera-visit-focus");
      const clockOf = (iso: string) => new Date(iso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
      // The newest visit is shown first; step back to the first one and play it.
      await expect(card).toHaveAttribute("data-visit-start", VISIT_5);
      for (let step = 0; step < 4; step += 1) await page.getByTestId("camera-visit-previous").click();
      await expect(card).toHaveAttribute("data-visit-start", VISIT_1);
      await expect(page.getByTestId("camera-visit-text")).toContainText("第 1 次来访的描述");
      await page.getByTestId("camera-visit-play").click();
      await expectPlaying(page);
      await expect(page.getByTestId("camera-timeline-density-flag")).toHaveText(clockOf(VISIT_1));
      await page.getByTestId("camera-playback-speed").click();
      await page.locator('[data-slot="menu-radio-item"]', { hasText: "2×" }).click();
      await expectPlaying(page);
      // To 2 s before the 15 s visit's end, so the switch comes in about a second at 2x.
      const track = (await page.getByTestId("camera-playback-scrub").locator('[data-slot="slider-track"]').boundingBox())!;
      await page.mouse.click(track.x + track.width * (13 / 15), track.y + track.height / 2);
      await expectLanded(page);

      await expect(page.getByTestId("camera-playback-next-visit")).toHaveText(`下一次来访 ${clockOf(VISIT_2)}`);
      await expect(card).toHaveAttribute("data-visit-start", VISIT_2);
      await expect(page.getByTestId("camera-visit-text")).toContainText("第 2 次来访的描述");
      await expect(page.getByTestId("camera-timeline-density-flag")).toHaveText(clockOf(VISIT_2));
      await expect(page.getByTestId("camera-visit-focus").locator('[data-testid="camera-playback"]')).toHaveCount(1);
      await page.screenshot({ path: `test-results/acceptance/visit-continue-card-${info.project.name}-${engine.variant}-360.png` });
      await expectPlaying(page);
      await expect(page.getByTestId("camera-playback-speed")).toHaveText("2×");
    });
  });
}
