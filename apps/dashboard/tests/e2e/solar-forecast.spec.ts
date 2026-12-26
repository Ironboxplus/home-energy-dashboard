import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { applyApprovedCameraSession } from "../support/camera-approved-session";

// See dashboard.spec.ts's identical beforeEach for the full reasoning: every
// test here loads "/" against the real production server, so the home
// card's camera snapshot really is requested, and a fresh browser context's
// 401 for it is real signal (unapproved device), not the same "Agent DVR
// not guaranteed reachable" 503 CAMERA_SNAPSHOT_NOISE below already
// tolerates.
test.beforeEach(async ({ page }) => {
  await applyApprovedCameraSession(page);
});

// Black-box coverage for work package D (the third "太阳能发电预测" domain
// board). Runs against the same real production build as
// tests/e2e/dashboard.spec.ts and tests/e2e/ui-production.spec.ts (baseURL
// http://127.0.0.1:3100), not a mocked server: the calibration ladder is a
// property of real Home Assistant/Xiaomi Miot state (how many completed
// natural days of measured solar energy exist), so "0 samples renders
// conditions mode, never a fabricated kWh figure" can only be honestly
// asserted against the real backend, not a stub.

function recordBrowserErrors(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));
  return { consoleErrors, pageErrors };
}

// Every test here loads "/", which now also carries the camera card's
// snapshot <img> (camera-snapshot-cover.tsx). Agent DVR is a real LAN
// device, not guaranteed reachable in every environment this suite runs in,
// and a failed <img> load logs this exact line regardless of the
// component's own graceful onError handling -- see dashboard.spec.ts's
// identical constant for the fuller reasoning.
const CAMERA_SNAPSHOT_NOISE =
  /Failed to load resource: the server responded with a status of 503/;
function ignoringCameraSnapshotNoise(messages: string[]): string[] {
  return messages.filter((message) => !CAMERA_SNAPSHOT_NOISE.test(message));
}

test("solar-forecast card renders on the home page and morphs into its detail dialog", async ({
  page,
}) => {
  const errors = recordBrowserErrors(page);
  const response = await page.goto("/");
  expect(response?.status()).toBe(200);

  const forecastButton = page.getByRole("button", {
    name: "打开太阳能发电预测详情",
  });
  await expect(forecastButton).toBeVisible();
  const box = await forecastButton.boundingBox();
  expect(box?.height).toBeLessThan(250);

  const morphProbe = await page.evaluate(
    () =>
      new Promise<{ inputResponseMs: number; detailCanvases: number }>(
        (resolve) => {
          const button = document.querySelector<HTMLButtonElement>(
            '[aria-label="打开太阳能发电预测详情"]',
          );
          if (!button)
            throw new Error("Solar-forecast detail button is missing");
          const started = performance.now();
          button.click();
          requestAnimationFrame(() => {
            resolve({
              inputResponseMs: performance.now() - started,
              // Charts must mount only after the shared-layout morph completes,
              // never participate in the scale/morph animation itself.
              detailCanvases: document.querySelectorAll(
                '[role="dialog"] canvas',
              ).length,
            });
          });
        },
      ),
  );
  expect(morphProbe.inputResponseMs).toBeLessThan(250);
  expect(morphProbe.detailCanvases).toBe(0);
  await expect(page).toHaveURL(/\?detail=solar-forecast$/);

  const dialog = page.getByRole("dialog", { name: "太阳能发电预测详情" });
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("domain-morph-shell")).toHaveAttribute(
    "data-expanded",
    "true",
  );
  await expect(dialog.getByTestId("solar-forecast-detail")).toBeVisible();
  await expect(dialog.getByTestId("weather-days")).toBeVisible();
  // The delta headline lives in the dialog header now (SolarForecastHeader),
  // not in a second copy inside the body — see PLAN_UI_FIX_2 §5.
  await expect(
    dialog.getByTestId("solar-forecast-detail-primary"),
  ).toBeVisible();

  // The hourly curve is a real ECharts canvas; it must appear once the
  // detail content has actually mounted (post-morph), not during the morph.
  await expect
    .poll(async () => dialog.locator("canvas").count())
    .toBeGreaterThanOrEqual(1);

  await dialog.getByRole("button", { name: "关闭" }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/$/);

  expect(ignoringCameraSnapshotNoise(errors.consoleErrors)).toEqual([]);
  expect(errors.pageErrors).toEqual([]);
});

