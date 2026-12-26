import { expect, test, type Page } from "@playwright/test";
import { freezeClockAt, openCameraDetail, shownDay } from "../support/camera-timeline-fixtures";
import {
  allocateTestDay,
  fetchRecordedSegments,
  leaveCameraPage,
  loadRealE2eRuntime,
  resetRealCameraTables,
  seedApprovedDay,
  seedDailyNarrative,
  seedNarrativeEvents,
  SHANGHAI_TIMEZONE,
  visitStartsOn,
  type RealE2eRuntime,
} from "../support/real-e2e-env";

// F5: the admin-facing raw event log (PLAN_GO2RTC.md §7.3's F5 row) -- one row
// per real Agent DVR segment with its real alert tags, behind a collapsed-by-
// default section in the badge's panel, never on the family timeline.
//
// Against the real stack: the segments are real Agent DVR events (configured
// through its control API, read by the server's real recordings index), the
// narrative rows go through the real ingest route, and the page reads both
// back through the real routes. Each test owns one past day (allocateTestDay)
// with the browser's clock pinned on it, so no other test's recordings land
// in its log.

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

/** The raw tags live in the badge's panel, after 媒体全链路. */
async function openObservabilityPanel(page: Page) {
  await page.getByTestId("camera-observability-badge").click();
  await expect(page.getByTestId("camera-observability-panel")).toBeVisible();
}

test("each real Agent DVR segment's real tags render inside a collapsed-by-default section, never on the family timeline", async ({ page }) => {
  const day = await allocateTestDay(runtime);
  await freezeClockAt(page, day, 10, 0);
  const visits = await seedApprovedDay(runtime, page.context(), day, visitStartsOn(day, { count: 2, spacingMinutes: 10, firstOffsetMinutes: 9 * 60 + 40 }));
  await seedDailyNarrative(runtime, { date: day.dateKey, status: "reported", summary: "今天检测到活动。" });
  // What Agent DVR really says about each segment, as the server lists it.
  const segments = await fetchRecordedSegments(runtime, day.midnightMs, day.midnightMs + 24 * 3_600_000);
  expect(segments.map((segment) => segment.start)).toEqual(visits.map((visit) => visit.start));

  await openCameraDetail(page);
  await expect(page.getByTestId("camera-timeline")).toBeVisible();
  // Not on the detail view: it sits in the badge's panel (user, 2026-09-27).
  await expect(page.getByTestId("camera-event-log")).toHaveCount(0);
  await openObservabilityPanel(page);

  const rows = page.getByTestId("camera-event-log-row");
  const toggle = page.getByTestId("camera-event-log").getByRole("button", { name: "查看原始录像标记（管理用）" });
  await expect(toggle).toBeVisible();

  // Collapsed by default: an admin surface appearing unprompted next to the
  // family timeline would blur the split timeline-coverage.ts draws.
  await expect(rows.first()).not.toBeVisible();

  await toggle.click();
  await expect(rows).toHaveCount(segments.length);

  // Newest first; every row carries Agent DVR's own answer for that segment --
  // a real 是/否 for both tags, never "—" (that is reserved for no segment).
  const newestFirst = [...segments].sort((a, b) => b.start - a.start);
  for (const [index, segment] of newestFirst.entries()) {
    const row = rows.nth(index);
    await expect(row).toHaveAttribute("data-contains-alert", String(segment.containsAlert));
    await expect(row).toHaveAttribute("data-contains-ai-alert", String(segment.containsAiAlert));
    await expect(row).toContainText(`警报=${segment.containsAlert ? "是" : "否"}`);
    await expect(row).toContainText(`AI警报=${segment.containsAiAlert ? "是" : "否"}`);
    await expect(row).not.toContainText("警报=—");
  }

  // The under-reporting caveat must be visible to whoever opens this section.
  await expect(page.getByText(/60 秒冷却/)).toBeVisible();

  // The family-facing day section never gains this same affordance.
  await expect(shownDay(page)).toBeVisible();
  await expect(page.locator('[data-testid^="camera-day-"]').getByText(/警报=/)).toHaveCount(0);
});

test("an orphaned narrative event with no surviving segment shows — for both tags, never a guessed false", async ({ page }) => {
  const day = await allocateTestDay(runtime);
  const nowMs = await freezeClockAt(page, day, 10, 0);
  // No recording on this day at all (Agent DVR's storage GC already deleted
  // the segment this narrative was generated from, PLAN_CAMERA.md §2.9) --
  // only the narrative row, really ingested.
  await seedApprovedDay(runtime, page.context(), day, []);
  await seedDailyNarrative(runtime, { date: day.dateKey, status: "reported", summary: "今天检测到活动。" });
  const orphanStart = nowMs - 3 * 60_000;
  await seedNarrativeEvents(runtime, [{ start: orphanStart, end: orphanStart + 15_000, summary: "有人经过。" }]);
  expect(await fetchRecordedSegments(runtime, day.midnightMs, nowMs)).toEqual([]);

  await openCameraDetail(page);
  await expect(page.getByTestId("camera-timeline")).toBeVisible();
  await openObservabilityPanel(page);

  await page.getByTestId("camera-event-log").getByRole("button", { name: "查看原始录像标记（管理用）" }).click();
  const row = page.getByTestId("camera-event-log-row");
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute("data-contains-alert", "unknown");
  await expect(row).toHaveAttribute("data-contains-ai-alert", "unknown");
  await expect(row).toContainText("警报=—");
  await expect(row).toContainText("AI警报=—");
  await expect(row).not.toContainText("警报=否");
});
