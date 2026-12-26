import { expect, test } from "@playwright/test";

// Black-box coverage for the continuous scrolling multi-month calendar, the
// home-screen balance line, and 未接入 vs 发电0度 — the things the
// pre-existing dashboard.spec.ts / ui-production.spec.ts baseline does not
// exercise. Runs against a real production build with the local seeded
// SQLite (pnpm db:seed-capture), not live HA.
//
// PLAN_UI_FIX_2.MD rewrote this calendar into one continuous CSS grid (one
// react-day-picker instance, not one per month) with a shared sticky weekday
// header, a monthly bar chart replacing the deleted per-month "本月用电统计"
// block, and a fix for two real bugs (an SSE-triggered full remount, and the
// inverter calendar silently dropping months it has zero rows for). This
// file's assertions were rewritten alongside that change; see §8's
// acceptance criteria for what each new test below measures.

test("home screen shows the restrained balance line without opening the detail view", async ({ page }) => {
  const response = await page.goto("/");
  expect(response?.status()).toBe(200);
  // OVERVIEW.md core scenario #3: 当前余额或应交金额 must be visible on the
  // home screen itself (normal "余额" or, if severity escalated, 欠费/滞纳金).
  await expect(page.getByText(/余额|欠费|滞纳金/).first()).toBeVisible();
});

test("grid detail is a continuous scroll with visible, non-hairline month dividers and no pagination control", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  await expect(gridDialog).toBeVisible();
  // The detail body mounts behind a short morph-completion delay
  // (contentReady in dashboard-overview.tsx); wait for real content before
  // counting anything, rather than racing a one-shot .count() against it.
  // The monthly bar chart (PLAN §2) is the first real content this view
  // mounts, replacing the old per-month "本月用电统计" block this wait used
  // to target.
  await expect(gridDialog.getByRole("region", { name: "月度用电" })).toBeVisible();

  // Explicitly NOT pagination: no month-flipping prev/next control anywhere
  // in the calendar (hideNavigation is passed to the single <DayPicker/>).
  await expect(gridDialog.getByRole("button", { name: /上一月|下一月|上个月|下个月|previous month|next month/i })).toHaveCount(0);

  // Visible month-divider labels, in the "YYYY年M月" form, with a real
  // rendered height well beyond a 1-2px hairline.
  const dividers = gridDialog.getByText(/\d{4}年\d{1,2}月/);
  const dividerCount = await dividers.count();
  expect(dividerCount).toBeGreaterThanOrEqual(2);
  const dividerBox = await dividers.first().boundingBox();
  expect(dividerBox?.height ?? 0).toBeGreaterThan(16);

  // The most recent month (a real daily block, September in the seeded
  // fixture) already renders its full day grid in this same continuous DOM
  // tree — not swapped in behind a click — alongside the earlier settled
  // months (monthly-totals-only blocks), proving the "layer by data
  // density" design is one scroll, not pagination between views.
  const dayButtons = gridDialog.getByRole("button", { name: /月\d+日/ });
  expect(await dayButtons.count()).toBeGreaterThanOrEqual(28);

  // PLAN_UI_FIX_2.MD §1.4: the weekday row is now the literal first 7 cells
  // of the SAME grid as the date cells — seven individual sticky spans, not
  // one wrapping header element (and not one row per month, the original
  // PLAN_UI_FIX.MD §1.2 regression this replaces coverage for).
  expect(await gridDialog.locator('[data-testid="calendar-weekday-header-cell"]').count()).toBe(7);
});

// PLAN_UI_FIX_3.MD §6 opened the calendar's own scrollport on its oldest
// month at the top, scrolling down toward the present, with a one-time
// initial scroll landing the reader on the newest month within that bounded
// box. §13.x ("expand the calendar, drop its own scrollport" — a follow-up
// household decision, not in PLAN_UI_FIX_3's original twelve sections)
// supersedes this: the household reported the calendar's own nested scroll
// region as too hard to operate, so the calendar now renders inside the
// dialog's own single continuous scroll instead, and reverseMonths goes
// back to rendering newest-first — the pre-§6 layout. See the "no nested
// scrollport" test further down for the other half of this reversal.
test("calendar dividers run newest-to-oldest top-to-bottom (PLAN §13.x reverts §6)", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  await expect(gridDialog).toBeVisible();

  const julyDivider = gridDialog.getByTestId("calendar-month-divider").filter({ hasText: "2026年7月" });
  const augustDivider = gridDialog.getByTestId("calendar-month-divider").filter({ hasText: "2026年8月" });
  const julyBox = await julyDivider.boundingBox();
  const augustBox = await augustDivider.boundingBox();
  expect(julyBox).not.toBeNull();
  expect(augustBox).not.toBeNull();
  // The newer month (August) sits above the older one (July) — restoring
  // the pre-§6 order: scrolling down moves further into the past again.
  expect(augustBox!.y).toBeLessThan(julyBox!.y);
});

