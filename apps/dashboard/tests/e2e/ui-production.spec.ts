import { expect, test, type Locator } from "@playwright/test";
import { applyApprovedCameraSession } from "../support/camera-approved-session";

// See dashboard.spec.ts's identical beforeEach for the full reasoning: this
// test loads "/" against the real production server, so the home card's
// camera snapshot really is requested, and a fresh browser context's 401
// for it is real signal (unapproved device), not the same "Agent DVR not
// guaranteed reachable" 503 CAMERA_SNAPSHOT_NOISE below already tolerates.
test.beforeEach(async ({ page }) => {
  await applyApprovedCameraSession(page);
});

// This page load carries the camera card's snapshot <img>
// (camera-snapshot-cover.tsx), which hits a real LAN device (Agent DVR) not
// guaranteed reachable in every environment this suite runs in. A failed
// <img> load logs this exact console line regardless of the component's own
// graceful onError handling -- see dashboard.spec.ts's identical constant
// for the fuller reasoning.
const CAMERA_SNAPSHOT_NOISE = /Failed to load resource: the server responded with a status of 503/;

test("production UI is compact, consumer-facing, and exposes accessible drill-downs", async ({ page }) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("pageerror", (error) => pageErrors.push(error.message));

  const response = await page.goto("/");
  expect(response?.status()).toBe(200);
  await expect(page.getByRole("heading", { name: "家庭能源", exact: true })).toHaveCount(1);
  await expect(page.getByText("先展示最近缓存", { exact: false })).toHaveCount(0);
  await expect(page.getByText("当前光伏功率", { exact: true })).toHaveCount(0);
  await expect(page.getByText("浏览器：", { exact: false })).toHaveCount(0);
  await expect(page.getByText("数据正常", { exact: true })).toHaveCount(0);

  const gridButton = page.getByRole("button", { name: "打开国家用电详情" });
  const inverterButton = page.getByRole("button", { name: "打开逆变器详情" });
  await expect(gridButton).toBeVisible();
  await expect(inverterButton).toBeVisible();
  const gridBox = await gridButton.boundingBox();
  const inverterBox = await inverterButton.boundingBox();
  // PLAN_UI_FIX_4 §3: the grid card's secondaryItems is now a fixed
  // three-entry array (latest day / 本月 / 上月, dashboard-overview.tsx;
  // rendered as a full-width three-column stat strip under the headline number)
  // -- no more conditional fallback row, so this no longer drifts with which
  // branch presentGridCard happens to take. The one still-conditional row is
  // the bottom balance warning line (EnergyDomainCard's `balance` prop),
  // which only renders for a real positive 欠费/滞纳金 and is absent in this
  // environment's real account state. Measured real height without it: 230px.
  // 300 keeps real headroom above that -- enough to also cover the warning
  // line's own height in a household that actually owes something -- without
  // being the smallest number that happens to pass. The reason this has a
  // ceiling at all is that the home screen must stay readable without
  // scrolling for an elderly user, and a card that keeps growing regardless
  // of why would defeat that.
  expect(gridBox?.height).toBeLessThan(300);
  // The inverter card cannot reach that same growth: its secondaryItems is a
  // fixed two-entry array (今日发电/本月发电, dashboard-overview.tsx) with no
  // fallback branch and no balance line, so it renders the same two rows in
  // every real state -- measured 202px here, comfortably under the original
  // ceiling. Left tight deliberately, so a future conditional row added to
  // this card without a matching height check still gets caught.
  expect(inverterBox?.height).toBeLessThan(250);

  const canvases = page.locator("canvas");
  await expect(canvases.first()).toBeVisible();
  expect(await canvases.count()).toBeGreaterThanOrEqual(1);

  const morphProbe = await page.evaluate(() => new Promise<{ inputResponseMs: number; willChange: string; detailCanvases: number; mobileBackdropFilter: string | null }>((resolve) => {
    const button = document.querySelector<HTMLButtonElement>('[aria-label="打开国家用电详情"]');
    if (!button) throw new Error("Grid detail button is missing");
    const started = performance.now();
    button.click();
    requestAnimationFrame(() => {
      const shell = document.querySelector<HTMLElement>('[data-testid="domain-morph-shell"]');
      const backdrop = document.querySelector<HTMLElement>('[role="dialog"]')?.parentElement?.previousElementSibling as HTMLElement | null;
      resolve({
        inputResponseMs: performance.now() - started,
        willChange: shell ? getComputedStyle(shell).willChange : "missing",
        detailCanvases: document.querySelectorAll('[role="dialog"] canvas').length,
        mobileBackdropFilter: innerWidth < 640 && backdrop ? getComputedStyle(backdrop).backdropFilter : null,
      });
    });
  }));
  expect(morphProbe.inputResponseMs).toBeLessThan(250);
  expect(morphProbe.willChange).toContain("transform");
  expect(morphProbe.detailCanvases).toBe(0);
  if (morphProbe.mobileBackdropFilter !== null) expect(morphProbe.mobileBackdropFilter).toBe("none");
  await expect(page).toHaveURL(/\?detail=state-grid$/);
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  await expect(gridDialog).toBeVisible();
  await expect(page.getByTestId("domain-morph-shell")).toHaveAttribute("data-expanded", "true");
  // The monthly bar chart (PLAN_UI_FIX_2.MD §2) is the first real content
  // this view mounts, replacing the old per-month "本月用电统计" block this
  // wait used to target.
  await expect(gridDialog.getByRole("region", { name: "月度用电" })).toBeVisible();
  const observedDay = gridDialog.getByRole("button", { name: /月\d+日，\d+(?:\.\d+)?度/ }).first();
  const before = await observedDay.textContent();
  const observedDayLabel = await observedDay.getAttribute("aria-label");
  await observedDay.click();
  await expect(page.locator(`button[aria-label="${observedDayLabel}"]`)).toHaveText(before ?? "");
  const dayDialog = page.getByRole("dialog", { name: /\d+月\d+日用电详情/ });
  await expect(dayDialog).toBeVisible();
  await expect(dayDialog.getByText(/当日电费|预计电费|电费待国网出账/)).toBeVisible();
  await dayDialog.getByRole("button", { name: "关闭日期详情" }).click();
  await gridDialog.getByRole("button", { name: "关闭" }).click();
  await expect(gridDialog).toBeHidden();
  await expect(page).toHaveURL(/\/$/);

  await inverterButton.click();
  await expect(page).toHaveURL(/\?detail=solar-inverter$/);
  const inverterDialog = page.getByRole("dialog", { name: "逆变器详情" });
  // PLAN_UI_FIX_5 §2.3: the window is now a fixed "近24小时的功率" heading
  // (the regex still tolerates any \d+ since this spec doesn't control the
  // fixture's clock), falling back to the unqualified "功率变化" only when
  // fewer than two samples exist at all — either is a legitimate state
  // depending on how many solar_power_samples this run's fixture happens to
  // have accumulated.
  await expect(inverterDialog.getByText(/近\d+(?:小时|天)的功率|功率变化/, { exact: true })).toBeVisible();
  await expect(inverterDialog.getByText("每日用电", { exact: true })).toBeVisible();
  await expect(inverterDialog.getByRole("region", { name: "月度用电" })).toBeVisible();
  // PLAN_UI_FIX_5 §2.1 follow-up: "近期峰值" -> "近24小时峰值" once the window
  // itself became a fixed, statable duration instead of a vague "recent".
  await expect(inverterDialog.getByText(/近24小时峰值|正在积累功率记录/, { exact: true }).first()).toBeVisible();
  // PLAN_UI_FIX_3 §4: 插座温度 moved from a mid-scroll card into a badge
  // pinned next to the domain title. data-testid is the cross-executor
  // contract (§0.5's "接缝 1") -- tests/e2e/multi-month-calendar.spec.ts
  // asserts against this same testid instead of guessing this badge's
  // Chinese wording. Only visible for the inverter domain, never showing a
  // fabricated "0°C" when the reading is absent.
  const inverterBadge = inverterDialog.getByTestId("inverter-status-badge");
  await expect(inverterBadge).toBeVisible();
  await expect(inverterBadge).toHaveAccessibleName(/^插座温度 (—|-?\d+(?:\.\d+)?°C)，/);

  // Phase 3 F7: the user's own named counter-example was that this badge did
  // not open anything -- "任何展示出来的东西都应该能点开看这个设备的统计".
  // It's now a real SheetTrigger (system-status-pill.tsx's own interaction
  // vocabulary), and its panel must show the exact same reading the trigger
  // itself already prints -- not a re-rounded or re-derived one.
  const badgeValueText = (await inverterBadge.textContent())?.trim() ?? "";
  await inverterBadge.click();
  const inverterSheet = page.getByRole("dialog", { name: "插座温度" });
  await expect(inverterSheet).toBeVisible();
  await expect(inverterSheet.getByText(badgeValueText, { exact: true })).toBeVisible();
  await inverterSheet.getByRole("button", { name: "关闭" }).click();
  await expect(inverterSheet).toBeHidden();

  // Keyboard activation: the trigger's render target is <Badge>, a <span>,
  // not a native <button>. @base-ui's DialogTrigger only synthesizes
  // Enter/Space activation when `nativeButton={false}` is passed explicitly
  // (useButton.js's isNativeButton branches) -- drop that prop and the click
  // above still passes while this goes silently mouse-only, so the click
  // assertion alone cannot guard it. Enter and Space are handled on two
  // different code paths there (keydown for Enter, the keyup branch for
  // Space), so both are exercised separately rather than treating
  // "keyboard" as one case.
  await inverterBadge.focus();
  await page.keyboard.press("Enter");
  await expect(inverterSheet).toBeVisible();
  await inverterSheet.getByRole("button", { name: "关闭" }).click();
  await expect(inverterSheet).toBeHidden();

  await inverterBadge.focus();
  await page.keyboard.press("Space");
  await expect(inverterSheet).toBeVisible();
  await inverterSheet.getByRole("button", { name: "关闭" }).click();
  await expect(inverterSheet).toBeHidden();

  await inverterDialog.getByRole("button", { name: "关闭" }).click();

  const statusButton = page.getByRole("button", { name: /运行正常|连接中|\d+项(?:异常|延迟)/ });
  await statusButton.click();
  const statusDialog = page.getByRole("dialog");
  await expect(statusDialog.getByText("系统状态", { exact: true })).toBeVisible();
  // PLAN_UI_FIX_2 §12.1: exactly three chains -- browser↔backend,
  // backend↔Home Assistant, and the data refresh pipeline -- replacing the
  // old four-row per-device breakdown and its latency chart.
  await expect(statusDialog.getByText("手机到看板", { exact: true })).toBeVisible();
  await expect(statusDialog.getByText("Home Assistant 连接", { exact: true })).toBeVisible();
  await expect(statusDialog.getByText("数据刷新", { exact: true })).toBeVisible();

  // C1/C3, reworked for §12.6: a chain must never show 失败 off a
  // client-invented "we haven't heard yet" placeholder -- event-broker.ts's
  // initialFrames now folds the first heartbeat into the same opening SSE
  // burst as hello/snapshot specifically to close that race. Home Assistant
  // is genuinely connected in this environment (server log: ha.collector /
  // ha_websocket / outcome: success), so by the time this dialog is open the
  // row has already resolved to the real "正常" state and renders as the
  // same quiet, non-interactive line as the other two healthy chains -- no
  // button, nothing to expand. The down path (a real COLLECTOR_REASON
  // string) and the pending path (collector still unobserved) are both
  // exercised deterministically in tests/domain/system-status-pill.test.ts;
  // neither a real HA outage nor a race against a real heartbeat would be a
  // reliable, environment-independent signal to assert on here.
  const haRow = statusDialog.getByTestId("chain-ha");
  await expect(haRow).toBeVisible();
  await expect(haRow.getByText("正常", { exact: true })).toBeVisible();

  // C6: the manual refresh button is real.
  await expect(statusDialog.getByTestId("refresh-button")).toBeVisible();

  expect(consoleErrors.filter((message) => !CAMERA_SNAPSHOT_NOISE.test(message))).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("press feedback is present at rest and suppressed under prefers-reduced-motion (C4)", async ({ page }) => {
  // Tailwind CSS 4 compiles `active:scale-[0.97]` to the modern, independent
  // CSS `scale` property (e.g. `scale:.97`), not the legacy `transform`
  // property — confirmed against this app's own compiled stylesheet. Reading
  // `getComputedStyle().transform` here would always read "none" regardless
  // of whether the press feedback fired, which is not a real signal.
  async function scaleAtPress(target: Locator): Promise<string> {
    const box = await target.boundingBox();
    if (!box) throw new Error("Target has no bounding box");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    const scale = await target.evaluate((element) => getComputedStyle(element).scale);
    // Move off the target before releasing so this synthetic press never
    // completes as a real click — this button is a Sheet trigger, and a
    // completed click would open the Sheet, hiding the trigger from the
    // accessibility tree (aria-hidden background) and hanging the next
    // locator resolution. This test only needs the CSS `:active` state.
    await page.mouse.move(box.x + box.width / 2, Math.max(0, box.y - 200));
    await page.mouse.up();
    return scale;
  }

  await page.goto("/");
  const statusButton = page.getByRole("button", { name: /运行正常|连接中|\d+项(?:异常|延迟)/ });
  await expect(statusButton).toBeVisible();
  const pressedScale = await scaleAtPress(statusButton);
  expect(pressedScale).not.toBe("none");

  await page.emulateMedia({ reducedMotion: "reduce" });
  // The first press's own *release* transition (the Sheet trigger carries
  // `transition-transform duration-150`, src/components/ui/sheet.tsx:14) is
  // still interpolating scale back from 0.97 toward 1 for up to 150ms after
  // the `mouse.up()` inside scaleAtPress above. Starting the second press
  // immediately can read that tail mid-flight — a value like "0.9958" — which
  // looks alarming but is NOT reduced-motion failing to suppress a *new*
  // press (that failure mode would read the active-press target itself,
  // "0.97"). It is the *previous*, now-unrelated press still settling. Poll
  // for the element to actually be back at rest ("none") before starting the
  // real, reduced-motion press below; a fixed sleep would only relocate this
  // race to a slower machine, not remove it. Confirmed by isolating this test
  // and reading the actual values without this wait: consistently 0.99x, not
  // 0.97, across repeated runs — the tail-of-previous-transition read, not a
  // real suppression failure.
  await expect.poll(() => statusButton.evaluate((element) => getComputedStyle(element).scale)).toBe("none");
  const reducedScale = await scaleAtPress(statusButton);
  expect(reducedScale).toBe("none");
});

// PLAN_UI_FIX_3 §7: the domain title used to scroll away with everything
// else, so a reader several screens deep into a long calendar had no way to
// confirm which of the three domains they were even looking at. The title
// row (plus the close button, and — for the inverter — the §4 badge) is now
// `sticky top-0` inside Dialog.Viewport, the real scrolling ancestor; the
// DETAIL_DIALOG_SHELL comment explains why the shell itself had to switch
// from `overflow-hidden` to `overflow-clip` for that to even be possible.
for (const [buttonName, dialogName] of [
  ["打开国家用电详情", "国家用电"],
  ["打开逆变器详情", "逆变器"],
] as const) {
  test(`the "${dialogName}" detail dialog keeps its domain title and close button in view while scrolled into the calendar (PLAN_UI_FIX_3 §7)`, async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: buttonName }).click();
    const dialog = page.getByRole("dialog", { name: `${dialogName}详情` });
    await expect(dialog).toBeVisible();

    const title = dialog.getByText(dialogName, { exact: true }).first();
    const closeButton = dialog.getByRole("button", { name: "关闭" });
    await expect(title).toBeVisible();
    await expect(closeButton).toBeVisible();

    // Scroll deep enough to be well past the big headline number and into
    // the calendar content beneath it. The content mounts behind a 320ms
    // morph delay, so wait for the monthly bar chart (the first real
    // content) before scrolling past it. scrollIntoViewIfNeeded on a day
    // cell resolves against the real scrolling ancestor (Dialog.Viewport)
    // the same way multi-month-calendar.spec.ts's own day-cell scroll does
    // — the dialog's `role="dialog"` element itself is Dialog.Popup, which
    // §7 deliberately made non-scrolling (`overflow-clip`), so scrolling it
    // directly would be a no-op.
    await expect(dialog.getByRole("region", { name: "月度用电" })).toBeVisible();
    await dialog.getByRole("button", { name: /月\d+日/ }).last().scrollIntoViewIfNeeded();
    await expect(title).toBeInViewport();
    await expect(closeButton).toBeInViewport();

    await closeButton.click();
    await expect(dialog).toBeHidden();
  });
}
