import { expect, test } from "@playwright/test";
import { freezeClockAt, openCameraDetail, shownDay, stubApprovedDay, stubCameraStatus, stubLiveStatus, visitsToday } from "../support/camera-timeline-fixtures";

test.use({ serviceWorkers: "block" });

for (const width of [320, 360, 412]) {
  test(`date navigation and drag anchor stay aligned at ${width}px without modern inline positioning`, async ({ page }) => {
    await page.setViewportSize({ width, height: 840 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const nowMs = await freezeClockAt(page, 10, 0);
    await stubApprovedDay(page, nowMs, visitsToday(nowMs, { count: 3, spacingMinutes: 180, firstOffsetMinutes: 60 }));
    await stubLiveStatus(page, () => ({ status: null, online: false }));
    await openCameraDetail(page);
    const day = shownDay(page);
    await expect(day.getByTestId("camera-day-count")).toHaveCount(0);
    await expect(day.getByTestId("camera-day-coverage")).toHaveText("已录制 0.2%");
    const titleRow = day.getByTestId("camera-day-title-row");
    await expect(titleRow.getByTestId("camera-day-coverage")).toHaveCount(1);
    // Qwen and YOLO live behind the camera status pill now, not in the day's header.
    await expect(day.getByTestId("camera-qwen-progress")).toHaveCount(0);
    await expect(day.getByTestId("camera-qwen-toggle")).toHaveCount(0);
    await expect(day.getByTestId("camera-yolo-badge")).toHaveCount(0);
    const date = await day.getByTestId("camera-day-label").boundingBox();
    const pager = await day.getByTestId("camera-day-pager").boundingBox();
    if (!date || !pager) throw new Error("missing date navigation");
    const coverage = await titleRow.getByTestId("camera-day-coverage").boundingBox();
    if (!coverage) throw new Error("missing header status");
    expect(coverage.y).toBeGreaterThanOrEqual(pager.y + pager.height);
    // The date is the pager's own middle button, between ‹ and ›.
    expect(date.x).toBeGreaterThanOrEqual(pager.x);
    expect(date.x + date.width).toBeLessThanOrEqual(pager.x + pager.width);
    expect(Math.abs(pager.y + pager.height / 2 - date.y - date.height / 2)).toBeLessThan(2);
    // Emulate the two declarations an older WebView ignores. The fallback
    // must still center the real thumb at the pointer, not below the track.
    await page.evaluate(() => {
      const discardUnsupported = () => {
        for (const node of document.querySelectorAll<HTMLElement>('[data-slot="slider-thumb"]')) {
          if (node.style.translate) node.style.removeProperty("translate");
          if (node.style.insetInlineStart) node.style.removeProperty("inset-inline-start");
        }
      };
      new MutationObserver(discardUnsupported).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["style"] });
      discardUnsupported();
    });
    const strip = day.getByTestId("camera-timeline-density");
    await strip.scrollIntoViewIfNeeded();
    const control = strip.locator('[data-slot="slider-control"]');
    const box = await control.boundingBox();
    if (!box) throw new Error("missing slider");
    for (const fraction of [0.15, 0.5, 0.85]) {
      const x = box.x + box.width * fraction;
      await page.mouse.move(x, box.y + box.height / 2);
      await page.mouse.down();
      await expect(strip.getByTestId("camera-timeline-density-preview")).toBeVisible();
      const thumb = await strip.locator('[data-slot="slider-thumb"]').boundingBox();
      if (!thumb) throw new Error("missing thumb");
      expect(Math.abs(thumb.y + thumb.height / 2 - box.y - box.height / 2)).toBeLessThan(2);
      expect(Math.abs(thumb.x + thumb.width / 2 - x)).toBeLessThan(3);
      const preview = await strip.getByTestId("camera-timeline-density-preview").boundingBox();
      if (!preview) throw new Error("missing preview");
      const picture = await strip.getByTestId("camera-timeline-density-preview").getByTestId("camera-timeline-thumbnail").boundingBox();
      if (!picture) throw new Error("missing preview picture");
      expect(picture.width).toBeGreaterThan(preview.width * 0.9);
      expect(picture.height).toBeGreaterThan(120);
      expect(preview.x).toBeGreaterThanOrEqual(-1);
      expect(preview.x + preview.width).toBeLessThanOrEqual(width + 1);
      expect(preview.y).toBeGreaterThanOrEqual(0);
      expect(preview.y + preview.height).toBeLessThanOrEqual(841);
      await page.mouse.up();
      await day.getByTestId("camera-playback-close").click();
    }
  });
}

