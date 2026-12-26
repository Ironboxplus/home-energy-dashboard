import { expect, test } from "@playwright/test";

// Runs against a dedicated production server + dedicated seeded SQLite database
// (see scripts/seed-solar-calendar-e2e-fixture.ts), not the shared e2e database
// used by the other specs in this directory, because this scenario needs full
// control over which dates are retired vs a genuine zero-kWh reading.
//
// This is a black-box check at the API level, not the DOM: the calendar UI
// component itself is owned by a parallel rewrite (a continuous multi-month
// scrolling component), so this spec only asserts the server/contract
// guarantee that UI is built on — never render an observed 0 度 day for a
// date the retired power_consumption_p_11_1 entity fabricated. Rendering
// distinguishability ("未接入" vs "0 度" on screen) is that other component's
// responsibility to assert.
test.use({ baseURL: process.env.SOLAR_CALENDAR_FIXTURE_BASE_URL ?? "http://127.0.0.1:3101" });

test("real built server never serves an observed status with a zero/null kWh reading for a retired-entity date", async ({ request }) => {
  const response = await request.get("/api/v1/dashboard");
  expect(response.status()).toBe(200);
  const snapshot = await response.json() as {
    calendar?: {
      solar_daily_window: {
        cells: Array<{ date: string; status: string; kwh: string | null }>;
      };
    };
    series: { solar_daily: Array<{ date: string; kwh: string }> };
  };

  const window = snapshot.calendar?.solar_daily_window;
  expect(window).toBeDefined();

  // 2026-08-05/06 are the retired power_consumption_p_11_1 rows: migration 0005
  // retires them, so they must read as missing, never as an observed 0 度 day.
  const retiredDates = ["2026-08-05", "2026-08-06"];
  for (const date of retiredDates) {
    const cell = window!.cells.find((entry) => entry.date === date);
    expect(cell, `expected a cell for ${date}`).toBeDefined();
    expect(cell).toMatchObject({ status: "missing", kwh: null });
  }
  expect(snapshot.series.solar_daily.some((row) => retiredDates.includes(row.date))).toBe(false);

  // 2026-08-10 is a genuine zero-kWh reading from the correctly mapped entity,
  // and must remain visibly distinct at the contract level: a real observed 0,
  // not a missing cell.
  const legitZeroCell = window!.cells.find((entry) => entry.date === "2026-08-10");
  expect(legitZeroCell).toMatchObject({ status: "observed", kwh: "0" });

  // The general invariant, independent of which specific dates this fixture
  // uses: no cell may ever claim an observed reading of zero or null kWh that
  // did not come from a real, correctly mapped source.
  expect(window!.cells.some((cell) => cell.status === "observed" && cell.kwh === null)).toBe(false);
});
