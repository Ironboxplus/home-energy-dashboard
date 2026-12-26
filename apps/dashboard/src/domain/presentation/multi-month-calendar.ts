import { daysInShanghaiMonth, groupCellsByMonth, shanghaiMonthLabel } from "@/domain/calendar";
import { shanghaiDateForInstant } from "@/domain/time";
import { buildMonthCells, type EnergyCalendarRow } from "@/domain/presentation/energy-calendar-presentation";
import { buildGridMonthStatistics, type GridCalendarCell } from "@/domain/presentation/grid-presentation";

export type MonthlySummaryInput = { month: string; kwh: string | null; chargeCny: string | null };

// Recent months get a full daily calendar; earlier settled months (where
// only grid_monthly aggregates exist, before daily collection began) get a
// compact totals block. Both kinds share one continuous, newest-first
// timeline so the UI is a single vertical scroll with no month-flipping
// pagination control.
export type MonthTimelineDailyBlock = {
  kind: "daily";
  month: string;
  label: string;
  cells: GridCalendarCell[];
  totalKwh: string;
  observedDays: number;
  // Null when neither the month's own cells nor a settled monthly bill for it
  // carry a real charge figure (never a fabricated "0.00") — feeds the monthly
  // bar chart's charge label so daily-detail months and settled
  // monthly-summary months (which carry their own chargeCny already) show the
  // same kind of number. See monthChargeCny for which of the two wins.
  totalChargeCny: string | null;
  // Set only on the single globally-earliest month across the whole
  // timeline (daily or summary), and only when that month is itself a daily
  // block (i.e. there is no earlier settled monthly summary). This is what
  // lets the inverter calendar say "自 2026-09 起统计" instead of letting an
  // absent August read as zero generation.
  sinceLabel: string | null;
  // True for a month that exists in the rendered timeline only to keep the
  // month sequence contiguous — a caller-requested `monthRange` entry (see
  // buildMonthlyTimeline) or a gap between two requested/known months — and
  // carries neither a daily row nor a monthly summary of its own. There is
  // zero evidence, not even a settled monthly total, that anything was ever
  // recorded before this month, so every "missing" cell in it reads as
  // 未接入 (not_connected) in dayCellDisplayStatus rather than 数据缺失.
  // PLAN_UI_FIX_2.MD §4: the inverter calendar asks for the same
  // daily-detail months the grid calendar has, so a month the inverter
  // genuinely has no data for still renders honestly instead of vanishing.
  isBeforeFirstKnownMonth: boolean;
};

export type MonthTimelineSummaryBlock = {
  kind: "summary";
  month: string;
  label: string;
  totalKwh: string | null;
  chargeCny: string | null;
};

export type MonthTimelineBlock = MonthTimelineDailyBlock | MonthTimelineSummaryBlock;

function nextMonthKey(month: string): string {
  const year = Number(month.slice(0, 4));
  const monthIndex = Number(month.slice(5, 7)) - 1;
  const [nextYear, nextIndex] = monthIndex === 11 ? [year + 1, 0] : [year, monthIndex + 1];
  return `${nextYear}-${String(nextIndex + 1).padStart(2, "0")}`;
}

// Every month from `start` to `end` inclusive. A single react-day-picker
// instance renders one unbroken run of consecutive months (numberOfMonths
// simply counts forward from the first one — see useCalendar.js's
// getDisplayMonths), so the caller building that one continuous grid must
// never hand it a month sequence with a hole in it.
function monthsBetween(start: string, end: string): string[] {
  const months: string[] = [];
  for (let cursor = start; cursor <= end; cursor = nextMonthKey(cursor)) months.push(cursor);
  return months;
}

/**
 * The charge to print beside a daily month's total.
 *
 * A month's own day cells are always preferred — they are the finer-grained
 * truth and they are what opening the month shows. But 国网 does not bill this
 * account daily for every period: July 2026's rows all carry a null charge
 * (collected before the charge adapter existed, and HA's daily_history window
 * has since rolled past July, so they can never be backfilled), while the
 * settled monthly bill for that exact month is known. Falling back to it
 * reports a real figure instead of "—" for a month whose cost is not in doubt.
 *
 * Only when the day cells cover the whole month: the bill spans a full month,
 * so pairing it with a partial month's 度 would imply an absurd unit price.
 */
function monthChargeCny(month: string, dailyChargeCny: string | null, observedDays: number, summary: MonthlySummaryInput | null): string | null {
  if (dailyChargeCny !== null) return dailyChargeCny;
  if (!summary || observedDays < daysInShanghaiMonth(month)) return null;
  return summary.chargeCny;
}