// PLAN_UI_FIX_3 §13.x: the calendar's own bounded max-h/overflow-y-auto
// scrollport is gone outright, not merely relabelled — this is the
// regression test for the actual household complaint ("嵌套滚动对老人太难
// 操作了"). The calendar now renders inside the dialog's own single
// continuous scroll instead.
//
// PLAN_UI_FIX_4.MD §1 supersedes the auto-scroll half of what this test used
// to assert. The "自动滚动肯定要啊，就是变成滚动详情页了呗" follow-up gave
// the calendar a one-time initial `scrollIntoView` on mount, written back
// when §6's oldest-first order meant "now" sat at the very bottom of the
// whole timeline. Once §13.x above reversed that order to newest-first, the
// newest month became the calendar's own first rendered block for free — the
// scroll effect's job was already satisfied by DOM order alone, and the
// effect itself had quietly turned into "scroll Dialog.Viewport past the
// headline number and balance card, into the calendar" instead: the actual
// "详情页打开时不在顶端" bug PLAN_UI_FIX_4 §1 reports. The effect is deleted
// outright (energy-calendar.tsx), not conditioned, so this now asserts the
// opposite of what it once did: the dialog opens with no scroll performed at
// all (`Dialog.Viewport.scrollTop === 0`), and the newest month is proven to
// be "first" by its position in the rendered DOM order — not by which one
// happens to sit inside the viewport, which PLAN §1 explicitly calls out as
// the wrong kind of assertion for this.
async function assertDetailOpensAtTopWithNewestMonthFirst(
  page: import("@playwright/test").Page,
  openButtonName: string,
  dialogName: string,
) {
  await page.goto("/");
  await page.getByRole("button", { name: openButtonName }).click();
  const dialog = page.getByRole("dialog", { name: dialogName });
  await expect(dialog).toBeVisible();

  // The scrollport this test used to assert against is gone, not just
  // renamed — kept here as it is still real coverage for §13.x's own "no
  // nested scroll region" requirement, independent of the §1 concern below.
  await expect(dialog.getByTestId("calendar-scrollport")).toHaveCount(0);

  // Wait for the calendar itself to actually mount (it is gated behind the
  // morph-completion `contentReady` delay in dashboard-overview.tsx) before
  // reading scrollTop — otherwise this would trivially read 0 because
  // nothing scrollable has rendered yet, proving nothing about the deleted
  // effect.
  const dividers = dialog.getByTestId("calendar-month-divider");
  await expect(dividers.first()).toBeVisible();

  const dialogViewportScrollTop = await dialog.evaluate((node) => (node.parentElement as HTMLElement).scrollTop);
  expect(dialogViewportScrollTop).toBe(0);

  // DOM order, not viewport position: the first month-divider actually
  // rendered must be the newest month among every divider in this dialog.
  const labels = await dividers.allTextContents();
  const monthKeys = labels.map((label) => {
    const match = label.match(/(\d{4})年(\d{1,2})月/);
    if (!match) throw new Error(`calendar-month-divider text did not carry a YYYY年M月 label: ${label}`);
    return `${match[1]}-${match[2]!.padStart(2, "0")}`;
  });
  const newestMonthKey = [...monthKeys].sort().at(-1);
  expect(monthKeys[0]).toBe(newestMonthKey);
}

test("opening the grid detail dialog lands at the very top (scrollTop 0), with the newest month already first in DOM order (PLAN_UI_FIX_4 §1)", async ({ page }) => {
  await assertDetailOpensAtTopWithNewestMonthFirst(page, "打开国家用电详情", "国家用电详情");
});

test("opening the inverter detail dialog lands at the very top (scrollTop 0), with the newest month already first in DOM order (PLAN_UI_FIX_4 §1)", async ({ page }) => {
  await assertDetailOpensAtTopWithNewestMonthFirst(page, "打开逆变器详情", "逆变器详情");
});

