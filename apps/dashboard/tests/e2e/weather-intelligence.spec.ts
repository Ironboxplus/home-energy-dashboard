import { expect, test } from "@playwright/test";
import { solarForecastDetailSchema } from "@/contracts/solar-forecast";
import { applyApprovedCameraSession } from "../support/camera-approved-session";

test.use({ serviceWorkers: "block" });
test("real weather: vertical day cards, one inline chart and settings that open in the viewport", async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await applyApprovedCameraSession(page);
  const response = await page.request.get("/api/v1/solar/forecast");
  expect(response.status()).toBe(200);
  const detail = solarForecastDetailSchema.parse(await response.json());
  expect(detail.daily_forecast.length).toBeGreaterThan(2);
  expect(
    detail.intelligence!.sources.some((source) => source.status === "ok"),
  ).toBe(true);
  expect("windows" in detail.intelligence!).toBe(false);
  await page.setViewportSize({ width: 360, height: 840 });
  await page.goto("/?detail=solar-forecast", { waitUntil: "domcontentloaded" });
  const panel = page.getByTestId("solar-forecast-detail");
  const days = panel.getByTestId("weather-days");
  await expect(days).toBeVisible({ timeout: 30_000 });
  await expect(days.locator("section")).toHaveCount(
    detail.daily_forecast.length,
  );
  await expect(panel.locator("canvas")).toHaveCount(1);
  await expect(panel.getByText("接下来", { exact: true })).toHaveCount(0);
  for (const text of [
    "生活安排",
    "出门",
    "晾晒",
    "基于逆变器",
    "拟合吻合度",
    "今日剩余发电",
    "今日总发电预计",
  ]) {
    await expect(
      page.getByRole("dialog").getByText(text, { exact: false }),
    ).toHaveCount(0);
  }
  for (const width of [320, 360, 412, 1024]) {
    await page.setViewportSize({ width, height: 840 });
    const geometry = await days.locator("section").evaluateAll((nodes) =>
      nodes.map((node) => {
        const r = node.getBoundingClientRect();
        const b = node.querySelector("button")!.getBoundingClientRect();
        return {
          x: r.x,
          y: r.y,
          width: r.width,
          buttonHeight: b.height,
          overflow: node.scrollWidth > node.clientWidth,
        };
      }),
    );
    expect(geometry.every((row) => !row.overflow)).toBe(true);
    expect(
      Math.max(...geometry.map((row) => row.x)) -
        Math.min(...geometry.map((row) => row.x)),
    ).toBeLessThan(1);
    expect(
      Math.max(...geometry.map((row) => row.width)) -
        Math.min(...geometry.map((row) => row.width)),
    ).toBeLessThan(1);
    expect(
      Math.max(...geometry.map((row) => row.buttonHeight)) -
        Math.min(...geometry.map((row) => row.buttonHeight)),
    ).toBeLessThan(1);
    expect(
      geometry.every((row, i) => i === 0 || row.y > geometry[i - 1]!.y),
    ).toBe(true);
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
  }
  await page.setViewportSize({ width: 360, height: 840 });
  const tomorrow = detail.daily_forecast.find(
    (row) => row.date === detail.tomorrow.date,
  )!;
  const card = page.getByTestId(`weather-day-${tomorrow.date}`);
  await card.getByRole("button", { name: /^查看明天天气详情/ }).click();
  await expect(page.getByTestId("weather-selected-day")).toHaveAttribute(
    "data-date",
    tomorrow.date,
  );
  if (tomorrow.temperature_max_c !== null)
    await expect(card).toContainText(
      `${tomorrow.temperature_max_c.toFixed(0)}°`,
    );
  await card.getByRole("button", { name: "降水", exact: true }).click();
  await expect(card.getByTestId("weather-hourly-chart")).toHaveAttribute(
    "data-kind",
    "rain",
  );
  await card.getByRole("button", { name: /^(发电|光照)$/ }).click();
  await expect(card.getByTestId("weather-hourly-chart")).toHaveAttribute(
    "data-kind",
    "solar",
  );
  await expect(panel.locator("canvas")).toHaveCount(1);
  await card.getByRole("button", { name: /^查看明天天气详情/ }).click();
  await expect(panel.locator("canvas")).toHaveCount(0);
  await card.getByRole("button", { name: /^查看明天天气详情/ }).click();
  await expect(panel.locator("canvas")).toHaveCount(1);

  const prefsResponse = await page.request.get("/api/v1/weather/preferences");
  expect(prefsResponse.status()).toBe(200);
  const original = await prefsResponse.json();
  expect(original.authorized).toBe(true);
  expect(Object.keys(original.preferences).sort()).toEqual([
    "quiet_end",
    "quiet_start",
    "reminders",
  ]);
  try {
    const gear = panel.getByRole("button", { name: "天气提醒设置" });
    await gear.scrollIntoViewIfNeeded();
    if (info.project.use.hasTouch) await gear.tap();
    else await gear.click();
    const settings = page.getByRole("dialog", {
      name: "天气提醒",
      exact: true,
    });
    await expect(settings).toBeVisible();
    await expect(settings.getByLabel("开始")).toBeInViewport();
    await expect(
      settings.getByRole("button", { name: "保存", exact: true }),
    ).toBeInViewport();
    const hour = original.preferences.quiet_start === 22 ? 21 : 22;
    await settings.getByLabel("开始").selectOption(String(hour));
    await settings.getByRole("button", { name: "保存", exact: true }).click();
    await expect(settings.getByRole("status")).toHaveText("已保存");
    expect(
      (await (await page.request.get("/api/v1/weather/preferences")).json())
        .preferences.quiet_start,
    ).toBe(hour);
    await page.screenshot({
      path: info.outputPath("weather-settings-visible.png"),
    });
    await settings.getByRole("button", { name: "关闭天气提醒设置" }).click();
    await expect(settings).toBeHidden();
    await expect(gear).toBeFocused();
    await gear.click();
    await expect(settings).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();
  } finally {
    const restored = await page.request.post("/api/v1/weather/preferences", {
      headers: { Origin: new URL(page.url()).origin },
      data: { preferences: original.preferences },
    });
    expect(restored.status()).toBe(200);
  }
  await page.getByTestId("weather-verification").locator("summary").click();
  if (detail.backtest.length)
    await expect(page.getByTestId("solar-forecast-backtest")).toBeVisible();
  await page.getByTestId("weather-verification").locator("summary").click();
  await page
    .getByRole("dialog", { name: "太阳能发电预测详情" })
    .evaluate((el) => {
      let parent = el.parentElement;
      while (parent && parent.scrollHeight <= parent.clientHeight)
        parent = parent.parentElement;
      if (parent) parent.scrollTop = 0;
    });
  await page.screenshot({
    path: info.outputPath("real-weather-day-cards.png"),
  });
  expect(errors).toEqual([]);
});