export function buildMonthlyTimeline(input: {
  dailyRows: EnergyCalendarRow[];
  monthlySummaries?: MonthlySummaryInput[];
  generatedAt: string;
  completeThrough: string | null;
  todayIsProvisional?: boolean;
  // Extra months to guarantee appear in the rendered timeline even when this
  // domain has neither a daily row nor a monthly summary for them. Excluded
  // from the "earliest known month" calculation below, so a forced month
  // never itself becomes the since-label month — that would misreport where
  // real data starts.
  monthRange?: string[];
}): MonthTimelineBlock[] {
  const today = shanghaiDateForInstant(new Date(input.generatedAt));
  const dailyByMonth = new Map(groupCellsByMonth(input.dailyRows).map((group) => [group.month, group.cells]));
  const summaries = input.monthlySummaries ?? [];
  const knownMonths = new Set<string>([...dailyByMonth.keys(), ...summaries.map((row) => row.month)]);
  const firstKnownMonth = [...knownMonths].sort((left, right) => left.localeCompare(right))[0] ?? null;
  // Earliest date across the whole series, not per month: days before the very
  // first observation are missing, not pending. See buildMonthCells.
  const earliestMeasurementDate = input.dailyRows.reduce<string | null>(
    (earliest, row) => (earliest === null || row.date < earliest ? row.date : earliest),
    null,
  );

  const requestedMonths = [...new Set<string>([...knownMonths, ...(input.monthRange ?? [])])].sort((left, right) => left.localeCompare(right));
  const months = requestedMonths.length > 0 ? monthsBetween(requestedMonths[0]!, requestedMonths.at(-1)!) : [];

  const blocks: MonthTimelineBlock[] = [];
  for (const month of months) {
    const dailyRowsForMonth = dailyByMonth.get(month) ?? null;
    const summary = summaries.find((row) => row.month === month) ?? null;
    if (dailyRowsForMonth || !summary) {
      const cells = buildMonthCells(month, dailyRowsForMonth ?? [], today, input.completeThrough, input.todayIsProvisional ?? false, earliestMeasurementDate);
      const statistics = buildGridMonthStatistics(cells);
      blocks.push({
        kind: "daily",
        month,
        label: shanghaiMonthLabel(month),
        cells,
        totalKwh: statistics.totalKwh,
        observedDays: statistics.observedDays,
        totalChargeCny: monthChargeCny(month, statistics.totalChargeCny, statistics.observedDays, summary),
        sinceLabel: month === firstKnownMonth ? `自 ${month} 起统计` : null,
        isBeforeFirstKnownMonth: firstKnownMonth !== null && month < firstKnownMonth,
      });
    } else {
      blocks.push({ kind: "summary", month, label: shanghaiMonthLabel(month), totalKwh: summary.kwh, chargeCny: summary.chargeCny });
    }
  }
  return blocks.sort((left, right) => right.month.localeCompare(left.month));
}

// How many months open with their day grid showing. Everything older stays
// collapsed to a single divider row carrying that month's totals, and can be
// opened by tapping it.
//
// The grid meter exposes seven settled monthly totals but only about two
// months of daily history, so before this the calendar rendered five month
// headings with nothing under them (their day cells collapse to zero height)
// and read as "my data is gone" — the totals were known the whole time and
// were only ever drawn in the bar chart above. Collapsing by default also
// keeps the continuous scroll short enough to be scrollable rather than a
// wall, on a phone, for a reader who is not going to hunt.
export const DEFAULT_EXPANDED_MONTH_COUNT = 2;

/**
 * The months that open expanded: the most recent ones that actually have
 * observed days. A month with a monthly total but no daily rows, or a month
 * whose every cell is 未接入, has nothing to show when opened, so it never
 * consumes one of the slots — otherwise a single empty leading month could
 * push both months that do have data closed.
 *
 * `timeline` is newest-first (buildMonthlyTimeline sorts it), so this is a
 * plain take-the-first-N over the blocks that qualify.
 */
export function defaultExpandedMonths(timeline: readonly MonthTimelineBlock[], limit: number = DEFAULT_EXPANDED_MONTH_COUNT): string[] {
  return timeline
    .filter((block): block is MonthTimelineDailyBlock => block.kind === "daily" && block.observedDays > 0)
    .slice(0, limit)
    .map((block) => block.month);
}

/**
 * The single month that must always show its day grid and can never be
 * collapsed (PLAN_UI_FIX_3 §8: "近1个月的数据都设置成无法折叠"). Defined as the
 * newest month in the timeline that is a daily block with at least one real
 * observed day — the same qualifying test `defaultExpandedMonths` already
 * uses for its first slot, just capped at one instead of `limit`. Returns
 * null when nothing qualifies (an all-summary timeline, or every daily block
 * still has zero observed days): there is no "current month" to pin yet.
 *
 * `timeline` is newest-first (buildMonthlyTimeline sorts it), so this is a
 * plain first-match, not a scan for a maximum.
 */
export function pinnedExpandedMonth(timeline: readonly MonthTimelineBlock[]): string | null {
  return timeline.find((block): block is MonthTimelineDailyBlock => block.kind === "daily" && block.observedDays > 0)?.month ?? null;
}

/**
 * Whether a month can be opened at all. Any daily block can: even one with
 * zero observed days has real day cells behind it, and those cells are the
 * only place the difference between 未接入 and 数据缺失 is visible. Collapsing
 * such a month by default is a decision about noise; making it unopenable
 * would be deleting the answer to "so was anything recorded that month?".
 *
 * A summary block genuinely cannot: upstream never supplied daily detail for
 * a settled month, so there is nothing behind the total on its row.
 */
export function monthIsExpandable(block: MonthTimelineBlock): boolean {
  return block.kind === "daily";
}

export type DayCellDisplayStatus = GridCalendarCell["status"] | "not_connected";

// A day cell's raw domain status only knows "missing" (no row, and the day
// is not in the future/not-yet-pending). That single status covers several
// different real-world situations: a genuine sync gap after the entity was
// already reporting (a real fault — 数据缺失), a calendar day that predates
// the entity/collection existing at all within its own earliest block
// (未接入), or a whole month rendered purely to keep the timeline contiguous
// with no evidence of any kind for it (also 未接入 — see
// isBeforeFirstKnownMonth). We can tell these apart without fabricating any
// data.
export function dayCellDisplayStatus(block: MonthTimelineDailyBlock, cell: GridCalendarCell): DayCellDisplayStatus {
  if (cell.status !== "missing") return cell.status;
  if (block.isBeforeFirstKnownMonth) return "not_connected";
  if (block.sinceLabel === null) return cell.status;
  const firstObserved = block.cells.find((candidate) => candidate.status === "confirmed" || candidate.status === "provisional")?.date;
  if (!firstObserved || cell.date >= firstObserved) return cell.status;
  return "not_connected";
}