// PLAN_UI_FIX_2.MD §1.4 / §8.1: the weekday header must be proven — not just
// asserted to exist — to sit in the exact same grid columns as the date
// cells beneath it. Both directions are checked: every date cell (across
// every rendered month, not just one sampled week) lands within 2px of its
// nearest weekday header cell, and every weekday header cell has some date
// cell within 2px of it too, so neither a stray misaligned column nor an
// unmatched header cell could slip through.
test("every weekday header cell's x-center sits within 2px of its date-cell column, across every rendered month (PLAN §1.4/§8.1)", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  await expect(gridDialog).toBeVisible();
  // PLAN_UI_FIX_4 §2: detail content (including this calendar) now mounts
  // immediately when the dialog opens, instead of waiting for the
  // card->dialog morph to settle first (see dashboard-overview.tsx's
  // contentReady). That closed a real visual jump, but it also means this
  // test's own getBoundingClientRect() calls can land inside the one- or
  // two-frame window right after a large subtree (7 header cells plus every
  // day cell across every rendered month) is first inserted, before the
  // browser has settled every grid's column widths — a race that used to be
  // masked entirely, because this content never existed at all until long
  // after that window had passed. Measured directly: under worker
  // contention, a run with an unusually fast round trip (~36ms) captured the
  // header row compressed toward its own center (e.g. 326.6px where every
  // other run reads 334px) while the day cells were already close to their
  // settled positions — a real insertion-timing race, not a genuine
  // column-alignment bug. Waiting for the monthly bar chart (mounted in the
  // same content block) plus two real animation frames gives the layout
  // engine the same wall-clock settling time the old contentReady-gated
  // mount used to provide for free.
  await expect(gridDialog.getByRole("region", { name: "月度用电" })).toBeVisible();
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );

  const headerCells = gridDialog.locator('[data-testid="calendar-weekday-header-cell"]');
  await expect(headerCells).toHaveCount(7);
  const headerCenters = await headerCells.evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return box.x + box.width / 2;
    }),
  );

  const dayButtons = gridDialog.getByRole("button", { name: /月\d+日/ });
  expect(await dayButtons.count()).toBeGreaterThanOrEqual(28);
  const dayCenters = await dayButtons.evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return box.x + box.width / 2;
    }),
  );

  for (const x of dayCenters) {
    const nearestHeader = headerCenters.reduce((best, center) => (Math.abs(center - x) < Math.abs(best - x) ? center : best));
    expect(Math.abs(nearestHeader - x)).toBeLessThanOrEqual(2);
  }
  for (const center of headerCenters) {
    const nearestDay = dayCenters.reduce((best, x) => (Math.abs(x - center) < Math.abs(best - center) ? x : best));
    expect(Math.abs(nearestDay - center)).toBeLessThanOrEqual(2);
  }
});

// PLAN_UI_FIX_2.MD §2 / §8.3: the monthly bar chart replaces the deleted
// per-month "本月用电统计" block. Its two obligations: a bar click actually
// scrolls the continuous calendar to that month, and the current month gets
// its own bar as soon as it has one real row (not a fixed trailing window —
// see multi-month-calendar.test.ts for the exact numeric mid-month proof;
// this is the same guarantee observed against real seeded data end-to-end).
test("clicking a monthly bar scrolls the calendar to that month's divider (PLAN §2)", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  await expect(gridDialog).toBeVisible();

  // January is a monthly-summary-only block in the seeded fixture (settled
  // before daily collection started) — its divider sits far below the
  // September/August/July daily blocks the dialog opens scrolled to.
  const januaryBar = gridDialog.getByRole("button", { name: /跳转到1月/ });
  await expect(januaryBar).toBeVisible();
  const januaryDivider = gridDialog.getByText("2026年1月", { exact: true });
  await expect(januaryDivider).not.toBeInViewport();

  await januaryBar.click();
  await expect(januaryDivider).toBeInViewport({ timeout: 2000 });
});

