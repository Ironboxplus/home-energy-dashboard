import { daysInShanghaiMonth } from "@/domain/calendar";
import { deriveSettledTariffCentsPerKwh, estimateChargeCents } from "@/domain/grid-charge";
import { centsToCnyString, cnyToCents, kilowattHoursToWh, whToKwhString } from "@/domain/units";

export type GridCalendarStatus = "confirmed" | "provisional" | "pending" | "missing" | "future";

export type GridCalendarCell = {
  date: string;
  status: GridCalendarStatus;
  kwh: string | null;
  sourceUpdatedAt: string | null;
  chargeCny?: string | null;
  chargeQuality?: "ok" | "estimated" | "missing" | null;
};

// The account facts behind the card/dialog's shared primary number. Optional
// the same way DashboardSnapshot["account"] is optional: a household whose
// balance scrape hasn't landed yet (or ever) gets "—", never a fabricated 0.
export type GridAccountInput = {
  balanceCny: string | null;
  historyOweCny: string | null;
  penaltyCny: string | null;
  severity: "normal" | "warning";
} | null;

// chargeCny is what each settled month actually cost. It is read only to
// derive the tariff behind previousMonthEstimateChargeCny — the settled
// months are the sole evidence of what this household is charged per 度, and
// a rate written into the source would silently go stale the day it changes.
export type GridMonthlySummaryInput = { month: string; kwh: string | null; chargeCny?: string | null };

export type GridDailyUsageInput = { date: string; kwh: string };

type GridCardInput = {
  generatedAt: string;
  currentMonthKwh: string | null;
  currentMonthObservedAt: string | null;
  latestDailyKwh: string | null;
  latestDailyDate: string | null;
  // grid_monthly (contracts/dashboard.ts:56-61) — the settled-month ledger,
  // and the authoritative source for the previous-month reading (see
  // presentGridCard's own comment for the one narrow fallback allowed when
  // this has no row yet). Never substitute a sum over grid_daily here: that
  // is a different measure, the two can legitimately disagree, and
  // substituting one for the other would be fabricating a number that
  // happens to look plausible.
  previousMonthSummaries: GridMonthlySummaryInput[];
  // grid_daily — the per-day readings. Feeds previousMonthEstimateKwh ONLY,
  // and only when the whole month is present. It must never reach
  // previousMonthValue: that field is the settled measure, and the two can
  // legitimately disagree (see the comment above).
  previousMonthDays?: GridDailyUsageInput[];
  account: GridAccountInput;
};

export type GridCardPresentation = {
  currentMonth: string;
  previousMonth: string;
  // PLAN_UI_FIX_4 §3: the card's headline — always "余额" paired with
  // account.balance_cny. This does NOT swap wording under a warning severity:
  // an earlier version relabelled this "欠费"/"滞纳金" while still showing
  // balance_cny underneath it, which is the same class of bug PLAN_UI_FIX_3
  // §10 fixed (a label and the number beside it must describe the same
  // quantity — that bug paired a "发电" label with an irradiance ratio). A
  // real positive owe/penalty amount is a different figure from the balance
  // and gets its own label *and* its own number, in the bottom warning line
  // (balanceLineFor) and in AccountBalanceCard — never borrowed here.
  accountPrimaryLabel: string;
  accountPrimaryValue: string | null;
  // Secondary row 2: this month's cumulative usage. Reuses the pre-existing
  // belongsToCurrentMonth logic (the state-grid meter's own monthly counter
  // can lag into a new month by a few days) — "待出" (null) rather than
  // showing a stale month's figure under a "本月" label.
  currentMonthLabel: string;
  currentMonthValue: string | null;
  // Secondary row 3: last month's settled total, labelled with the actual
  // month number so it reads correctly across a year boundary (January's
  // previous month is last December, not "0月").
  previousMonthLabel: string;
  previousMonthValue: string | null;
  // Last month's total summed from grid_daily, for the window where 国网 has
  // not settled the bill yet but every one of that month's days is already
  // collected — the household asked for a figure rather than "待出" there
  // (2026-09-03). Deliberately a *separate* field from previousMonthValue so
  // the two can never be confused at the call site: this one is rendered with
  // an explicit "估算" marker, and it goes null the moment a settled figure
  // exists, so the card never shows two competing numbers for one month.
  previousMonthEstimateKwh: string | null;
  // What that month is expected to cost. This — not the 度 — is the figure
  // actually being estimated: 国网 publishes each day's usage but leaves its
  // charge null until the bill settles, so the total above is a sum of real
  // readings while the money below is usage times an inferred rate. Null
  // whenever the settled months do not imply one consistent tariff, rather
  // than priced at a guess.
  previousMonthEstimateChargeCny: string | null;
  latestDayLabel: string;
  latestDayValue: string | null;
};

export type GridRankedDay = {
  date: string;
  kwh: string;
};

