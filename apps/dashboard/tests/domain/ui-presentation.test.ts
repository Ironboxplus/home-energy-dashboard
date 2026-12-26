import { describe, expect, it } from "vitest";
import capture from "../fixtures/ha-live-capture.json";
import {
  buildGridMonthStatistics,
  presentGridCard,
  type GridCalendarCell,
} from "@/domain/presentation/grid-presentation";

describe("production UI presentation with the captured household data", () => {
  it("does not present the captured unknown September state as a numeric current-month value", () => {
    const current = capture.states.grid_current_month;
    const daily = capture.states.grid_daily;

    const result = presentGridCard({
      generatedAt: "2026-09-01T00:47:00.000+08:00",
      currentMonthKwh: current.state,
      currentMonthObservedAt: current.last_updated,
      latestDailyKwh: daily.state,
      latestDailyDate: daily.attributes.latest_date,
      previousMonthSummaries: [],
      account: null,
    });

    expect(result.currentMonth).toBe("2026-09");
    expect(result.currentMonthLabel).toBe("本月用电");
    expect(result.currentMonthValue).toBeNull();
    expect(result.latestDayLabel).toBe("8月31日");
    expect(result.latestDayValue).toBe("0.0");
  });

  // The real reason the estimate exists: on 2026-09-03 the grid had settled
  // January..July but not August, so the card's "8月用电" row read "待出"
  // while every one of August's 31 days was already sitting in grid_daily.
  it("estimates the captured, still-unsettled August from its 31 real daily rows", () => {
    const history = capture.states.grid_daily.attributes.daily_history as Array<{
      day: string;
      usage: number | null;
    }>;

    const result = presentGridCard({
      generatedAt: "2026-09-03T01:00:00.000+08:00",
      currentMonthKwh: null,
      currentMonthObservedAt: null,
      latestDailyKwh: null,
      latestDailyDate: null,
      previousMonthSummaries: [],
      previousMonthDays: history.flatMap((row) => (row.usage === null ? [] : [{ date: row.day, kwh: String(row.usage) }])),
      account: null,
    });

    expect(result.previousMonth).toBe("2026-08");
    expect(result.previousMonthValue).toBeNull();
    expect(result.previousMonthEstimateKwh).toBe("253.19");
  });

  it("builds month statistics only from confirmed observations", () => {
    const history = capture.states.grid_daily.attributes.daily_history as Array<{
      day: string;
      usage: number | null;
    }>;
    const cells: GridCalendarCell[] = history
      .filter((row) => row.day.startsWith("2026-08"))
      .map((row) => ({
        date: row.day,
        status: row.usage === null ? "pending" : row.usage === 0 ? "provisional" : "confirmed",
        kwh: row.usage === null ? null : String(row.usage),
        sourceUpdatedAt: capture.states.grid_daily.last_updated,
      }));

    const result = buildGridMonthStatistics(cells);
    const confirmed = history.filter((row) => row.day.startsWith("2026-08") && row.usage !== null && row.usage !== 0);
    const expectedTotal = confirmed.reduce((sum, row) => sum + row.usage!, 0);

    expect(result.observedDays).toBe(confirmed.length);
    expect(Number(result.totalKwh)).toBeCloseTo(expectedTotal, 3);
    expect(result.highestDays).toHaveLength(Math.min(3, confirmed.length));
    expect(result.lowestDays.every((row) => Number(row.kwh) > 0)).toBe(true);
    expect(result.excludedDays).toBe(cells.length - confirmed.length);
  });

  // Feeds the monthly bar chart's "月份和电费" sub-label (PLAN_UI_FIX_2.MD
  // §2) for a daily-detail month, the same way a settled monthly summary
  // already carries its own chargeCny straight from grid_monthly.
  it("sums a real charge total only from confirmed days, and reports null (never a fabricated 0) when none carry a charge", () => {
    const withCharges: GridCalendarCell[] = [
      { date: "2026-08-01", status: "confirmed", kwh: "5.0", sourceUpdatedAt: "2026-08-01T20:00:00.000Z", chargeCny: "2.50" },
      { date: "2026-08-02", status: "confirmed", kwh: "3.0", sourceUpdatedAt: "2026-08-02T20:00:00.000Z", chargeCny: "1.50" },
      // Provisional (today, not yet settled) must not contribute to the total.
      { date: "2026-08-03", status: "provisional", kwh: "1.0", sourceUpdatedAt: "2026-08-03T20:00:00.000Z", chargeCny: "0.40" },
      { date: "2026-08-04", status: "pending", kwh: null, sourceUpdatedAt: null },
    ];
    // centsToCnyString/formatScaledInteger strips trailing zeros, same as
    // every other money figure in this codebase (e.g. "4" not "4.00").
    expect(buildGridMonthStatistics(withCharges).totalChargeCny).toBe("4");

    const withoutCharges: GridCalendarCell[] = [
      { date: "2026-08-01", status: "confirmed", kwh: "5.0", sourceUpdatedAt: "2026-08-01T20:00:00.000Z" },
    ];
    expect(buildGridMonthStatistics(withoutCharges).totalChargeCny).toBeNull();
  });
});