// A settled month that predates daily collection has a real monthly total and
// no daily rows at all, so every day slot under its divider collapses to zero
// height. If the divider then renders only "2026年1月", the reader is shown a
// run of bare month headings with nothing beneath them -- which reads as "my
// data is gone" even though the total is known and is already drawn as a bar
// in the chart directly above. Reported from production, where the grid meter
// exposes seven settled monthly totals but only ~62 days of daily history.
test("a monthly-summary month shows its own total in the divider, not a bare month heading", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  await expect(gridDialog).toBeVisible();

  await gridDialog.getByRole("button", { name: /跳转到1月/ }).click();
  const januaryDivider = gridDialog.getByTestId("calendar-month-divider").filter({ hasText: "2026年1月" });
  await expect(januaryDivider).toBeInViewport({ timeout: 2000 });

  // Asserted as "carries a number and its unit", never as a literal figure:
  // the seeded totals come from real household readings and must not be
  // written into a tracked test file.
  await expect(januaryDivider).toContainText("度");
  await expect(januaryDivider).toContainText(/\d/);
  // And it must say why there are no day cells, rather than leaving the
  // emptiness to be read as loss. Stated as what is missing ("无日明细"), not
  // as what we have: a reader shown "仅月度总计" still asked whether the month
  // could be opened.
  await expect(januaryDivider).toContainText("无日明细");
  // A settled month is not a control — there is nothing behind the total.
  await expect(januaryDivider).not.toHaveAttribute("aria-expanded", /.*/);
});

// The two newest months with real readings open expanded; everything older
// collapses to its own totals row. Before this the dialog opened onto eight
// stacked month grids, five of which had no day cells at all.
//
// PLAN_UI_FIX_3 §8 made this test's original form ("collapse the newest
// month, August, and see it collapse") impossible to perform: August is now
// the pinned month and can never be collapsed. Updated rather than deleted,
// per the plan's own instruction — the two-newest-months-open guarantee is
// still real and still worth covering, plus the new pinned-vs-collapsible
// distinction between the two of them.
test("the newest two months with readings open expanded; the newest is pinned open, the next-newest can still collapse", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  await expect(gridDialog).toBeVisible();

  const expandedMonths = gridDialog.locator('[data-month][data-expanded="true"]');
  await expect(expandedMonths).toHaveCount(2);
  await expect(gridDialog.locator('[data-month][data-expanded="true"][data-month="2026-08"]')).toHaveCount(1);
  await expect(gridDialog.locator('[data-month][data-expanded="true"][data-month="2026-07"]')).toHaveCount(1);

  // August (the newest month with observed days) is pinned: its divider
  // carries no toggle control at all — no aria-expanded, no
  // 展开/收起每日明细 button — and its day grid is already visible.
  const augustDivider = gridDialog.getByTestId("calendar-month-divider").filter({ hasText: "2026年8月" });
  await expect(augustDivider).not.toHaveAttribute("aria-expanded", /.*/);
  await expect(gridDialog.getByRole("button", { name: /2026年8月.*(展开|收起)每日明细/ })).toHaveCount(0);
  const augustDayButtons = gridDialog.locator('[data-month="2026-08"]').getByRole("button", { name: /月\d+日/ });
  expect(await augustDayButtons.count()).toBeGreaterThanOrEqual(28);

  // July (the next-newest) is an ordinary collapsible month: collapsing it
  // removes its day cells and leaves its totals row, while August stays
  // expanded throughout.
  const julyToggle = gridDialog.getByRole("button", { name: /2026年7月.*收起每日明细/ });
  await julyToggle.click();
  await expect(gridDialog.locator('[data-month][data-expanded="true"]')).toHaveCount(1);
  await expect(gridDialog.locator('[data-month][data-expanded="true"][data-month="2026-08"]')).toHaveCount(1);
  await expect(gridDialog.getByTestId("calendar-month-divider").filter({ hasText: "2026年7月" })).toBeVisible();
});

test("the monthly bar chart includes the current month as soon as it has real data, not a fixed trailing window (PLAN §2)", async ({ page }) => {
  await page.goto("/");
  // The grid meter's own real reading lags (the seeded fixture's most recent
  // grid_daily row is still 8月31日 — "9月数据待出" on the home card — so
  // grid legitimately has no September bar yet today). The inverter's own
  // daily rows already include 9月1日, so it is the domain that currently
  // demonstrates the "current month gets a bar the moment it has one real
  // row" guarantee against real data; multi-month-calendar.test.ts's
  // identical mid-month scenario (a lone 9月15日 row) is the exact numeric
  // proof of the same underlying rule.
  await page.getByRole("button", { name: "打开逆变器详情" }).click();
  const inverterDialog = page.getByRole("dialog", { name: "逆变器详情" });
  await expect(inverterDialog).toBeVisible();
  await expect(inverterDialog.getByRole("button", { name: /跳转到9月/ })).toBeVisible();
});

