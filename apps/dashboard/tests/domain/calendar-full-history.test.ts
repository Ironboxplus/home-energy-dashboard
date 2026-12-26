import { describe, expect, it } from "vitest";
import { buildFullHistoryShanghaiCalendarWindow, groupCellsByMonth } from "@/domain/calendar";

// The production SQLite accumulates 62 real days spanning 2026-07-01..2026-08-31
// (measured directly against the production database; see PLAN_REFACTOR.MD 1.1).
// HA's own `daily_history` attribute is only a current-calendar-month window, so
// this two-month span cannot be reconstructed from the single-point-in-time
// `tests/fixtures/ha-live-capture.json` REST capture (it holds August only).
// This test therefore builds a synthetic 62-day measurement list to exercise the
// window builder across a real multi-month boundary, including July's genuine
// zero-purchase days.
function julyAugustMeasurements(): Array<{ date: string; valueWh: number; sourceUpdatedAt: string }> {
  const rows: Array<{ date: string; valueWh: number; sourceUpdatedAt: string }> = [];
  for (let day = 1; day <= 31; day += 1) {
    const date = `2026-07-${String(day).padStart(2, "0")}`;
    // 19 of July's 31 days are real zero-purchase days in production.
    const valueWh = day % 3 === 0 ? 0 : 4_000 + day * 10;
    rows.push({ date, valueWh, sourceUpdatedAt: `${date}T20:00:00.000Z` });
  }
  for (let day = 1; day <= 31; day += 1) {
    const date = `2026-08-${String(day).padStart(2, "0")}`;
    rows.push({ date, valueWh: 5_000 + day * 5, sourceUpdatedAt: `${date}T20:00:00.000Z` });
  }
  return rows;
}

describe("full-history Shanghai calendar window (widened from the 30-day truncation)", () => {
  it("spans all 62 real days across a July-to-August boundary instead of truncating to 30", () => {
    const measurements = julyAugustMeasurements();
    expect(measurements).toHaveLength(62);

    const window = buildFullHistoryShanghaiCalendarWindow(measurements, "2026-09-01T08:00:00.000Z", "2026-08-31");

    expect(window.period_type).toBe("full_history");
    expect(window.range_start).toBe("2026-07-01");
    const observedCells = window.cells.filter((cell) => cell.status === "observed");
    expect(observedCells).toHaveLength(62);
    expect(window.cells.find((cell) => cell.date === "2026-07-03")).toMatchObject({ status: "observed", kwh: "0" });
  });

  it("does not fabricate a phantom earlier month when the entity only recently started reporting", () => {
    const window = buildFullHistoryShanghaiCalendarWindow(
      [{ date: "2026-09-01", valueWh: 10_570, sourceUpdatedAt: "2026-09-01T08:20:00.000Z" }],
      "2026-09-01T08:30:00.000Z",
      null,
    );
    expect(window.range_start).toBe("2026-09-01");
    expect(window.cells.every((cell) => !cell.date.startsWith("2026-08"))).toBe(true);
  });

  it("still distinguishes missing from a real observed zero within the widened window", () => {
    const window = buildFullHistoryShanghaiCalendarWindow(
      [
        { date: "2026-07-01", valueWh: 3_000, sourceUpdatedAt: "2026-07-01T20:00:00.000Z" },
        { date: "2026-07-19", valueWh: 0, sourceUpdatedAt: "2026-07-19T20:00:00.000Z" },
      ],
      "2026-07-20T08:00:00.000Z",
      "2026-07-19",
    );
    expect(window.cells.find((cell) => cell.date === "2026-07-19")).toMatchObject({ status: "observed", kwh: "0" });
    expect(window.cells.find((cell) => cell.date === "2026-07-05")).toMatchObject({ status: "missing", kwh: null });
  });
});

// Shared, generic date-to-month bucketing. Kept pure and dependency-free in
// domain/calendar.ts (not the presentation layer, not a per-feature copy) so
// both the scrolling multi-month calendar and unrelated day-stamped features
// (e.g. a multi-day forecast) can reuse the exact same grouping rule. This is
// the canonical cross-package shared contract: exact name and shape.
describe("groupCellsByMonth (shared month-bucketing primitive)", () => {
  it("buckets arbitrary date-keyed cells by their Shanghai calendar month, newest month first", () => {
    const cells = [
      { date: "2026-07-15", tag: "c" },
      { date: "2026-08-31", tag: "a" },
      { date: "2026-08-01", tag: "b" },
    ];
    const groups = groupCellsByMonth(cells);
    expect(groups.map((group) => group.month)).toEqual(["2026-08", "2026-07"]);
    expect(groups[0]).toMatchObject({ month: "2026-08", label: "2026年8月" });
    expect(groups[0]!.cells.map((cell) => cell.tag)).toEqual(["a", "b"]);
    expect(groups[1]!.cells.map((cell) => cell.tag)).toEqual(["c"]);
  });

  it("returns an empty array for an empty input without throwing", () => {
    expect(groupCellsByMonth([])).toEqual([]);
  });

  it("preserves each cell's own shape (works for forecast-day records, not just calendar cells)", () => {
    const groups = groupCellsByMonth([{ date: "2026-09-05", tempHighC: 28, tempLowC: 19 }]);
    expect(groups[0]!.cells[0]).toEqual({ date: "2026-09-05", tempHighC: 28, tempLowC: 19 });
    expect(groups[0]!.label).toBe("2026年9月");
  });
});
