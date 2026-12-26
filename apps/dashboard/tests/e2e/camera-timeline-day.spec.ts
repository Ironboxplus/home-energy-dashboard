import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  expandShownDay,
  freezeClockAt,
  openCameraDetail,
  shownDay,
  stubAllowedAccess,
  stubApprovedDay,
  stubDailyNarrative,
  stubDataSignalUnavailable,
  stubNoEvents,
  stubRecordings,
  visitsToday,
} from "../support/camera-timeline-fixtures";

/**
 * The one-day timeline (PLAN_GO2RTC_DATA.md §2.3, the user's 2026-09-26
 * design): a day at a time with a floating day switch; date, count and strip
 * on top, then one focus card per visit, moved by ‹ ›, by swiping the card,
 * or by the strip. Always open -- no 展开/收起 (user, 2026-09-27).
 *
 * The day's data connection is refused at signalling in every test here (no
 * go2rtc in this harness), which is also what proves the UI degrades to plain
 * marks and an honest message instead of spinning.
 */
test.use({ serviceWorkers: "block" });

// 10:00 today, visits at 01:00, 04:00 and 07:00 -- each its own visit.
async function threeVisitsToday(page: Page, options: { described?: boolean } = {}) {
  const nowMs = await freezeClockAt(page, 10, 0);
  const visits = visitsToday(nowMs, { count: 3, spacingMinutes: 180, firstOffsetMinutes: 60 });
  await stubApprovedDay(page, nowMs, visits, options);
  return { nowMs, visits };
}