// Regression for PLAN_UI_FIX.MD §1.1 (item 3) / PLAN_UI_FIX_2.MD §7, shared
// by three call sites below (both dialogs' day-detail toggle, plus the real
// SSE update test further down).
//
// Two distinct bugs originally fed the same symptom (the day grid replaying
// its tokens.css `[data-reveal]` cell-reveal animation on every dialog
// open/close), and this one assertion function catches both:
//
// 1. EnergyCalendar's `monthlySummaries`/`monthRange` default parameters
//    were re-evaluated fresh on every render of EnergyCalendar itself,
//    including a render triggered purely by its own `selectedDate` state
//    when the day-detail dialog opened or closed — no caller prop actually
//    changed. That fresh array broke the `timeline` useMemo's referential
//    equality, cascading into a new `block` per month and a new day button
//    identity for react-day-picker to remount.
// 2. Independently (PLAN_UI_FIX_2.MD §3), dashboard-overview.tsx's
//    `gridRows`/`solarRows` were plain unmemoized `.map()` calls, producing
//    a fresh array on every render of the whole detail dialog — including a
//    render triggered by an SSE update to a field the calendar never reads.
//
// A render-count assertion would miss both: remounts happen without extra
// renders of the parent. This instead watches for a real re-triggered CSS
// animation, which only a genuine DOM remount can produce.
async function revealCalendarCells(dialog: import("@playwright/test").Locator) {
  // useRevealed() in energy-calendar.tsx only starts a month's cell-reveal
  // animation once an IntersectionObserver has actually seen it enter the
  // viewport — scroll to the day grid the same way a real user would before
  // tapping a cell, rather than asserting against a month nobody has looked
  // at yet.
  const observedDay = dialog.getByRole("button", { name: /月\d+日/ }).first();
  await observedDay.scrollIntoViewIfNeeded();

  // Self-attribute selector: the [data-reveal] gate now lives on the day
  // button itself (button.cell-reveal[data-reveal="true"]), not on a
  // per-month wrapping ancestor — Month/Week are display:contents now, so
  // there is no ancestor left to carry it (see energy-calendar.tsx's
  // GridDayButton and tokens.css's matching selector change).
  // Polled, not a one-shot count: the IntersectionObserver callback that
  // flips data-reveal to "true" runs asynchronously after scrollIntoView
  // resolves (sooner if the day button needed no real scroll at all,
  // e.g. it was already the very first thing rendered), so a synchronous
  // count() right here can race the observer's own callback.
  const cells = dialog.locator('button.cell-reveal[data-reveal="true"]');
  await expect.poll(async () => cells.count(), { timeout: 3000 }).toBeGreaterThanOrEqual(28);

  // Let the initial scroll-into-view reveal actually finish (260ms animation
  // plus up to ~500ms of per-cell stagger, see tokens.css / transitions.ts)
  // before establishing the baseline, so this isn't racing the very
  // animation it means to catch a second run of.
  await expect.poll(async () => {
    const opacities = await cells.evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).opacity));
    return opacities.every((opacity) => Number(opacity) === 1);
  }, { timeout: 3000 }).toBe(true);

  return { observedDay, cells };
}

async function armAnimationRestartCounter(page: import("@playwright/test").Page) {
  // From here on, count every `animationstart` that fires on a .cell-reveal
  // element. A remount re-triggers the CSS animation on the fresh DOM node
  // — a direct signal of "the grid was recreated", not a proxy for it.
  await page.evaluate(() => {
    (window as unknown as { __cellRevealStarts: number }).__cellRevealStarts = 0;
    document.addEventListener(
      "animationstart",
      (event) => {
        const target = event.target as HTMLElement;
        if (target.classList?.contains("cell-reveal")) {
          (window as unknown as { __cellRevealStarts: number }).__cellRevealStarts += 1;
        }
      },
      true,
    );
  });
}

async function assertNoAnimationRestarts(page: import("@playwright/test").Page, cells: import("@playwright/test").Locator) {
  const restarts = await page.evaluate(() => (window as unknown as { __cellRevealStarts: number }).__cellRevealStarts ?? 0);
  expect(restarts).toBe(0);
  // The day cells must still be the same, already-revealed DOM nodes: no
  // remount, so no cell left at opacity 0 by a fresh `animation-fill-mode:
  // both` run either.
  const opacitiesAfter = await cells.evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).opacity));
  expect(opacitiesAfter.every((opacity) => Number(opacity) === 1)).toBe(true);
}

