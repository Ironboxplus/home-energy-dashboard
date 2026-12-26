import { addShanghaiDays, assertShanghaiDate, shanghaiDateForInstant } from "@/domain/time";
import { whToKwhString } from "@/domain/units";

export type CalendarStatus = "observed" | "pending" | "missing" | "future";
export type CalendarMeasurement = {
  date: string;
  valueWh: number;
  sourceUpdatedAt: string;
};

export type DailyCalendarWindow = {
  period_type: "rolling_30_days" | "full_history" | "explicit";
  time_zone: "Asia/Shanghai";
  range_start: string;
  range_end: string;
  complete_through: string | null;
  cells: Array<{
    date: string;
    status: CalendarStatus;
    kwh: string | null;
    source_updated_at: string | null;
  }>;
};

function daysBetweenInclusive(start: string, end: string): string[] {
  const cursor = new Date(`${assertShanghaiDate(start)}T00:00:00.000Z`);
  const endDate = assertShanghaiDate(end);
  const result: string[] = [];
  while (cursor.toISOString().slice(0, 10) <= endDate) {
    result.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return result;
}

/**
 * Classifies a calendar day that carries no measurement. This is the single
 * definition of the rule, shared with the presentation-layer month grid in
 * domain/presentation/energy-calendar-presentation.ts — the two used to hold
 * mirrored copies kept in step only by a comment saying so.
 *
 * `earliestMeasurementDate` is the earliest date across the *whole* series,
 * not just the range being rendered: a date strictly before the first date
 * this subject was ever observed on can never retroactively gain a value, so
 * it must read as missing rather than as a "pending" day still awaiting its
 * next collection cycle. It is passed in because a single month's (or
 * window's) rows cannot tell you where the series began.
 *
 * Callers map the result into their own cell shape; only the status decision
 * is shared, because the two cell shapes are genuinely different (the
 * contract window uses snake_case + "observed", the presentation grid uses
 * camelCase + a confirmed/provisional split for days that do have a row).
 */
export function statusForUnmeasuredDay(
  date: string,
  today: string,
  completeThrough: string | null,
  earliestMeasurementDate: string | null,
): "future" | "pending" | "missing" {
  if (date > today) return "future";
  if (earliestMeasurementDate !== null && date < earliestMeasurementDate) return "missing";
  if (completeThrough === null || date > completeThrough) return "pending";
  return "missing";
}

export function buildCalendarWindow(
  measurements: CalendarMeasurement[],
  rangeStart: string,
  rangeEnd: string,
  now: Date | string,
  completeThrough: string | null,
): DailyCalendarWindow {
  const start = assertShanghaiDate(rangeStart);
  const end = assertShanghaiDate(rangeEnd);
  if (start > end) throw new Error("Calendar range start must not be after range end");
  const today = shanghaiDateForInstant(new Date(now));
  const complete = completeThrough === null ? null : assertShanghaiDate(completeThrough);
  const byDate = new Map<string, CalendarMeasurement>();
  for (const measurement of measurements) {
    const date = assertShanghaiDate(measurement.date);
    if (!Number.isSafeInteger(measurement.valueWh)) throw new Error("Calendar measurement must contain an integer Wh value");
    const prior = byDate.get(date);
    if (!prior || prior.sourceUpdatedAt <= measurement.sourceUpdatedAt) byDate.set(date, measurement);
  }
  const earliestMeasurementDate = [...byDate.keys()].sort().at(0) ?? null;
  return {
    period_type: "explicit",
    time_zone: "Asia/Shanghai",
    range_start: start,
    range_end: end,
    complete_through: complete,
    cells: daysBetweenInclusive(start, end).map((date) => {
      const measurement = byDate.get(date);
      if (measurement) return { date, status: "observed" as const, kwh: whToKwhString(measurement.valueWh), source_updated_at: measurement.sourceUpdatedAt };
      return { date, status: statusForUnmeasuredDay(date, today, complete, earliestMeasurementDate), kwh: null, source_updated_at: null };
    }),
  };
}

export function buildRollingShanghaiCalendarWindow(
  measurements: CalendarMeasurement[],
  now: Date | string,
  completeThrough: string | null,
): DailyCalendarWindow {
  const end = shanghaiDateForInstant(new Date(now));
  const window = buildCalendarWindow(measurements, addShanghaiDays(end, -29), end, now, completeThrough);
  return { ...window, period_type: "rolling_30_days" };
}

// The dashboard's own SQLite is the only long-term store for daily history
// (HA's `daily_history` attribute is only a current-calendar-month window).
// Widening from a fixed 30-day lookback to the full accumulated history is
// therefore safe and correct: it never invents dates, it just stops
// silently dropping real rows the database already has. Range start is
// pinned to the first day of the month containing the earliest measurement
// so an entity that only recently started reporting does not grow a phantom
// all-missing month before it existed.
export function buildFullHistoryShanghaiCalendarWindow(
  measurements: CalendarMeasurement[],
  now: Date | string,
  completeThrough: string | null,
): DailyCalendarWindow {
  const end = shanghaiDateForInstant(new Date(now));
  if (measurements.length === 0) {
    return { ...buildCalendarWindow([], end, end, now, completeThrough), period_type: "full_history" };
  }
  const earliestDate = measurements
    .map((measurement) => assertShanghaiDate(measurement.date))
    .sort((left, right) => left.localeCompare(right))[0]!;
  const start = `${earliestDate.slice(0, 7)}-01`;
  const window = buildCalendarWindow(measurements, start, end, now, completeThrough);
  return { ...window, period_type: "full_history" };
}

/**
 * How many calendar days a "YYYY-MM" month has. Pure arithmetic on the
 * already-Shanghai month string: day 0 of the *next* month is the last day of
 * this one, and China carries one fixed offset with no DST, so no conversion
 * is involved. Shared because three surfaces need a month's real length —
 * the single-month grid, the scrolling timeline's "is this month complete"
 * test, and grid-presentation's unsettled-month estimate — and a February
 * that is 31 days long in one of them and 28 in another is exactly the drift
 * this file's other shared primitives exist to prevent.
 */
export function daysInShanghaiMonth(month: string): number {
  return new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
}

export type MonthGroup<T> = { month: string; label: string; cells: T[] };

/**
 * The "YYYY年M月" month heading used by every multi-month calendar surface.
 * Exported because the scrolling timeline needs the same label for months
 * that have only a monthly summary and therefore never pass through
 * groupCellsByMonth. Distinct from grid-presentation.ts's own monthLabel,
 * which is deliberately the shorter "M月" card form.
 */
export function shanghaiMonthLabel(month: string): string {
  return `${month.slice(0, 4)}年${Number(month.slice(5, 7))}月`;
}

// Generic, dependency-free date-to-month bucketing — the one shared grouping
// primitive for every feature that needs to split day-stamped records into
// calendar months (the grid/inverter multi-month scrolling timeline, and any
// other day-keyed series). Canonical shared contract: exact name, exact
// shape — do not fork or rename.
/** Groups date-bearing cells into descending calendar months (newest first) in Asia/Shanghai. */
export function groupCellsByMonth<T extends { date: string }>(cells: readonly T[]): MonthGroup<T>[] {
  const byMonth = new Map<string, T[]>();
  for (const cell of cells) {
    const month = assertShanghaiDate(cell.date).slice(0, 7);
    const list = byMonth.get(month);
    if (list) list.push(cell);
    else byMonth.set(month, [cell]);
  }
  return [...byMonth.entries()]
    .sort((left, right) => right[0].localeCompare(left[0]))
    .map(([month, monthCells]) => ({ month, label: shanghaiMonthLabel(month), cells: monthCells }));
}
