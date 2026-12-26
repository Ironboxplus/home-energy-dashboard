import { expect, test, type Page } from "@playwright/test";
import { newestTimelineDay } from "../support/camera-timeline-days";
import { stubDataSignalUnavailable } from "../support/camera-timeline-fixtures";

// PLAN_REF.MD §6.2: the strip's three-state rendering of which stretches have
// a recording, and its drag affordances. Since the one-day redesign
// (PLAN_GO2RTC_DATA.md §2.3) a release picks a visit for the focus card
// rather than starting playback; camera-timeline-day.spec.ts covers the card.
//
// Same service-worker blind spot every other camera spec that stubs /api/
// routes already documents (camera-live-preview.spec.ts's own comment):
// sw.js re-issues /api/ requests from the worker context, invisible to
// page.route().
test.use({ serviceWorkers: "block" });

async function stubAllowedAccess(page: Page) {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/access",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
  );
}

async function stubEmptyDailyNarrative(page: Page) {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/daily",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ narrative: null }) }),
  );
}

async function stubNoEvents(page: Page) {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/events",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ events: [] }) }),
  );
}

/**
 * One short "recorded" segment inside today's window, surrounded by an
 * explicit `gaps` span wide enough to cover the whole 3-day query window
 * useCameraTimeline issues -- so every day's window ends up fully tiled
 * between exactly two states (`recorded` where the segment sits, `no-
 * recording` everywhere else), with NO `unknown` span anywhere (indexed_from
 * is set far enough back, and there is no pipeline-fault input at all).
 */
async function stubOneRecordedSegmentToday(page: Page): Promise<{ startIso: string; endIso: string }> {
  const now = Date.now();
  const segmentStart = now - 10 * 60_000;
  const segmentEnd = segmentStart + 20_000;
  await page.route(
    (url) => url.pathname === "/api/v1/camera/recordings",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          object_id: 2,
          range: { start: new Date(now - 3 * 24 * 3600_000).toISOString(), end: new Date(now).toISOString() },
          segments: [{ start: new Date(segmentStart).toISOString(), end: new Date(segmentEnd).toISOString(), contains_alert: false, contains_ai_alert: false }],
          gaps: [
            { start: new Date(now - 10 * 24 * 3600_000).toISOString(), end: new Date(segmentStart).toISOString() },
            { start: new Date(segmentEnd).toISOString(), end: new Date(now).toISOString() },
          ],
          indexed_from: new Date(now - 30 * 24 * 3600_000).toISOString(),
        }),
      }),
  );
  return { startIso: new Date(segmentStart).toISOString(), endIso: new Date(segmentEnd).toISOString() };
}

/** The real index read failing outright -- no AGENT_DVR_FILEDB_PATH and no
 * reachable Agent DVR in this harness would answer the same way unstubbed
 * (tests/e2e/camera-timeline-playback.spec.ts's own third test), but this
 * spec stubs it explicitly so the "unknown" rendering does not depend on
 * real network unreachability timing out. */
async function stubRecordingsUnavailable(page: Page): Promise<void> {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/recordings",
    (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "internal_error", message: "暂时无法读取摄像头录像索引。" } }) }),
  );
}

async function openCameraDetail(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
}

function todaySection(page: Page) {
  return newestTimelineDay(page);
}