test("a fresh installation with fewer than 7 completed calibration days shows conditions mode and never fabricates a kWh figure", async ({
  page,
}) => {
  // This assertion is written to be true either way (it does not assume the
  // real installation is still under-calibrated at test-run time): if the
  // real backend has already crossed the 7-sample threshold, the "measured"
  // branch below is exercised and this test still proves the primary figure
  // is a real animated number, not skipped.
  const response = await page.goto("/");
  expect(response?.status()).toBe(200);
  await page.getByRole("button", { name: "打开太阳能发电预测详情" }).click();
  const dialog = page.getByRole("dialog", { name: "太阳能发电预测详情" });
  await expect(dialog).toBeVisible();
  const primary = dialog.getByTestId("solar-forecast-detail-primary");
  await expect(primary).toBeVisible();
  const mode = await primary.getAttribute("data-forecast-mode");

  // The dashboard is elderly-facing: no developer-facing calibration jargon
  // or self-justifying copy may reach the rendered page, at any calibration
  // tier. This replaces the old assertion that the calibration-progress
  // banner (data-testid="solar-forecast-calibration-progress") was visible
  // and said "正在标定" -- that banner, and the "标定信息" panel behind it,
  // were deleted outright rather than reworded.
  for (const banned of ["标定", "R²", "斜率", "截距", "实测数据", "编造"]) {
    await expect(dialog.getByText(banned, { exact: false })).toHaveCount(0);
  }

  // The tomorrow-vs-today delta percentage is the primary headline, derived
  // from real irradiance forecast data, so unlike the kWh figure it is never
  // gated behind a sample-count threshold. Sunshine hours are a supporting
  // line below it, never the primary figure in conditions mode.
  //
  // This block previously also located a second copy of the same headline in
  // the detail body and asserted the two matched. That assertion was written
  // to catch drift between them -- but the two copies were themselves the
  // defect (PLAN_UI_FIX_2 §5): a household member scrolling the open dialog
  // read "少 3%" twice. The fix deleted the second renderer, so there is now
  // exactly one place this value is rendered and nothing left to compare it
  // against. A test that pins a duplicate in place is not coverage.
  const deltaPattern = /^(多|少) \d+%$|^和今天差不多$/;
  const primaryText = (await primary.textContent()) ?? "";
  expect(primaryText === "—" || deltaPattern.test(primaryText)).toBe(true);

  // The delta must appear exactly once in the whole dialog -- the guarantee
  // the deleted comparison was reaching for, stated directly.
  //
  // The wait is load-bearing, not decoration. The header renders immediately
  // while the detail body mounts only after its fetch resolves and the morph
  // completes, so counting straight after reading the header text counts a
  // dialog that is still half-empty and passes no matter what the body would
  // have contained. Verified by mutation: with a second copy of the headline
  // deliberately rendered into the detail body, the count without this wait
  // still passed; with it, it fails.
  await expect(dialog.getByTestId("solar-forecast-detail")).toBeVisible();
  if (primaryText !== "—") {
    await expect(dialog.getByText(primaryText, { exact: true })).toHaveCount(1);
  }

  if (mode === "conditions") {
    // Conditions mode has no calibration samples, so there is no honest 度
    // figure anywhere in the dialog: the "预计 X 度" supporting line only
    // renders when showsPredictedKwh, so it must be absent entirely. The
    // daily bars and hourly curve are real weather data and must still
    // render even with 0 calibration samples.
    await expect(dialog.getByText("预计", { exact: false })).toHaveCount(0);
    await expect(dialog.getByTestId("weather-days")).toBeVisible();

    // Real regression found against production data: `regression` (and so
    // `backtest`) is populated the moment there are >=2 measured samples --
    // well below the >=7 that "conditions" tier requires -- so the backtest
    // table used to render even here with a real, non-fabricated-looking
    // "6.4 度 / 6.4 度 / 0 度 / 0%" row. With only 2-13 points a least-squares
    // fit passes through them near-exactly, so that "0% error" was not the
    // model being good, it was arithmetic guaranteed by too few samples --
    // exactly the kind of manufactured confidence this project refuses to
    // show. The table must be absent, and no "<number> 度" prediction figure
    // of any kind may appear anywhere in the dialog at this tier.
    await expect(dialog.getByTestId("solar-forecast-backtest")).toHaveCount(0);
    const dialogText = (await dialog.textContent()) ?? "";
    expect(dialogText).not.toMatch(/\d(\.\d+)?\s*度/);
  } else {
    // Exactly once, not "at least once": this used to be a `.first()` because
    // the line genuinely rendered twice, under the header and again under
    // TomorrowSummary. With the second renderer deleted (PLAN_UI_FIX_2 §5) a
    // tolerance for duplicates would quietly let the duplicate come back.
    //
    // Scoped to the supporting line itself (a <p> whose text STARTS with 预计
    // -- solar-forecast-header.tsx's `预计 <AnimatedNumber .../>`), not to
    // "any element in the dialog containing 预计". The broader form was wrong
    // and had never been executed: this branch only runs at sample_count >= 7,
    // and at that tier solar-forecast-detail-view.tsx:147 titles the 16-day
    // section "未来16天预计发电与天气" (it says "未来16天日照强度与天气" below
    // the threshold, which is why the conditions branch above can legitimately
    // assert 0 for the loose locator). So on any installation that has crossed
    // the threshold -- production has, with 65 measured days -- the loose
    // count was 2 and this assertion could never pass. Found 2026-09-11 when a
    // local database finally crossed 7 samples for the first time.
    //
    // The narrower locator still fails on the thing this assertion exists to
    // catch: a resurrected TomorrowSummary renders its own `预计 X 度`
    // paragraph, making the count 2.
    await expect(dialog.locator("p").filter({ hasText: /^预计/ })).toHaveCount(
      0,
    );

    // measured/seasonal tier means sample_count >= 7, so fitLinearRegression's
    // n>=2 floor is already cleared and solar-forecast-presentation.ts's
    // `backtest = regression ? samples.slice(-14).map(...) : []` is
    // non-empty -- the backtest table must render normally at this tier,
    // not be collateral damage from the conditions-tier fix above.
    await dialog.getByTestId("weather-verification").locator("summary").click();
    const forecast = await (
      await page.request.get("/api/v1/solar/forecast")
    ).json();
    if (forecast.backtest.length > 0) {
      await expect(dialog.getByTestId("solar-forecast-backtest")).toBeVisible();
    } else {
      // A measured model does not imply an archived forecast existed before yesterday.
      await expect(dialog.getByTestId("solar-forecast-backtest")).toHaveCount(
        0,
      );
    }
  }
});

