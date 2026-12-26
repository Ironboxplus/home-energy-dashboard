import { expect, test, type Locator, type Page } from "@playwright/test";
import { expandShownDay, freezeClockAt, openCameraDetail, shownDay } from "../support/camera-timeline-fixtures";
import {
  allocateTestDay,
  configureFaultProxy,
  DAY_MS,
  HOUR_MS,
  leaveCameraPage,
  loadRealE2eRuntime,
  resetRealCameraTables,
  seedApprovedDay,
  seedDailyNarrative,
  shanghaiDateKey,
  shanghaiMidnight,
  SHANGHAI_TIMEZONE,
  visitStartsOn,
  type RealE2eRuntime,
  type Span,
  type TestDay,
} from "../support/real-e2e-env";

/**
 * The one-day timeline (PLAN_GO2RTC_DATA.md §2.3, the user's 2026-09-26
 * design): a day at a time with a floating day switch; date, count and strip
 * on top, then one focus card per visit, moved by ‹ ›, by swiping the card,
 * or by the strip. Always open -- no 展开/收起 (user, 2026-09-27).
 *
 * Against the real stack: every visit is a real Agent DVR recording (a seeded
 * .mkv) read back through the server's real recordings index, on a past day
 * this test owns, with the browser's clock pinned to 10:00 that day
 * (Asia/Shanghai). Sentences go in through the real narrative ingest routes,
 * the day's data connection is a real WebRTC session to go2rtc, and "no
 * connection" is a real refusal at go2rtc's door (the fault proxy answering
 * 502), never a stubbed route.
 */
test.use({ serviceWorkers: "block", timezoneId: SHANGHAI_TIMEZONE });

let runtime: RealE2eRuntime;

test.beforeAll(() => {
  runtime = loadRealE2eRuntime();
});

test.beforeEach(async () => {
  await resetRealCameraTables(runtime);
});

test.afterEach(async ({ page }) => {
  await leaveCameraPage(page, runtime);
  await resetRealCameraTables(runtime);
});

/** go2rtc's data-session endpoint as the fault proxy sees it (CAMERA_DATA_SIGNAL_URL of the stack). */
const DATA_SESSION_PATH = "/api/datasession";

/**
 * A day picked from the calendar lies this many days before the test's own
 * day. 19 keeps it on a buffer day no other test's allocateTestDay window
 * ever covers (slots are 5 + 4k days back, each covering k, k+1, k+2), so the
 * recording this puts there never takes a slot away from a later test.
 */
const PICKED_DAYS_EARLIER = 19;

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

type ThreeVisits = { day: TestDay; nowMs: number; visits: Span[] };

/** 10:00 on a day of this test's own, real recordings at 01:00, 04:00 and 07:00 -- each its own visit. */
async function threeVisitsToday(page: Page, options: { described?: boolean; extraStarts?: (day: TestDay) => number[]; filename?: string } = {}): Promise<ThreeVisits> {
  const day = await allocateTestDay(runtime);
  const nowMs = await freezeClockAt(page, day, 10, 0);
  const starts = visitStartsOn(day, { count: 3, spacingMinutes: 180, firstOffsetMinutes: 60 });
  const seeded = await seedApprovedDay(runtime, page.context(), day, [...starts, ...(options.extraStarts?.(day) ?? [])], { described: options.described, filename: options.filename });
  return { day, nowMs, visits: seeded.slice(0, 3) };
}

/** The focus card's own clock label, as a Shanghai browser renders it. */
function clockOf(ms: number): string {
  return new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: SHANGHAI_TIMEZONE });
}

/** The header's own formula (camera-timeline.tsx): recorded time over the day's elapsed time, one decimal. */
function coverageText(day: TestDay, nowMs: number, visits: readonly Span[]): string {
  const recorded = visits.reduce((sum, visit) => sum + (visit.end - visit.start), 0);
  return `已录制 ${((recorded / (nowMs - day.midnightMs)) * 100).toFixed(1)}%`;
}

/** zh-CN date as the calendar's `data-day` attribute renders it in a Shanghai browser. */
function calendarDayAttribute(ms: number): string {
  return new Date(ms).toLocaleDateString("zh-CN", { timeZone: SHANGHAI_TIMEZONE });
}