export type GridMonthStatistics = {
  totalKwh: string;
  observedDays: number;
  averageKwh: string;
  highestDays: GridRankedDay[];
  lowestDays: GridRankedDay[];
  excludedDays: number;
  // Null (not "0.00") when not a single cell in the month carries a real
  // charge figure — the monthly bar chart must show "no charge known" rather
  // than a fabricated zero, same rule as every other reading in this file.
  totalChargeCny: string | null;
};

const shanghaiMonthFormatter = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  timeZone: "Asia/Shanghai",
});

function shanghaiMonth(value: string): string {
  const parts = shanghaiMonthFormatter.formatToParts(new Date(value));
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  if (!year || !month) throw new Error("Unable to format Shanghai month");
  return `${year}-${month}`;
}

function monthLabel(month: string): string {
  return `${Number(month.slice(5, 7))}月`;
}

function dayLabel(date: string | null): string {
  if (!date) return "最近一日待出";
  return `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`;
}

// Pure calendar arithmetic on the already-Shanghai "YYYY-MM" string — no
// further timezone conversion needed (China carries no DST, one fixed
// offset), and January's previous month is December of the prior year.
function previousShanghaiMonth(month: string): string {
  const [yearPart, monthPart] = month.split("-");
  const year = Number(yearPart);
  const monthNumber = Number(monthPart);
  return monthNumber === 1 ? `${year - 1}-12` : `${year}-${String(monthNumber - 1).padStart(2, "0")}`;
}

/**
 * Last month's usage summed from its own daily rows — but only when that sum
 * is the whole month, and only as a figure labelled "估算".
 *
 * 国网 settles a month's bill weeks after it ends. Through 2026-09-03 it had
 * published January..July and not August, so the card's "8月用电" row read
 * "待出" while all 31 of August's days were already sitting in grid_daily.
 * The household's instruction was explicit: 没出的话就用历史记录算出来.
 *
 * Two rules keep that from becoming the fabrication the file forbids:
 *
 *  * Completeness. The sum is returned only if the month's distinct dates
 *    cover every one of its calendar days. Dates are deduplicated first, so a
 *    day repeated in the source cannot make up the count for one that is
 *    absent. A partial month is not scaled up to a full one and no missing
 *    day is interpolated — 30 days of August is simply not August.
 *  * Separation. It never returns through previousMonthValue. The caller
 *    renders it under its own "估算" marker, and it is only reached when
 *    there is no settled figure at all, so one month never shows two numbers.
 */
function estimatePreviousMonth(
  month: string,
  days: GridDailyUsageInput[],
  settled: GridMonthlySummaryInput[],
): { kwh: string; chargeCny: string | null } | null {
  const byDate = new Map<string, string>();
  for (const day of days) {
    if (day.date.slice(0, 7) === month) byDate.set(day.date, day.kwh);
  }
  if (byDate.size !== daysInShanghaiMonth(month)) return null;
  let totalWh = 0;
  for (const kwh of byDate.values()) totalWh += kilowattHoursToWh(kwh);

  // The rate this household is actually charged, read off its settled bills.
  // deriveSettledTariffCentsPerKwh needs at least two of them and refuses
  // when they disagree by more than half a fen per 度, so a month priced on a
  // different plan yields null instead of an averaged-together rate.
  const tariff = deriveSettledTariffCentsPerKwh(settled.flatMap((row) => {
    if (row.kwh === null || row.chargeCny === null || row.chargeCny === undefined) return [];
    return [{ usageKwh: Number(row.kwh), chargeCny: Number(row.chargeCny) }];
  }));
  const cents = estimateChargeCents(totalWh, tariff);
  return { kwh: whToKwhString(totalWh), chargeCny: cents === null ? null : centsToCnyString(cents) };
}

// Always "余额" + account.balance_cny — see the GridCardPresentation comment
// on accountPrimaryLabel for why this must not vary with severity.
function accountPrimary(account: GridAccountInput): { label: string; value: string | null } {
  return { label: "余额", value: account?.balanceCny ?? null };
}