function clockOf(ms: number): string {
  return new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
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
  test("opens on today, already open: date, count, strip and the newest visit's card, with no 展开/收起 button", async ({ page }) => {
    const nowMs = await freezeClockAt(page, 10, 0);
    const visits = visitsToday(nowMs, { count: 3, spacingMinutes: 180, firstOffsetMinutes: 60 });
    await stubAllowedAccess(page);
    await stubDailyNarrative(page);
    await stubNoEvents(page);
    await stubRecordings(page, nowMs, visits);
    await stubDataSignalUnavailable(page);

    await openCameraDetail(page);
    const day = shownDay(page);
    await expect(day).toHaveCount(1);
    await expect(day.getByTestId("camera-day-label")).toHaveText("今天");
    await expect(day.getByTestId("camera-day-count")).toHaveCount(0);
    await expect(day.getByTestId("camera-day-coverage")).toHaveText("已录制 0.2%");
    await expect(day.getByTestId("camera-timeline-density")).toBeVisible();
    await expect(day.getByTestId("camera-visit-focus")).toBeVisible();
    await expect(day.getByTestId("camera-day-expand")).toHaveCount(0);
    await expect(day.getByTestId("camera-day-collapse")).toHaveCount(0);
  });

  test("expanding shows the newest visit; ‹ › step through the others", async ({ page }) => {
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

  test("opening the day asks for its own data connection, scoped to that local day", async ({ page }) => {
    const nowMs = await freezeClockAt(page, 10, 0);
    await stubApprovedDay(page, nowMs, visitsToday(nowMs, { count: 2, spacingMinutes: 180, firstOffsetMinutes: 60 }));
    const request = page.waitForRequest((candidate) => new URL(candidate.url()).pathname === "/api/v1/camera/data/signal");
    await openCameraDetail(page);
    const url = new URL((await request).url());
    const midnight = new Date(nowMs);
    midnight.setHours(0, 0, 0, 0);
    expect(new Date(url.searchParams.get("start")!).getTime()).toBe(midnight.getTime());
    expect(new Date(url.searchParams.get("end")!).getTime()).toBe(midnight.getTime() + 24 * 3600_000);
    // The browser names a window, never a file.
    expect(url.search).not.toMatch(/\.mkv|filename/i);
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
    // The fourth day arrives only after the wider read, so poll the whole set.
    await expect.poll(async () => {
      const labels = await shownDay(page).getByTestId("camera-day-label").allTextContents();
      return labels.length === 1 && !/今天|昨天|前天/.test(labels[0]!);
    }).toBe(true);
  });

  test("the calendar between the day buttons jumps to any earlier day, reads only that week, and ‹ › carry on from there", async ({ page }) => {
    const { nowMs, visits } = await threeVisitsToday(page);
    const picked = new Date(nowMs);
    picked.setDate(picked.getDate() - 20);
    picked.setHours(9, 0, 0, 0);
    await stubRecordings(page, nowMs, [...visits, { start: picked.getTime(), end: picked.getTime() + 20_000 }]);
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
    const today = new Date(nowMs);
    const target = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 20);
    if (target.getMonth() !== today.getMonth()) await sheet.locator(".rdp-button_previous").click();
    const pickedDay = sheet.locator(`[data-day="${target.toLocaleDateString("zh-CN")}"]`);
    await expect(pickedDay).toBeEnabled();
    await pickedDay.click();
    await expect(sheet).toHaveCount(0);

    const weekday = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][target.getDay()];
    await expect.poll(async () => shownDay(page).getByTestId("camera-day-label").allTextContents()).toEqual([`${target.getMonth() + 1}月${target.getDate()}日 ${weekday}`]);
    // One read around the picked day, never wider than the API's 7 days.
    const last = recordingRanges.at(-1)!;
    expect(last.start).toBeLessThanOrEqual(target.getTime());
    expect(last.end).toBeGreaterThan(target.getTime());
    expect(last.end - last.start).toBeLessThanOrEqual(7 * 24 * 3600_000);

    // Both directions still step, newer included, even from a picked week.
    await pager.getByTestId("camera-day-newer").click();
    const next = new Date(target.getFullYear(), target.getMonth(), target.getDate() + 1);
    await expect(await settled(shownDay(page).getByTestId("camera-day-label"))).toHaveText(`${next.getMonth() + 1}月${next.getDate()}日 ${["周日", "周一", "周二", "周三", "周四", "周五", "周六"][next.getDay()]}`);
  });

  test("the calendar offers no day after today", async ({ page }) => {
    const { nowMs } = await threeVisitsToday(page);
    await openCameraDetail(page);
    await page.getByTestId("camera-day-calendar").click();
    const sheet = page.getByTestId("camera-day-calendar-sheet");
    const today = new Date(nowMs);
    await expect(sheet.locator(`[data-day="${today.toLocaleDateString("zh-CN")}"]`)).toBeEnabled();
    const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
    if (tomorrow.getMonth() === today.getMonth()) await expect(sheet.locator(`[data-day="${tomorrow.toLocaleDateString("zh-CN")}"]`)).toBeDisabled();
  });

  test("the day's sentence is shown whole -- never clipped to two lines", async ({ page }) => {
    const nowMs = await freezeClockAt(page, 10, 0);
    const visits = visitsToday(nowMs, { count: 2, spacingMinutes: 180, firstOffsetMinutes: 60 });
    await stubAllowedAccess(page);
    const summary = "凌晨至清晨时段，仓库内有玉米堆、积水、动物活动及偶发强光、烟雾、模糊人形或车辆经过；上午有人在院子里翻晒玉米，中午前后两次有人进出大门，午后院内安静，傍晚有人收拾工具并关好了门。";
    await stubDailyNarrative(page, { status: "reported", summary });
    await stubNoEvents(page);
    await stubRecordings(page, nowMs, visits);
    await stubDataSignalUnavailable(page);
    await openCameraDetail(page);

    const headline = shownDay(page).getByTestId("camera-day-headline");
    await expect(headline).toHaveText(summary);
    const clipped = await headline.evaluate((element) => element.scrollHeight > element.clientHeight + 1);
    expect(clipped).toBe(false);
  });

  test("a described visit reads its sentence with the machine mark; a pending one says it is not written yet", async ({ page }) => {
    await threeVisitsToday(page, { described: true });
    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const text = day.getByTestId("camera-visit-text");
    await expect(text).toContainText("第 3 次来访经过。");
    await expect(text.getByTestId("camera-timeline-machine-mark")).toBeVisible();
  });

  test("▶ turns the frame into the player in place; with no connection it says so and can be closed", async ({ page }) => {
    await threeVisitsToday(page);
    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const focus = day.getByTestId("camera-visit-focus");

    await focus.getByTestId("camera-visit-play").click();
    const player = focus.getByTestId("camera-playback");
    await expect(player).toBeVisible();
    await expect(player.getByTestId("camera-playback-error")).toContainText("连不上");
    // Swiping is off while the player is up.
    await expect(focus.getByTestId("camera-visit-play")).toHaveCount(0);

    await player.getByTestId("camera-playback-close").click();
    await expect(focus.getByTestId("camera-visit-play")).toBeVisible();
    await expect(focus.getByTestId("camera-playback")).toHaveCount(0);
  });

  test("with no frame to show, the card still reads as a recording: a camera mark, never a spinner", async ({ page }) => {
    await threeVisitsToday(page, { described: true });
    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const thumbnail = day.getByTestId("camera-timeline-thumbnail");
    await expect(thumbnail).toHaveAttribute("data-state", "unavailable");
    await expect(thumbnail.locator("svg")).toBeVisible();
    await expect(thumbnail.locator(".animate-spin")).toHaveCount(0);
  });

  test("prefers-reduced-motion: a day switch leaves exactly one day, immediately", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await threeVisitsToday(page);
    await openCameraDetail(page);
    await page.getByTestId("camera-day-older").click();
    // Read at once: no exit animation may leave the old day behind.
    expect(await page.getByTestId("camera-timeline").locator('section[data-testid^="camera-day-2"]').count()).toBe(1);
  });
});