test("daily weather opens inline and closes without dismissing the forecast page", async ({
  page,
}) => {
  await page.goto("/?detail=solar-forecast");
  const dialog = page.getByRole("dialog", { name: "太阳能发电预测详情" });
  const tomorrow = dialog.getByRole("button", { name: /^查看明天天气详情/ });
  await tomorrow.click();
  await expect(tomorrow).toHaveAttribute("aria-expanded", "true");
  await expect(dialog.getByTestId("weather-selected-day")).toBeVisible();
  await expect(dialog.locator("canvas")).toHaveCount(1);
  await tomorrow.click();
  await expect(dialog.getByTestId("weather-selected-day")).toHaveCount(0);
  await expect(dialog).toBeVisible();
});

test.describe("320px mobile layout", () => {
  test.use({
    viewport: { width: 320, height: 720 },
    isMobile: true,
    hasTouch: true,
  });

  test("solar-forecast card and detail dialog have no horizontal overflow, and morph honors reduced motion", async ({
    page,
  }) => {
    const errors = recordBrowserErrors(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const response = await page.goto("/");
    expect(response?.status()).toBe(200);

    const forecastButton = page.getByRole("button", {
      name: "打开太阳能发电预测详情",
    });
    await expect(forecastButton).toBeVisible();
    const homeOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(homeOverflow.scrollWidth).toBeLessThanOrEqual(
      homeOverflow.clientWidth + 1,
    );

    await forecastButton.click();
    const dialog = page.getByRole("dialog", { name: "太阳能发电预测详情" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("solar-forecast-detail")).toBeVisible();
    const dialogOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(dialogOverflow.scrollWidth).toBeLessThanOrEqual(
      dialogOverflow.clientWidth + 1,
    );

    expect(ignoringCameraSnapshotNoise(errors.consoleErrors)).toEqual([]);
    expect(errors.pageErrors).toEqual([]);
  });
});