export function presentGridCard(input: GridCardInput): GridCardPresentation {
  const currentMonth = shanghaiMonth(input.generatedAt);
  const previousMonth = previousShanghaiMonth(currentMonth);
  const observedMonth = input.currentMonthObservedAt ? shanghaiMonth(input.currentMonthObservedAt) : null;
  const validCurrentValue = input.currentMonthKwh !== null && /^\d+(?:\.\d+)?$/.test(input.currentMonthKwh)
    ? input.currentMonthKwh
    : null;
  const belongsToCurrentMonth = validCurrentValue !== null && observedMonth === currentMonth;
  // The state-grid meter's own monthly counter can still be reading last
  // month's total when the household hasn't yet ticked over — the same input
  // currentMonthValue trusts above, just observed one month earlier than
  // usual. This is the meter's own monthly figure, not a different measure
  // like summing grid_daily, so trusting it here is not the fabrication
  // PLAN_UI_FIX_4 §3 forbids for previous-month usage.
  const belongsToPreviousMonth = validCurrentValue !== null && observedMonth === previousMonth;
  const previousMonthRow = input.previousMonthSummaries.find((row) => row.month === previousMonth) ?? null;
  const previousMonthValue = previousMonthRow?.kwh ?? (belongsToPreviousMonth ? validCurrentValue : null);
  const previousMonthEstimate = previousMonthValue !== null
    ? null
    : estimatePreviousMonth(previousMonth, input.previousMonthDays ?? [], input.previousMonthSummaries);
  const account = accountPrimary(input.account);

  return {
    currentMonth,
    previousMonth,
    accountPrimaryLabel: account.label,
    accountPrimaryValue: account.value,
    currentMonthLabel: "本月用电",
    currentMonthValue: belongsToCurrentMonth ? validCurrentValue : null,
    previousMonthLabel: `${monthLabel(previousMonth)}用电`,
    // Two tiers, in priority order:
    // 1. The settled grid_monthly row — authoritative (it also carries the
    //    real charge, once billed), used whenever it exists.
    // 2. Failing that, the meter's own monthly counter IF it is still on
    //    last month's total (belongsToPreviousMonth, above) — available
    //    earlier than settlement, and still the grid's own monthly figure.
    // Any other case (the meter itself is stalled further back than last
    // month) stays null/"待出" rather than presenting an even-older reading
    // as though it were last month's.
    previousMonthValue,
    // Third tier, and only ever a fallback for the two above: a complete
    // month summed from grid_daily, priced with the settled months' tariff.
    // See estimatePreviousMonth for why it cannot quietly become tier 1.
    previousMonthEstimateKwh: previousMonthEstimate?.kwh ?? null,
    previousMonthEstimateChargeCny: previousMonthEstimate?.chargeCny ?? null,
    latestDayLabel: dayLabel(input.latestDailyDate),
    latestDayValue: input.latestDailyKwh,
  };
}

export type GridCardStat = { label: string; value: string; note?: string };

/**
 * The 国家用电 home card's three-cell stat strip (latest day / 本月 / last
 * month), in that order. The strip has three equal columns (~85 px each on a
 * 320 px phone), so the labels are the short forms: the date alone for the
 * latest day (the card is already titled 国家用电 and every value ends in 度),
 * 本月, and the month number alone for last month. The long labels on
 * GridCardPresentation stay for any other consumer.
 *
 * "待出", never a fabricated 0, whenever a figure is not out yet. Last month
 * has one extra state: the bill is unsettled but every day is already in
 * grid_daily, so the 度 is a sum of real readings and is printed plainly; only
 * the money is inferred, so only the money carries "约", on the `note` line,
 * and only when an estimate exists.
 */
export function gridCardStats(grid: GridCardPresentation): GridCardStat[] {
  const settled = grid.previousMonthValue !== null;
  const estimated = !settled && grid.previousMonthEstimateKwh !== null;
  return [
    { label: grid.latestDayValue === null ? "最近一日" : grid.latestDayLabel, value: grid.latestDayValue === null ? "待出" : `${grid.latestDayValue}度` },
    { label: "本月", value: grid.currentMonthValue === null ? "待出" : `${grid.currentMonthValue}度` },
    {
      label: grid.previousMonthLabel.replace(/用电$/, ""),
      value: settled ? `${grid.previousMonthValue}度` : estimated ? `${grid.previousMonthEstimateKwh}度` : "待出",
      note: estimated && grid.previousMonthEstimateChargeCny !== null ? `约${grid.previousMonthEstimateChargeCny}元` : undefined,
    },
  ];
}

export function buildGridMonthStatistics(cells: GridCalendarCell[]): GridMonthStatistics {
  const included = cells.flatMap((cell) => {
    if (cell.status !== "confirmed" || cell.kwh === null) return [];
    return [{ date: cell.date, valueWh: kilowattHoursToWh(cell.kwh) }];
  });
  const totalWh = included.reduce((sum, cell) => sum + cell.valueWh, 0);
  const averageWh = included.length === 0 ? 0 : Math.round(totalWh / included.length);
  const ranked = [...included].sort((left, right) => right.valueWh - left.valueWh || left.date.localeCompare(right.date));
  const toRankedDay = (cell: (typeof included)[number]): GridRankedDay => ({ date: cell.date, kwh: whToKwhString(cell.valueWh) });

  const includedCharges = cells.flatMap((cell) => {
    if (cell.status !== "confirmed" || cell.chargeCny === null || cell.chargeCny === undefined) return [];
    return [cnyToCents(cell.chargeCny)];
  });
  const totalChargeCny = includedCharges.length === 0 ? null : centsToCnyString(includedCharges.reduce((sum, cents) => sum + cents, 0));

  return {
    totalKwh: whToKwhString(totalWh),
    observedDays: included.length,
    averageKwh: whToKwhString(averageWh),
    highestDays: ranked.slice(0, 3).map(toRankedDay),
    lowestDays: [...ranked].reverse().slice(0, 3).map(toRankedDay),
    excludedDays: cells.length - included.length,
    totalChargeCny,
  };
}