async function assertNoCellRevealReplayOnDialogToggle(page: import("@playwright/test").Page, dialog: import("@playwright/test").Locator) {
  const { observedDay, cells } = await revealCalendarCells(dialog);
  await armAnimationRestartCounter(page);

  await observedDay.click();
  const dayDialog = page.getByRole("dialog", { name: /\d+月\d+日用电详情/ });
  await expect(dayDialog).toBeVisible();
  await dayDialog.getByRole("button", { name: "关闭日期详情" }).click();
  await expect(dayDialog).toBeHidden();

  await assertNoAnimationRestarts(page, cells);
}

test("opening and closing the day-detail dialog does not replay the grid calendar's cell reveal animation", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  await assertNoCellRevealReplayOnDialogToggle(page, page.getByRole("dialog", { name: "国家用电详情" }));
});

test("opening and closing the day-detail dialog does not replay the inverter calendar's cell reveal animation", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "打开逆变器详情" }).click();
  await assertNoCellRevealReplayOnDialogToggle(page, page.getByRole("dialog", { name: "逆变器详情" }));
});

// PLAN_UI_FIX_2.MD §3 / §8.2: root cause was dashboard-overview.tsx's
// gridRows/solarRows being unmemoized `.map()` calls, so ANY SSE event at
// all — even one that never touches snapshot.series.grid_daily/solar_daily —
// produced a fresh array on every render and remounted the whole calendar.
// This dispatches a real MessageEvent through the app's actual EventSource
// connection and actual use-live-dashboard.ts listener wiring (not a mocked
// hook), per the plan's explicit requirement that this be a real SSE update.
test("a real SSE measurement.updated event does not remount the grid calendar or replay its cell-reveal animation (PLAN_UI_FIX_2 §3)", async ({ page }) => {
  await page.addInitScript(() => {
    const OriginalEventSource = window.EventSource;
    class PatchedEventSource extends OriginalEventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        (window as unknown as { __lastEventSource?: EventSource }).__lastEventSource = this;
      }
    }
    window.EventSource = PatchedEventSource as unknown as typeof EventSource;
  });

  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  await expect(gridDialog).toBeVisible();

  const { cells } = await revealCalendarCells(gridDialog);
  await armAnimationRestartCounter(page);
  await page.waitForFunction(() => (window as unknown as { __lastEventSource?: EventSource }).__lastEventSource !== undefined);

  // A schema-valid measurement.updated envelope (see contracts/events.ts)
  // for solar_power_now — reduceLiveEvent's handler for it only ever touches
  // snapshot.summary/domains/freshness/realtime.solar_power_samples, never
  // snapshot.series.grid_daily/solar_daily (see live-reducer.ts). It is
  // deliberately unrelated to the calendar's own data.
  const now = new Date().toISOString();
  const envelope = {
    stream_protocol: "1.0",
    stream_epoch: "e2e-probe-epoch",
    seq: 999999,
    event_id: "e2e-probe-measurement-updated-1",
    emitted_at: now,
    release_id: "e2e-probe-release",
    type: "measurement.updated",
    data: { source: "xiaomi_home", metric: "solar_power_now", value_integer: 777, unit: "w", source_updated_at: now, observed_at: now },
  };
  await page.evaluate((payload) => {
    const source = (window as unknown as { __lastEventSource?: EventSource }).__lastEventSource;
    if (!source) throw new Error("EventSource was never constructed");
    source.dispatchEvent(new MessageEvent("measurement.updated", { data: JSON.stringify(payload) }));
  }, envelope);

  // Prove the event was actually consumed (not dispatched into a void)
  // before trusting "nothing happened to the calendar" below: the
  // home-screen inverter card's current-power reading is fed straight from
  // this same metric and must reflect the synthetic value.
  await expect(page.getByText("777W")).toBeVisible();

  await assertNoAnimationRestarts(page, cells);
});