test.describe("camera timeline density strip", () => {
  test("renders both 'event' and 'quiet' blocks for a day with a real recording and a real gap", async ({ page }) => {
    await stubAllowedAccess(page);
    await stubEmptyDailyNarrative(page);
    await stubNoEvents(page);
    await stubOneRecordedSegmentToday(page);

    await openCameraDetail(page);

    const strip = todaySection(page).getByTestId("camera-timeline-density");
    await expect(strip).toBeVisible();
    const blocks = strip.getByTestId("camera-timeline-density-block");
    await expect(blocks.first()).toBeVisible();

    const states = await blocks.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-density-state")));
    expect(states).toContain("event");
    expect(states).toContain("quiet");
    expect(states).not.toContain("unknown");
  });

  test("every short visit stays visible on the strip, not painted over by the quiet stretch after it", async ({ page }) => {
    await stubAllowedAccess(page);
    await stubEmptyDailyNarrative(page);
    await stubNoEvents(page);
    const now = Date.now();
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    // Six 20-second visits spread over the day so far.
    const span = now - midnight.getTime();
    const segments = Array.from({ length: 6 }, (_, index) => {
      const start = midnight.getTime() + Math.round(((index + 0.5) / 6.5) * span);
      return { start: new Date(start).toISOString(), end: new Date(start + 20_000).toISOString(), contains_alert: false, contains_ai_alert: false };
    });
    await page.route(
      (url) => url.pathname === "/api/v1/camera/recordings",
      (route) => route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ object_id: 2, range: { start: new Date(now - 3 * 24 * 3600_000).toISOString(), end: new Date(now).toISOString() }, segments, gaps: [], indexed_from: new Date(now - 30 * 24 * 3600_000).toISOString() }),
      }),
    );

    await openCameraDetail(page);
    const events = todaySection(page).locator('[data-testid="camera-timeline-density-block"][data-density-state="event"]');
    await expect(events).toHaveCount(6);
    // Hit-testing only sees what is inside the viewport.
    await todaySection(page).getByTestId("camera-timeline-density").scrollIntoViewIfNeeded();
    // What is actually painted at each visit's centre is the visit's own block.
    // (Blocks are pointer-events:none, which hit-testing skips; lift that for
    // the measurement only. The thumb is set aside too: it rests on the newest
    // visit on purpose -- it is the pointer saying "this one" -- and is not
    // what this test is about.)
    const hits = await events.evaluateAll((nodes) => {
      const blocks = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="camera-timeline-density-block"]'));
      const thumb = nodes[0]?.closest('[data-testid="camera-timeline-density"]')?.querySelector<HTMLElement>('[data-slot="slider-thumb"]') ?? null;
      for (const block of blocks) block.style.pointerEvents = "auto";
      if (thumb) thumb.style.visibility = "hidden";
      const result = nodes.map((node) => {
        const box = node.getBoundingClientRect();
        return document.elementsFromPoint(box.left + box.width / 2, box.top + box.height / 2).find((hit) => hit.getAttribute("data-testid") === "camera-timeline-density-block") === node;
      });
      for (const block of blocks) block.style.pointerEvents = "";
      if (thumb) thumb.style.visibility = "";
      return result;
    });
    expect(hits).toEqual([true, true, true, true, true, true]);
  });

  // User, 2026-09-25: "你总是不去设计UI，而是…用caption去弥补：比如拖动一下横条
  // 就可以xxx". The strip must say it can be dragged by how it looks, and say
  // what a colour means where the finger is -- not in sentences above it.
  test("says it can be dragged, and what is under the thumb, without any instructions", async ({ page }) => {
    await stubAllowedAccess(page);
    await stubEmptyDailyNarrative(page);
    await stubNoEvents(page);
    await stubOneRecordedSegmentToday(page);

    await openCameraDetail(page);
    const strip = todaySection(page).getByTestId("camera-timeline-density");
    await expect(strip).toBeVisible();

    // The old sentence and the colour legend are gone.
    await expect(page.getByText("拖动或点一下横条，可以跳到那一刻的画面。")).toHaveCount(0);
    await expect(page.getByTestId("camera-timeline-density-legend")).toHaveCount(0);

    // A grip-lined handle, a clock flag that is up before anyone drags, and
    // the strip's two ends labelled with real clocks.
    const thumb = strip.locator('[data-slot="slider-thumb"]');
    expect(await thumb.locator("span").count()).toBeGreaterThanOrEqual(3);
    await expect(strip.getByTestId("camera-timeline-density-flag")).toHaveText(/^\d{2}:\d{2}$/);
    await expect(strip.getByTestId("camera-timeline-density-start")).toHaveText(/^\d{2}:\d{2}$/);
    await expect(strip.getByTestId("camera-timeline-density-end")).toHaveText(/^\d{2}:\d{2}$/);

    // Mid-drag, the card names the state under the thumb -- over a quiet
    // stretch here (the only recording is 10 minutes before now).
    const track = strip.locator('[data-slot="slider-track"]');
    await thumb.scrollIntoViewIfNeeded();
    const thumbBox = await thumb.boundingBox();
    const trackBox = await track.boundingBox();
    if (!thumbBox || !trackBox) throw new Error("slider has no bounding box");
    await page.mouse.move(thumbBox.x + thumbBox.width / 2, thumbBox.y + thumbBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(trackBox.x + trackBox.width * 0.3, thumbBox.y + thumbBox.height / 2, { steps: 5 });
    const state = strip.getByTestId("camera-timeline-density-preview-state");
    await expect(state).toHaveAttribute("data-density-state", "quiet");
    await expect(state).toHaveText("没有录像");
    await page.mouse.up();
  });

  test("an index read that fails outright renders 'unknown', never 'quiet' -- the one collapse that must not happen", async ({ page }) => {
    await stubAllowedAccess(page);
    await stubEmptyDailyNarrative(page);
    await stubNoEvents(page);
    await stubRecordingsUnavailable(page);

    await openCameraDetail(page);

    const strip = todaySection(page).getByTestId("camera-timeline-density");
    await expect(strip).toBeVisible();
    const blocks = strip.getByTestId("camera-timeline-density-block");
    const states = await blocks.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-density-state")));

    expect(states.length).toBeGreaterThan(0);
    expect(new Set(states)).toEqual(new Set(["unknown"]));
    // The money assertion: the day must agree with the strip, not relabel an
    // unreadable day as an ordinary empty one.
    await expect(todaySection(page).getByTestId("camera-day-coverage")).toHaveText("读不到记录");
    await expect(todaySection(page).getByText("没有录像")).toHaveCount(0);
  });

  test("a real drag shows a live clock preview, then on release opens the day on the visit it picked and plays it", async ({ page }) => {
    await stubAllowedAccess(page);
    await stubEmptyDailyNarrative(page);
    await stubNoEvents(page);
    await stubOneRecordedSegmentToday(page);
    await stubDataSignalUnavailable(page);

    await openCameraDetail(page);

    const thumb = todaySection(page).locator('[data-slot="slider-thumb"]').first();
    await expect(thumb).toBeVisible();
    await thumb.scrollIntoViewIfNeeded();
    const thumbBox = await thumb.boundingBox();
    const track = todaySection(page).locator('[data-slot="slider-track"]').first();
    const trackBox = await track.boundingBox();
    if (!thumbBox || !trackBox) throw new Error("slider thumb/track has no bounding box");

    const startX = thumbBox.x + thumbBox.width / 2;
    const startY = thumbBox.y + thumbBox.height / 2;
    const targetX = trackBox.x + trackBox.width * 0.25;

    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(targetX, startY, { steps: 5 });

    const preview = todaySection(page).getByTestId("camera-timeline-density-preview");
    await expect(preview).toBeVisible();
    await expect(preview.getByTestId("camera-timeline-density-preview-clock")).toHaveText(/^\d{2}:\d{2}$/);

    await page.mouse.up();

    await expect(preview).toHaveCount(0);
    // The only visit is the one it snaps to, wherever the thumb was let go.
    await expect(todaySection(page).getByTestId("camera-visit-position")).toHaveText("第 1 段 / 共 1 段");
    // User, 2026-09-26: "拖动之后应该是自动播放才对" -- the release starts playback.
    await expect(todaySection(page).getByTestId("camera-playback")).toHaveCount(1);
  });

  // PLAN_REF.MD §12.2's standing rule (reduced-motion-cell-reveal.spec.ts is
  // the precedent this follows): every new animation needs its own proof, not
  // a trust that the shared mechanism happens to cover it. This strip's fade
  // relies on the ambient `<MotionConfig reducedMotion="user">` dashboard-
  // overview.tsx already wraps the whole camera detail view in (the same
  // mechanism energy-domain-card.tsx's morphTransition documents), rather
  // than a component-level prop -- so the thing worth proving is that
  // reaching the strip through THAT real tree still collapses the fade under
  // a real `prefers-reduced-motion: reduce`, not merely that the underlying
  // transitions.ts helper returns duration 0 in isolation (already covered by
  // a plain unit test elsewhere).
  test("prefers-reduced-motion: the strip's own fade-in is not left running", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await stubAllowedAccess(page);
    await stubEmptyDailyNarrative(page);
    await stubNoEvents(page);
    await stubOneRecordedSegmentToday(page);

    await openCameraDetail(page);

    const strip = todaySection(page).getByTestId("camera-timeline-density");
    await expect(strip).toBeVisible();
    // Read immediately, with no wait for any transition to settle -- under
    // reduced motion the opacity must already be 1 by the time this reads,
    // never mid-fade.
    const opacity = await strip.evaluate((node) => getComputedStyle(node).opacity);
    expect(Number(opacity)).toBe(1);
  });
});