test("the large preview flips below the strip instead of leaving the viewport", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const nowMs = await freezeClockAt(page, 10, 0);
  await stubApprovedDay(page, nowMs, visitsToday(nowMs, { count: 3, spacingMinutes: 180, firstOffsetMinutes: 60 }));
  await openCameraDetail(page);
  const strip = shownDay(page).getByTestId("camera-timeline-density");
  await strip.evaluate((element) => element.scrollIntoView({ block: "start" }));
  const box = await strip.locator('[data-slot="slider-control"]').boundingBox();
  if (!box) throw new Error("missing slider");
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2);
  await page.mouse.down();
  const preview = strip.getByTestId("camera-timeline-density-preview");
  await expect(preview).toBeVisible();
  const card = await preview.boundingBox();
  if (!card) throw new Error("missing large preview");
  expect(card.y).toBeGreaterThan(box.y + box.height);
  expect(card.y + card.height).toBeLessThanOrEqual(640);
  await page.mouse.up();
});

for (const interaction of ["mouse", "touch"] as const) {
  test(`a ${interaction} tap at the existing timeline position opens playback again`, async ({ page, isMobile }) => {
    test.skip(interaction === "touch" && !isMobile, "Touch requires a touch-enabled browser context");
    const nowMs = await freezeClockAt(page, 10, 0);
    await stubApprovedDay(page, nowMs, visitsToday(nowMs, { count: 3, spacingMinutes: 180, firstOffsetMinutes: 60 }));
    await openCameraDetail(page);
    const day = shownDay(page);
    const thumb = day.getByTestId("camera-timeline-density").locator('[data-slot="slider-thumb"]');
    await thumb.scrollIntoViewIfNeeded();
    const tap = async () => {
      const box = await thumb.boundingBox();
      if (!box) throw new Error("missing timeline thumb");
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      if (interaction === "touch") await page.touchscreen.tap(x, y);
      else await page.mouse.click(x, y);
    };
    await tap();
    await expect(day.getByTestId("camera-playback")).toHaveCount(1);
    await day.getByTestId("camera-playback-close").click();
    await tap();
    await expect(day.getByTestId("camera-playback")).toHaveCount(1);
  });
}

test("today's timeline displays yesterday's summary with its actual date", async ({ page }) => {
  const nowMs = await freezeClockAt(page, 10, 0);
  await stubApprovedDay(page, nowMs, visitsToday(nowMs, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 }));
  const yesterday = new Date(nowMs);
  yesterday.setDate(yesterday.getDate() - 1);
  const date = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;
  await page.route(url => url.pathname === "/api/v1/camera/narrative/daily", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ narrative: new URL(route.request().url()).searchParams.get("date") === date ? { status: "reported", summary: "昨天上午有人来过，下午安静。" } : null }),
  }));
  await openCameraDetail(page);
  const summary = shownDay(page).getByTestId("camera-day-summary");
  await expect(shownDay(page).getByTestId("camera-day-label")).toHaveText("今天");
  await expect(summary).toHaveAttribute("data-date", date);
  await expect(summary).toContainText("昨天汇总");
  await expect(summary.getByTestId("camera-day-headline")).toHaveText("昨天上午有人来过，下午安静。");
  await expect(page.getByTestId("domain-card-camera").getByTestId("camera-daily-headline")).toHaveText("昨天上午有人来过，下午安静。");
});