// The 分时电量 (time-of-use) breakdown block was removed from the grid detail
// view: the household never used it to decide anything, so it was density
// without information. Its e2e coverage goes with it — but only the *display*
// coverage. TOU collection, the usage-vs-split consistency check and its
// persistence are deliberately still live and still tested, in
// tests/domain/grid-tou.test.ts and tests/integration/*, because those guard
// data quality on write rather than a panel on screen. This test's removal
// must not be read as "TOU is gone".
test("the removed TOU breakdown does not reappear in the grid detail view", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  await expect(gridDialog).toBeVisible();
  await expect(gridDialog.getByRole("region", { name: "月度用电" })).toBeVisible();

  await expect(gridDialog.getByText("分时电量", { exact: false })).toHaveCount(0);
  await expect(gridDialog.getByText(/多数用电在(谷段|平段|峰段|尖段)/)).toHaveCount(0);
});

test("yearly cumulative totals render at the bottom of the grid detail view", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  await expect(gridDialog).toBeVisible();
  await expect(gridDialog.getByText(/\d{4}年累计/)).toBeVisible();
});

test("inverter detail distinguishes 未接入 (before the entity existed) from a real measured 0-generation day", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "打开逆变器详情" }).click();
  const inverterDialog = page.getByRole("dialog", { name: "逆变器详情" });
  await expect(inverterDialog).toBeVisible();

  // Plug temperature: PLAN_UI_FIX_3 §4 moved this from a full detail card
  // into a top-right status badge in the dialog header (data-testid agreed
  // with the teammate who owns dashboard-overview.tsx/§4's implementation).
  await expect(inverterDialog.getByTestId("inverter-status-badge")).toBeVisible();

  // The seeded solar history starts partway through August, so the earliest
  // (August) month legitimately has real pre-existence days before that —
  // these must read as 未接入, not as a fabricated "0 度" reading. Whether
  // August needs an explicit expand click depends on how many of the newest
  // real-data months PLAN §8's defaultExpandedMonths already opens (it grew
  // to cover August once August itself gained real seeded days), so this
  // clicks the toggle only if the month is not already open, rather than
  // assuming a fixed collapsed-by-default state.
  const augustToggle = inverterDialog.getByRole("button", { name: /2026年8月.*展开每日明细/ });
  if (await augustToggle.count() > 0) await augustToggle.click();
  const notConnectedCell = inverterDialog.getByRole("button", { name: /未接入/ }).first();
  await expect(notConnectedCell).toBeVisible();
  const notConnectedText = await notConnectedCell.textContent();
  expect(notConnectedText).not.toContain("0度");
});

// PLAN_UI_FIX_2.MD §4 / §8.4: the inverter calendar used to lose whole
// months (July, August) simply because it had zero rows for them — before
// this fix they never entered the rendered timeline at all. dashboard-
// overview.tsx now passes the grid calendar's own daily-detail months as
// `monthRange`, so those two genuinely-data-free months still render, every
// one of their real calendar days honestly labelled 未接入 rather than
// vanishing or being fabricated as a 0度 reading.
test("inverter calendar covers the same daily-detail months as the grid calendar, rendering months it has zero rows for as honest 未接入 months instead of dropping them (PLAN §4/§8.4)", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "打开逆变器详情" }).click();
  const inverterDialog = page.getByRole("dialog", { name: "逆变器详情" });
  await expect(inverterDialog).toBeVisible();

  // All three of the grid calendar's own daily-detail months must appear.
  for (const monthLabel of ["2026年9月", "2026年8月", "2026年7月"]) {
    await expect(inverterDialog.getByText(monthLabel, { exact: true })).toBeVisible();
  }

  // July is still the one month with zero rows anywhere in it, so every one
  // of its 31 real calendar days renders honestly 未接入, never a fabricated
  // 0度 reading and never silently absent.
  //
  // August is no longer forced-empty: the inverter daily-history backfill
  // (see the "backfill the inverter's whole daily history" commit) gave it
  // one real observed day, 2026-08-27 (6.4度), which is also what makes
  // August qualify for PLAN §8's defaultExpandedMonths -- it opens expanded
  // on its own, no click needed. Only the 26 days *before* that first real
  // reading (Aug 1-26) have zero evidence an entity ever reported and read
  // as 未接入; the 4 days *after* it with still no row (Aug 28-31) are a real
  // post-observation gap and correctly read as 数据缺失 instead — a
  // genuinely different status, not a rounding of the same one. 31 (July) +
  // 26 (August's pre-entity days) = 57.
  //
  // Each opens collapsed only if it does not already have real observed days
  // of its own -- PLAN §8's defaultExpandedMonths opens the newest months
  // that do, so which of these two ends up needing an explicit click depends
  // on the real seeded data, not a fixed assumption. Collapsed is not
  // dropped either way: each still states its own month total on its row,
  // and opening it (when it needs opening) brings back exactly the grid this
  // test has always asserted.
  for (const monthLabel of ["2026年8月", "2026年7月"]) {
    const toggle = inverterDialog.getByRole("button", { name: new RegExp(`${monthLabel}.*展开每日明细`) });
    if (await toggle.count() > 0) await toggle.click();
  }
  const notConnectedCells = inverterDialog.getByRole("button", { name: /未接入/ });
  await expect(notConnectedCells).toHaveCount(57);
  const notConnectedTexts = await notConnectedCells.allTextContents();
  for (const text of notConnectedTexts) expect(text).not.toContain("0度");

  // August's real post-observation gap (28-31) must read as a visibly
  // different status, 数据缺失, from every 未接入 cell above it in the same
  // month -- this is the "未接入 vs a real measured/measured-gap day" split
  // this whole test file exists to guard, now proven to hold *within* one
  // month, not just across two different months.
  const missingCells = inverterDialog.getByRole("button", { name: /数据缺失/ });
  await expect(missingCells).toHaveCount(4);

  // The monthly bar chart mirrors the same honesty: July, still genuinely
  // forced-empty, reads "暂无数据" -- never a fabricated ¥0/0度 bar. August no
  // longer does: it has one real observed day now, so its bar carries that
  // real total instead, proving the chart follows the same real data the
  // calendar grid above it does rather than a second, independently-stale
  // "which months are empty" assumption.
  await expect(inverterDialog.getByRole("button", { name: "跳转到7月，暂无数据" })).toBeVisible();
  await expect(inverterDialog.getByRole("button", { name: "跳转到8月，暂无数据" })).toHaveCount(0);
  await expect(inverterDialog.getByRole("button", { name: /^跳转到8月，(?!暂无数据)/ })).toBeVisible();
});

