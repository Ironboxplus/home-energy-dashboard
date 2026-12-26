import { expect, test } from "@playwright/test";

// F5: the admin-facing raw event log (PLAN_GO2RTC.md §7.3's F5 row), a
// second, honestly-labelled view distinct from the family-facing narrative
// timeline (camera-timeline.tsx's day sections). domain/camera/
// camera-event-log.ts and its unit tests prove the join logic in isolation;
// this file is the only place that proves the real browser actually renders
// it, behind the real Collapsible affordance, collapsed by default.
//
// Every test here stubs /api/ routes, so the PWA service worker must be
// disabled at file scope -- see camera-live-preview.spec.ts's own extensive
// comment on why sw.js:24-26 otherwise silently swallows these stubs.
test.use({ serviceWorkers: "block" });

/** The raw tags live in the badge's panel, after 媒体全链路. */
async function openObservabilityPanel(page: import("@playwright/test").Page) {
  await page.getByTestId("camera-observability-badge").click();
  await expect(page.getByTestId("camera-observability-panel")).toBeVisible();
}

async function stubAllowedAccess(page: import("@playwright/test").Page) {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/access",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
  );
}

async function stubEmptyDailyNarrative(page: import("@playwright/test").Page) {
  // One handler answers every /api/v1/camera/narrative/daily?date=... request
  // (three of them: today + the two INITIAL_DAY_COUNT days before it) --
  // the exact date does not matter to this spec, only that the timeline
  // itself renders far enough to reach the event log section below it.
  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/daily",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ narrative: { status: "reported", summary: "今天检测到活动。" } }) }),
  );
}

test("a recorded segment's real Agent DVR tags render inside a collapsed-by-default section, never on the family timeline", async ({ page }) => {
  await stubAllowedAccess(page);
  await stubEmptyDailyNarrative(page);

  // Offsets kept small (minutes, not hours) so both segments fall inside
  // "today"'s window (local midnight .. now) regardless of what real
  // wall-clock time this test happens to run at.
  const now = Date.now();
  const alertSegment = { start: now - 5 * 60_000, end: now - 5 * 60_000 + 20_000 };
  const aiAlertSegment = { start: now - 2 * 60_000, end: now - 2 * 60_000 + 15_000 };

  await page.route(
    (url) => url.pathname === "/api/v1/camera/recordings",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          object_id: 2,
          range: { start: new Date(now - 60 * 60_000).toISOString(), end: new Date(now).toISOString() },
          segments: [
            { start: new Date(alertSegment.start).toISOString(), end: new Date(alertSegment.end).toISOString(), contains_alert: true, contains_ai_alert: false },
            { start: new Date(aiAlertSegment.start).toISOString(), end: new Date(aiAlertSegment.end).toISOString(), contains_alert: false, contains_ai_alert: true },
          ],
          gaps: [],
          indexed_from: new Date(now - 24 * 60 * 60_000).toISOString(),
        }),
      }),
  );
  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/events",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ events: [] }) }),
  );

  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
  await expect(page.getByTestId("camera-timeline")).toBeVisible();
  // Not on the detail view: it sits in the badge's panel (user, 2026-09-27).
  await expect(page.getByTestId("camera-event-log")).toHaveCount(0);
  await openObservabilityPanel(page);

  const rows = page.getByTestId("camera-event-log-row");
  const toggle = page.getByTestId("camera-event-log").getByRole("button", { name: "查看原始录像标记（管理用）" });
  await expect(toggle).toBeVisible();

  // Collapsed by default: the raw tags are not what a viewer sees on first
  // opening the dialog, on the same "everything is real, nothing invented"
  // rule -- an admin surface that appeared unprompted next to the family
  // timeline would blur the exact split domain/camera/timeline-coverage.ts
  // draws between the two readers.
  await expect(rows.first()).not.toBeVisible();

  await toggle.click();
  await expect(rows).toHaveCount(2);

  // data-contains-alert/data-contains-ai-alert are attributes on the row
  // element itself, not on a descendant -- a combined attribute selector on
  // the same testid, not .filter({has}) (which only matches descendants).
  const alertRow = page.locator('[data-testid="camera-event-log-row"][data-contains-alert="true"]');
  await expect(alertRow).toHaveCount(1);
  await expect(alertRow).toContainText("警报=是");
  await expect(alertRow).toContainText("AI警报=否");

  const aiAlertRow = page.locator('[data-testid="camera-event-log-row"][data-contains-ai-alert="true"]');
  await expect(aiAlertRow).toHaveCount(1);
  await expect(aiAlertRow).toContainText("AI警报=是");
  await expect(aiAlertRow).toContainText("警报=否");

  // The under-reporting caveat must be visible to whoever opens this section
  // -- a raw view that silently looks authoritative repeats, one layer over,
  // the exact mistake correction #2 (daily-narrative-status.ts) already fixed
  // for the day-level decision.
  await expect(page.getByText(/60 秒冷却/)).toBeVisible();

  // The family-facing day sections above must never gain this same
  // affordance -- asserting its absence there, not just presence in the
  // collapsible, is what actually protects domain/camera/
  // timeline-coverage.ts's own "gets no second [job] here" decision from
  // being quietly re-added beside it.
  const daySections = page.locator('[data-testid^="camera-day-"]');
  await expect(daySections.first()).toBeVisible();
  await expect(daySections.getByText(/警报=/)).toHaveCount(0);
});

test("an orphaned narrative event with no surviving segment shows — for both tags, never a guessed false", async ({ page }) => {
  await stubAllowedAccess(page);
  await stubEmptyDailyNarrative(page);

  const now = Date.now();
  const orphanStart = now - 3 * 60_000;
  const orphanEnd = orphanStart + 15_000;

  await page.route(
    (url) => url.pathname === "/api/v1/camera/recordings",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          object_id: 2,
          range: { start: new Date(now - 60 * 60_000).toISOString(), end: new Date(now).toISOString() },
          // No surviving segment at all -- Agent DVR's storage GC already
          // deleted the row this narrative was generated from
          // (PLAN_CAMERA.md §2.9), which is exactly the case
          // buildCameraEventLog's null branch exists for.
          segments: [],
          gaps: [],
          indexed_from: new Date(now - 24 * 60 * 60_000).toISOString(),
        }),
      }),
  );
  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/events",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          events: [
            {
              object_id: 2,
              event_start: new Date(orphanStart).toISOString(),
              event_end: new Date(orphanEnd).toISOString(),
              summary: "有人经过。",
              confidence: 0.8,
              thumbnail_filename: null,
              model_version: "test-v1",
              generated_at: new Date(now).toISOString(),
            },
          ],
        }),
      }),
  );

  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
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