test("the Qwen dot and its sheet line follow generation, resource pause and stale heartbeat", async ({ page }) => {
  const nowMs = await freezeClockAt(page, 10, 0);
  const visits = visitsToday(nowMs, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 });
  await stubApprovedDay(page, nowMs, visits);
  await stubCameraStatus(page, nowMs);
  let phase = "working";
  await stubLiveStatus(page, () => ({ online: phase !== "offline", status: {
    object_id: 2, updated_at: new Date(nowMs).toISOString(), server: "ready", paused: phase === "paused" ? "encoding" : null,
    current: phase === "working" ? { visit_start: new Date(visits[0]!.start).toISOString(), visit_end: new Date(visits[0]!.end).toISOString(), started_at: new Date(nowMs).toISOString() } : null,
    queued: [], backlog: phase === "working" ? 42 : 41,
  } }));
  await openCameraDetail(page);
  const dot = page.getByTestId("camera-qwen-dot");
  await expect(dot).toHaveAttribute("data-state", "working");
  await page.getByTestId("camera-observability-badge").click();
  const line = page.getByTestId("camera-qwen-progress");
  await expect(line).toHaveAttribute("data-state", "working");
  await expect(line).toContainText("Qwen · 生成中 · 待 42");
  phase = "paused";
  await expect(line).toHaveAttribute("data-state", "paused", { timeout: 15_000 });
  await expect(line).toContainText("Qwen · 视频占用 · 待 41");
  await expect(dot).toHaveAttribute("data-state", "paused");
  phase = "offline";
  // One failed heartbeat keeps what was shown; the server's own verdict (online: false) is what says offline.
  await expect(line).toHaveText("Qwen · 未连接", { timeout: 15_000 });
  await expect(dot).toHaveAttribute("data-state", "offline");
});

test("the calendar disables dates without recordings and does not treat read failures as an empty month", async ({ page }) => {
  const nowMs = await freezeClockAt(page, 10, 0);
  await stubApprovedDay(page, nowMs, visitsToday(nowMs, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 }));
  let fail = true;
  await page.route(url => url.pathname === "/api/v1/camera/recordings" && url.searchParams.get("view") === "days", route => {
    if (fail) return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
    const today = new Date(nowMs);
    const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ object_id: 2, dates: [date] }) });
  });
  await openCameraDetail(page);
  await page.getByTestId("camera-day-calendar").click();
  const sheet = page.getByTestId("camera-day-calendar-sheet");
  await expect(sheet).toContainText("暂时读不到录像日期。");
  await expect(sheet).not.toContainText("这个月没有录像。");
  fail = false;
  await sheet.getByRole("button", { name: "重试", exact: true }).click();
  const today = new Date(nowMs);
  await expect(sheet.locator(`[data-day="${today.toLocaleDateString("zh-CN")}"]`)).toBeEnabled();
  // An earlier visible day has no recording and remains unselectable.
  const empty = new Date(today.getFullYear(), today.getMonth(), today.getDate() === 1 ? 2 : today.getDate() - 1);
  await expect(sheet.locator(`[data-day="${empty.toLocaleDateString("zh-CN")}"]`)).toBeDisabled();
});

test("the inverter shows daily energy before the power curve and extrema", async ({ page }) => {
  await page.goto("/?detail=solar-inverter");
  const daily = page.locator('#solar-daily-title');
  const curve = page.getByRole('heading', { name: /近24小时的功率|功率变化/, exact: true });
  await expect(daily).toBeVisible();
  await expect(curve).toHaveCount(1);
  const headings = await daily.evaluate((element) => Array.from(element.closest('[role="dialog"]')?.querySelectorAll('h3') ?? []).map(heading => heading.textContent ?? ''));
  expect(headings.indexOf("每日用电")).toBeLessThan(headings.findIndex(heading => /近24小时的功率|功率变化/.test(heading)));
});