// PLAN_UI_FIX_2.MD §10 dropped the "当前功率" label under the inverter
// dialog's big number because the title directly above it, "逆变器功率",
// already said "功率" — repeating it was the same redundancy class as §5's
// forecast-header duplication. PLAN_UI_FIX_4.MD §4 renamed that title to
// plain "逆变器" (dashboard-overview.tsx's own change, not this file's), so
// the title no longer says what the number below it is — the reason §10
// dropped the label is gone, and an unlabelled W figure is left with nothing
// captioning it. So this now asserts the opposite of §10's original claim:
// "当前功率" is back. Grid and forecast were never affected either way — only
// the inverter branch's label toggled.
test("inverter detail dialog shows its own \"当前功率\" label now that the title no longer says \"功率\" (PLAN_UI_FIX_4 §4)", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "打开逆变器详情" }).click();
  const inverterDialog = page.getByRole("dialog", { name: "逆变器详情" });
  await expect(inverterDialog).toBeVisible();

  await expect(inverterDialog.getByText("当前功率", { exact: true })).toBeVisible();

  // Checking the actual CSS declaration (not a bounding-box subtraction,
  // which a large clamp()'d number's own line-height can make overlap the
  // title's box even when the visual gap is fine) — the value paragraph
  // keeps its `mt-1` class unconditionally, so its own spacing was never at
  // the label's mercy in the first place, whether or not the label renders.
  const value = inverterDialog.getByText(/^\d+W$/).first();
  await expect(value).toBeVisible();
  const marginTop = await value.evaluate((el) => parseFloat(getComputedStyle(el).marginTop));
  expect(marginTop).toBeGreaterThan(0);
});

test("320px viewport: month divider and day grid stay within the safe width, still no pagination control", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  await expect(gridDialog).toBeVisible();
  await expect(gridDialog.getByRole("button", { name: /上一月|下一月|previous month|next month/i })).toHaveCount(0);
  const viewport = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
  expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth + 1);
});

test("prefers-reduced-motion: calendar day cells are immediately interactive, no animation dependency", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  await expect(gridDialog).toBeVisible();
  const observedDay = gridDialog.getByRole("button", { name: /月\d+日，\d+(?:\.\d+)?度/ }).first();
  await observedDay.click({ timeout: 2000 });
  const dayDialog = page.getByRole("dialog", { name: /\d+月\d+日用电详情/ });
  await expect(dayDialog).toBeVisible();
});