/** The day label the pager shows for a day that is neither 今天, 昨天 nor 前天: "12月6日 周日". */
function dayLabel(ms: number): string {
  const [year, month, date] = shanghaiDateKey(ms).split("-").map(Number) as [number, number, number];
  return `${month}月${date}日 ${WEEKDAYS[new Date(Date.UTC(year, month - 1, date)).getUTCDay()]}`;
}

/**
 * Day and visit changes slide: for ~300ms the outgoing card is still in the
 * DOM beside the incoming one. A strict locator fails at once on two matches
 * (strict-mode violations are not retried), so wait for the exit to finish.
 */
async function settled(locator: Locator): Promise<Locator> {
  await expect(locator).toHaveCount(1);
  return locator;
}

async function swipe(page: Page, target: Locator, dx: number) {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (!box) throw new Error("nothing to swipe");
  const y = box.y + box.height / 2;
  const x = box.x + box.width / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 8 });
  await page.mouse.up();
}

test.describe("camera timeline: one day at a time", () => {
  test("opens on today, already open: date, coverage, strip and the newest visit's card, with no 展开/收起 button", async ({ page }) => {
    const { day: testDay, nowMs, visits } = await threeVisitsToday(page);

    await openCameraDetail(page);
    const day = shownDay(page);
    await expect(day).toHaveCount(1);
    await expect(day.getByTestId("camera-day-label")).toHaveText("今天");
    await expect(day.getByTestId("camera-day-count")).toHaveCount(0);
    await expect(day.getByTestId("camera-day-coverage")).toHaveText(coverageText(testDay, nowMs, visits));
    await expect(day.getByTestId("camera-timeline-density")).toBeVisible();
    await expect(day.getByTestId("camera-visit-focus")).toBeVisible();
    await expect(day.getByTestId("camera-day-expand")).toHaveCount(0);
    await expect(day.getByTestId("camera-day-collapse")).toHaveCount(0);
  });

  test("the newest visit is shown first; ‹ › step through the others", async ({ page }) => {
    const { visits } = await threeVisitsToday(page);
    await openCameraDetail(page);
    const day = await expandShownDay(page);

    const focus = day.getByTestId("camera-visit-focus");
    await expect(focus.getByTestId("camera-visit-position")).toHaveText("第 3 段 / 共 3 段");
    await expect(focus.getByTestId("camera-visit-clock")).toHaveText(clockOf(visits[2]!.start));
    await expect(focus.getByTestId("camera-visit-next")).toBeDisabled();

    await focus.getByTestId("camera-visit-previous").click();
    await expect(focus.getByTestId("camera-visit-position")).toHaveText("第 2 段 / 共 3 段");
    await expect(await settled(focus.getByTestId("camera-visit-clock"))).toHaveText(clockOf(visits[1]!.start));

    await focus.getByTestId("camera-visit-previous").click();
    await expect(focus.getByTestId("camera-visit-previous")).toBeDisabled();
    await focus.getByTestId("camera-visit-next").click();
    await expect(focus.getByTestId("camera-visit-position")).toHaveText("第 2 段 / 共 3 段");
  });

  test("opening the day asks for its own real data connection, scoped to that local day", async ({ page }) => {
    const day = await allocateTestDay(runtime);
    await freezeClockAt(page, day, 10, 0);
    await seedApprovedDay(runtime, page.context(), day, visitStartsOn(day, { count: 2, spacingMinutes: 180, firstOffsetMinutes: 60 }));
    const request = page.waitForRequest((candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/api/v1/camera/data/signal");
    await openCameraDetail(page);
    const signal = await request;
    const url = new URL(signal.url());
    expect(new Date(url.searchParams.get("start")!).getTime()).toBe(day.midnightMs);
    expect(new Date(url.searchParams.get("end")!).getTime()).toBe(day.midnightMs + DAY_MS);
    // The browser names a window, never a file.
    expect(url.search).not.toMatch(/\.mkv|filename/i);
    for (const filename of runtime.recordingFilenames) expect(signal.postData() ?? "").not.toContain(filename);
    // ...and go2rtc really answers it through the server.
    const response = await signal.response();
    expect(response?.status()).toBe(201);
  });

  test("swiping the card moves one visit at a time, leftwards to the later one", async ({ page }) => {
    await threeVisitsToday(page);
    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const focus = day.getByTestId("camera-visit-focus");

    await swipe(page, await settled(focus.getByTestId("camera-visit-play")), 160);
    await expect(focus.getByTestId("camera-visit-position")).toHaveText("第 2 段 / 共 3 段");
    await swipe(page, await settled(focus.getByTestId("camera-visit-play")), -160);
    await expect(focus.getByTestId("camera-visit-position")).toHaveText("第 3 段 / 共 3 段");
    // A swipe is not a tap: no player opened along the way.
    await expect(page.getByTestId("camera-playback")).toHaveCount(0);
  });

  test("releasing the strip moves to the visit under the thumb and plays it", async ({ page }) => {
    await threeVisitsToday(page);
    await openCameraDetail(page);
    const day = shownDay(page);
    const strip = day.getByTestId("camera-timeline-density");
    const track = strip.locator('[data-slot="slider-track"]');
    await track.scrollIntoViewIfNeeded();
    const box = await track.boundingBox();
    if (!box) throw new Error("strip has no box");
    // The extent is [00:00, 10:00]; 04:00 is 40% along.
    await page.mouse.click(box.x + box.width * 0.4, box.y + box.height / 2);

    await expect(day.getByTestId("camera-visit-position")).toHaveText("第 2 段 / 共 3 段");
    // User, 2026-09-26: "拖动之后应该是自动播放才对" -- no second press.
    await expect(day.getByTestId("camera-playback")).toHaveCount(1);
  });

  test("mid-drag, the strip's card shows the visit a release would open: its time and what the model saw", async ({ page }) => {
    const { visits } = await threeVisitsToday(page, { described: true });
    await openCameraDetail(page);
    const day = shownDay(page);
    const strip = day.getByTestId("camera-timeline-density");
    const thumb = strip.locator('[data-slot="slider-thumb"]');
    const track = strip.locator('[data-slot="slider-track"]');
    await thumb.scrollIntoViewIfNeeded();
    const thumbBox = await thumb.boundingBox();
    const trackBox = await track.boundingBox();
    if (!thumbBox || !trackBox) throw new Error("strip has no box");
    const y = thumbBox.y + thumbBox.height / 2;
    await page.mouse.move(thumbBox.x + thumbBox.width / 2, y);
    await page.mouse.down();
    // The extent is [00:00, 10:00]; 04:00 is 40% along -- the second visit.
    await page.mouse.move(trackBox.x + trackBox.width * 0.4, y, { steps: 5 });

    const card = strip.getByTestId("camera-timeline-density-preview");
    const visit = card.getByTestId("camera-timeline-density-preview-visit");
    await expect(visit).toHaveAttribute("data-state", "described");
    await expect(visit).toContainText(clockOf(visits[1]!.start));
    // seedApprovedDay's default sentence for the second visit, written through the real ingest route.
    await expect(card.getByTestId("camera-timeline-density-preview-text")).toHaveText("第 2 次来访经过。");
    await expect(card.getByTestId("camera-timeline-thumbnail")).toHaveCount(1);
    await page.mouse.up();
  });

  test("the floating day switch pages to yesterday and back, one day on screen throughout", async ({ page }) => {
    await threeVisitsToday(page);
    await openCameraDetail(page);
    const pager = page.getByTestId("camera-day-pager");
    await expect(pager.getByTestId("camera-day-newer")).toBeDisabled();

    await pager.getByTestId("camera-day-older").click();
    await expect(shownDay(page)).toHaveCount(1);
    await expect(await settled(shownDay(page).getByTestId("camera-day-label"))).toHaveText("昨天");
    // allocateTestDay keeps the days around the test's own empty on the real server.
    await expect(shownDay(page).getByTestId("camera-day-coverage")).toHaveText("已录制 0.0%");
    await expect(shownDay(page).getByTestId("camera-day-empty")).toBeVisible();

    await pager.getByTestId("camera-day-newer").click();
    await expect(await settled(shownDay(page).getByTestId("camera-day-label"))).toHaveText("今天");
  });

  test("paging past the loaded days fetches older ones instead of stopping", async ({ page }) => {
    await threeVisitsToday(page);
    await openCameraDetail(page);
    const pager = page.getByTestId("camera-day-pager");
    // Three days load first (今天/昨天/前天); the fourth needs a wider read.
    for (let step = 0; step < 3; step += 1) {
      await pager.getByTestId("camera-day-older").click();
      await settled(shownDay(page));
    }
    // The fourth day arrives only after the wider real read, so poll the whole set.
    await expect.poll(async () => {
      const labels = await shownDay(page).getByTestId("camera-day-label").allTextContents();
      return labels.length === 1 && !/今天|昨天|前天/.test(labels[0]!);
    }).toBe(true);
  });

  test("the calendar between the day buttons jumps to any earlier day, reads only that week, and ‹ › carry on from there", async ({ page }) => {
    let pickedMs = 0;
    const { day } = await threeVisitsToday(page, {
      extraStarts: (testDay) => {
        pickedMs = testDay.midnightMs - PICKED_DAYS_EARLIER * DAY_MS + 9 * HOUR_MS;
        return [pickedMs];
      },
    });
    const pickedMidnight = shanghaiMidnight(pickedMs);
    const recordingRanges: Array<{ start: number; end: number }> = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname !== "/api/v1/camera/recordings" || url.searchParams.get("view") === "days") return;
      recordingRanges.push({ start: new Date(url.searchParams.get("start")!).getTime(), end: new Date(url.searchParams.get("end")!).getTime() });
    });
    await openCameraDetail(page);
    const pager = page.getByTestId("camera-day-pager");

    await pager.getByTestId("camera-day-calendar").click();
    const sheet = page.getByTestId("camera-day-calendar-sheet");
    await expect(sheet).toBeVisible();
    if (shanghaiDateKey(pickedMs).slice(0, 7) !== day.dateKey.slice(0, 7)) await sheet.locator(".rdp-button_previous").click();
    // Enabled because the real days read lists the real recording put there.
    const pickedDay = sheet.locator(`[data-day="${calendarDayAttribute(pickedMs)}"]`);
    await expect(pickedDay).toBeEnabled({ timeout: 20_000 });
    await pickedDay.click();
    await expect(sheet).toHaveCount(0);

    await expect.poll(async () => shownDay(page).getByTestId("camera-day-label").allTextContents()).toEqual([dayLabel(pickedMs)]);
    // One read around the picked day, never wider than the API's 7 days.
    const last = recordingRanges.at(-1)!;
    expect(last.start).toBeLessThanOrEqual(pickedMidnight);
    expect(last.end).toBeGreaterThan(pickedMidnight);
    expect(last.end - last.start).toBeLessThanOrEqual(7 * DAY_MS);

    // Both directions still step, newer included, even from a picked week.
    await pager.getByTestId("camera-day-newer").click();
    await expect(await settled(shownDay(page).getByTestId("camera-day-label"))).toHaveText(dayLabel(pickedMidnight + DAY_MS + HOUR_MS));
  });

  test("the calendar offers no day after today", async ({ page }) => {
    const { day } = await threeVisitsToday(page);
    await openCameraDetail(page);
    await page.getByTestId("camera-day-calendar").click();
    const sheet = page.getByTestId("camera-day-calendar-sheet");
    await expect(sheet.locator(`[data-day="${calendarDayAttribute(day.midnightMs + HOUR_MS)}"]`)).toBeEnabled({ timeout: 20_000 });
    const tomorrowMs = day.midnightMs + DAY_MS + HOUR_MS;
    if (shanghaiDateKey(tomorrowMs).slice(0, 7) === day.dateKey.slice(0, 7)) {
      await expect(sheet.locator(`[data-day="${calendarDayAttribute(tomorrowMs)}"]`)).toBeDisabled();
    }
  });

  test("the day's sentence is shown whole -- never clipped to two lines", async ({ page }) => {
    const day = await allocateTestDay(runtime);
    await freezeClockAt(page, day, 10, 0);
    await seedApprovedDay(runtime, page.context(), day, visitStartsOn(day, { count: 2, spacingMinutes: 180, firstOffsetMinutes: 60 }));
    const summary = "凌晨至清晨时段，仓库内有玉米堆、积水、动物活动及偶发强光、烟雾、模糊人形或车辆经过；上午有人在院子里翻晒玉米，中午前后两次有人进出大门，午后院内安静，傍晚有人收拾工具并关好了门。";
    // "Today" heads its card with the previous day's summary (昨天汇总), so both days hold it, as the real narrator writes them.
    await seedDailyNarrative(runtime, { date: day.dateKey, status: "reported", summary });
    await seedDailyNarrative(runtime, { date: shanghaiDateKey(day.midnightMs - DAY_MS + HOUR_MS), status: "reported", summary });
    await openCameraDetail(page);

    const headline = shownDay(page).getByTestId("camera-day-headline");
    await expect(headline).toHaveText(summary);
    const clipped = await headline.evaluate((element) => element.scrollHeight > element.clientHeight + 1);
    expect(clipped).toBe(false);
  });

  test("a described visit reads its sentence with the machine mark", async ({ page }) => {
    await threeVisitsToday(page, { described: true });
    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const text = day.getByTestId("camera-visit-text");
    await expect(text).toContainText("第 3 次来访经过。");
    await expect(text.getByTestId("camera-timeline-machine-mark")).toBeVisible();
  });

  test("▶ turns the frame into the player in place, playing the real recording, and closes back to the frame", async ({ page }) => {
    await threeVisitsToday(page);
    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const focus = day.getByTestId("camera-visit-focus");

    await focus.getByTestId("camera-visit-play").click();
    const player = focus.getByTestId("camera-playback");
    await expect(player).toBeVisible();
    // go2rtc streams the visit's real .mkv over the day's real data connection and the <video> decodes it.
    await expect(player.getByTestId("camera-playback-progress")).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => player.locator("video").evaluate((video: HTMLVideoElement) => video.readyState >= 2 && video.videoWidth > 0), { timeout: 30_000 })
      .toBe(true);
    // Swiping is off while the player is up.
    await expect(focus.getByTestId("camera-visit-play")).toHaveCount(0);

    await player.getByTestId("camera-playback-close").click();
    await expect(focus.getByTestId("camera-visit-play")).toBeVisible();
    await expect(focus.getByTestId("camera-playback")).toHaveCount(0);
  });

  test("▶ with go2rtc really refusing the data connection says it cannot connect, and can be closed", async ({ page }) => {
    await threeVisitsToday(page);
    // The real server forwards to go2rtc through the fault proxy; it answers 502 there, so the server's route really fails.
    await configureFaultProxy(runtime, { rules: [{ method: "POST", pathPrefix: DATA_SESSION_PATH, status: 502 }] });
    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const focus = day.getByTestId("camera-visit-focus");

    await focus.getByTestId("camera-visit-play").click();
    const player = focus.getByTestId("camera-playback");
    await expect(player).toBeVisible();
    await expect(player.getByTestId("camera-playback-error")).toContainText("连不上", { timeout: 30_000 });
    await expect(focus.getByTestId("camera-visit-play")).toHaveCount(0);

    await player.getByTestId("camera-playback-close").click();
    await expect(focus.getByTestId("camera-visit-play")).toBeVisible();
    await expect(focus.getByTestId("camera-playback")).toHaveCount(0);
  });

  test("with no frame to show, the card still reads as a recording: a camera mark, never a spinner", async ({ page }) => {
    // The visits have real sentences, and every one names the stack's real recording that has NO thumbnail file on disk
    // (recordingWithoutThumbnailFilename), so the real go2rtc data connection really has no picture to give for them.
    // Reusing recordingFilenames[0] here was wrong: its thumbs/ file exists, and go2rtc truthfully served it ("loaded").
    await threeVisitsToday(page, { described: true, filename: runtime.recordingWithoutThumbnailFilename ?? "2_ci_recording_nothumb.mkv" });
    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const thumbnail = day.getByTestId("camera-visit-focus").getByTestId("camera-timeline-thumbnail");
    await expect(thumbnail).toHaveAttribute("data-state", "unavailable", { timeout: 30_000 });
    await expect(thumbnail.locator("svg")).toBeVisible();
    await expect(thumbnail.locator(".animate-spin")).toHaveCount(0);
  });

  test("prefers-reduced-motion: a day switch leaves exactly one day, immediately", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await threeVisitsToday(page);
    await openCameraDetail(page);
    await expect(shownDay(page)).toHaveCount(1);
    await page.getByTestId("camera-day-older").click();
    // Read at once: no exit animation may leave the old day behind.
    expect(await page.getByTestId("camera-timeline").locator('section[data-testid^="camera-day-2"]').count()).toBe(1);
  });
});
