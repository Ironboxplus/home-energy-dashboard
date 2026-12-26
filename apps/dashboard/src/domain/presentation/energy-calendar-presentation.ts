import { daysInShanghaiMonth, statusForUnmeasuredDay } from "@/domain/calendar";
import { shanghaiDateForInstant } from "@/domain/time";
import type { GridCalendarCell } from "@/domain/presentation/grid-presentation";
export { deriveSettledTariffCentsPerKwh, estimateDailyCharge } from "@/domain/grid-charge";

export type EnergyCalendarRow = {
  date: string;
  kwh: string;
  chargeCny?: string | null;
  chargeQuality?: "ok" | "estimated" | "missing" | null;
  sourceUpdatedAt: string;
};

type BuildEnergyMonthCalendarInput = {
  rows: EnergyCalendarRow[];
  generatedAt: string;
  completeThrough: string | null;
  todayIsProvisional: boolean;
};

// Builds the full day-grid for one arbitrary calendar `month`, given only the
// rows that belong to it. Shared by the single-month calendar below and by
// the continuous multi-month scrolling timeline in multi-month-calendar.ts,
// so the observed/provisional/pending/missing/future rules only exist once.
//
// Days with no row are classified by statusForUnmeasuredDay in
// domain/calendar.ts — the same function the contract-level calendar window
// uses, rather than a copy kept in step by comment. See its docstring for why
// `earliestMeasurementDate` spans the whole series and not just this month.
export function buildMonthCells(
  month: string,
  rowsForMonth: EnergyCalendarRow[],
  today: string,
  completeThrough: string | null,
  todayIsProvisional: boolean,
  earliestMeasurementDate: string | null,
): GridCalendarCell[] {
  const complete = completeThrough;
  const byDate = new Map(rowsForMonth.map((row) => [row.date, row]));
  return Array.from({ length: daysInShanghaiMonth(month) }, (_, index): GridCalendarCell => {
    const date = `${month}-${String(index + 1).padStart(2, "0")}`;
    const row = byDate.get(date);
    if (row) {
      if (date > today) return { date, kwh: null, status: "future", sourceUpdatedAt: null, chargeCny: null, chargeQuality: "missing" };
      const refreshedAfterDay = shanghaiDateForInstant(new Date(row.sourceUpdatedAt)) > date;
      const confirmed = (complete !== null && date <= complete) || refreshedAfterDay || (date < today && row.kwh !== "0");
      const status = todayIsProvisional && date === today ? "provisional" : confirmed ? "confirmed" : "provisional";
      return { date, kwh: row.kwh, status, sourceUpdatedAt: row.sourceUpdatedAt, chargeCny: row.chargeCny ?? null, chargeQuality: row.chargeQuality ?? "missing" };
    }
    return {
      date,
      kwh: null,
      status: statusForUnmeasuredDay(date, today, complete, earliestMeasurementDate),
      sourceUpdatedAt: null,
      chargeCny: null,
      chargeQuality: "missing",
    };
  });
}

export function buildEnergyMonthCalendar(input: BuildEnergyMonthCalendarInput): { month: string; cells: GridCalendarCell[] } {
  const ordered = [...input.rows].sort((left, right) => left.date.localeCompare(right.date));
  const today = shanghaiDateForInstant(new Date(input.generatedAt));
  const currentMonth = today.slice(0, 7);
  const hasCurrentMonthData = ordered.some((row) => row.date.startsWith(currentMonth));
  const month = hasCurrentMonthData ? currentMonth : ordered.at(-1)?.date.slice(0, 7) ?? currentMonth;
  const rowsForMonth = ordered.filter((row) => row.date.startsWith(month));
  return { month, cells: buildMonthCells(month, rowsForMonth, today, input.completeThrough, input.todayIsProvisional, ordered.at(0)?.date ?? null) };
}
