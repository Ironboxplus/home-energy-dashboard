import { describe, expect, it } from "vitest";
import { gridCardStats, presentGridCard } from "@/domain/presentation/grid-presentation";

// PLAN_UI_FIX_4 §3: the card/dialog's shared primary number is now the
// account balance, with the previous-month secondary row sourced strictly
// from grid_monthly (never summed from grid_daily — the two are different
// measures and can legitimately disagree). These tests cover the pieces that
// changed: previous-month derivation (including the year rollover), missing
// data reading "待出" rather than a fabricated 0, and a missing account
// rendering "—" rather than 0.
describe("presentGridCard", () => {
  const baseInput = {
    generatedAt: "2026-09-15T00:00:00.000+08:00",
    currentMonthKwh: null,
    currentMonthObservedAt: null,
    latestDailyKwh: null,
    latestDailyDate: null,
    previousMonthSummaries: [],
    account: null,
  };

  it("derives the previous month within a year", () => {
    const result = presentGridCard(baseInput);
    expect(result.currentMonth).toBe("2026-09");
    expect(result.previousMonth).toBe("2026-08");
    expect(result.previousMonthLabel).toBe("8月用电");
  });

  it("derives the previous month across a year boundary — January's previous month is last December", () => {
    const result = presentGridCard({ ...baseInput, generatedAt: "2026-01-05T00:30:00.000+08:00" });
    expect(result.currentMonth).toBe("2026-01");
    expect(result.previousMonth).toBe("2025-12");
    expect(result.previousMonthLabel).toBe("12月用电");
  });

  it("reads the previous month's usage from grid_monthly, not by summing grid_daily", () => {
    const result = presentGridCard({
      ...baseInput,
      previousMonthSummaries: [
        { month: "2026-07", kwh: "111.1" },
        { month: "2026-08", kwh: "222.2" },
      ],
    });
    expect(result.previousMonthValue).toBe("222.2");
  });

  it("reports the previous month as 待出 (null), never a fabricated 0, when grid_monthly has no matching row", () => {
    const result = presentGridCard({ ...baseInput, previousMonthSummaries: [{ month: "2026-07", kwh: "111.1" }] });
    expect(result.previousMonthValue).toBeNull();
  });

  it("reports the previous month as 待出 (null) when grid_monthly has the month but no kwh yet", () => {
    const result = presentGridCard({ ...baseInput, previousMonthSummaries: [{ month: "2026-08", kwh: null }] });
    expect(result.previousMonthValue).toBeNull();
  });

  // Two-tier fallback: grid_monthly (settled, authoritative) first, then the
  // state-grid meter's own monthly counter IF it is still reading last
  // month's total — a real, currently-displayed figure (the household's own
  // "9月数据待出" report was them looking at exactly this number under a
  // "本月" label; PLAN_UI_FIX_4 §3 only forbids substituting a *different*
  // measure like a grid_daily sum, not the meter's own monthly value read a
  // month earlier than usual).
  it("falls back to the meter's own monthly counter when grid_monthly has no settled row yet and the meter is still reading last month's total", () => {
    const result = presentGridCard({
      ...baseInput,
      currentMonthKwh: "56.7",
      currentMonthObservedAt: "2026-08-20T10:00:00.000+08:00",
      previousMonthSummaries: [],
    });
    expect(result.previousMonthValue).toBe("56.7");
    // The same lagging reading must not also masquerade as *this* month's
    // usage — it belongs to exactly one of the two rows, never both.
    expect(result.currentMonthValue).toBeNull();
  });

  it("prefers the settled grid_monthly row over the meter's own counter when both are available", () => {
    const result = presentGridCard({
      ...baseInput,
      currentMonthKwh: "56.7",
      currentMonthObservedAt: "2026-08-20T10:00:00.000+08:00",
      previousMonthSummaries: [{ month: "2026-08", kwh: "58.1" }],
    });
    expect(result.previousMonthValue).toBe("58.1");
  });

  it("does not fall back to the meter's counter when it is reading this month's total, not last month's", () => {
    const result = presentGridCard({
      ...baseInput,
      currentMonthKwh: "12.3",
      currentMonthObservedAt: "2026-09-10T10:00:00.000+08:00",
      previousMonthSummaries: [],
    });
    expect(result.previousMonthValue).toBeNull();
    expect(result.currentMonthValue).toBe("12.3");
  });

  it("does not fall back to a reading older than last month, never presenting a stale figure as last month's", () => {
    const result = presentGridCard({
      ...baseInput,
      currentMonthKwh: "1.0",
      currentMonthObservedAt: "2026-06-15T10:00:00.000+08:00",
      previousMonthSummaries: [],
    });
    expect(result.previousMonthValue).toBeNull();
    expect(result.currentMonthValue).toBeNull();
  });

  it("reports this month's usage when the observed reading belongs to the current month", () => {
    const result = presentGridCard({
      ...baseInput,
      currentMonthKwh: "88.8",
      currentMonthObservedAt: "2026-09-14T10:00:00.000+08:00",
    });
    expect(result.currentMonthLabel).toBe("本月用电");
    expect(result.currentMonthValue).toBe("88.8");
  });

  it("reports this month's usage as 待出 (null), never the stale figure, when the observed reading still belongs to a prior month", () => {
    const result = presentGridCard({
      ...baseInput,
      currentMonthKwh: "77.7",
      currentMonthObservedAt: "2026-08-30T10:00:00.000+08:00",
    });
    expect(result.currentMonthValue).toBeNull();
  });

  // 2026-09-03, at the household's request: "国网没有公布但是我们有全部数据就
  // 估算一下". This does NOT relax the rule at the top of this file. The
  // grid_daily sum still never fills previousMonthValue — it lands in a field
  // of its own, is rendered under its own "估算" marker so it is never read as
  // the bill, and vanishes the moment a real settled figure arrives.
  const daysOf = (month: string, count: number, kwh = "8.0") =>
    Array.from({ length: count }, (_, index) => ({
      date: `${month}-${String(index + 1).padStart(2, "0")}`,
      kwh,
    }));

  it("estimates the unsettled previous month by summing its grid_daily days", () => {
    const result = presentGridCard({ ...baseInput, previousMonthDays: daysOf("2026-08", 31) });
    expect(result.previousMonthEstimateKwh).toBe("248");
    // The settled row stays empty: the estimate never impersonates it.
    expect(result.previousMonthValue).toBeNull();
  });

  it("refuses to estimate a month with a day missing — a partial sum would read as the whole month", () => {
    const result = presentGridCard({ ...baseInput, previousMonthDays: daysOf("2026-08", 30) });
    expect(result.previousMonthEstimateKwh).toBeNull();
  });

  it("counts distinct calendar days, so a duplicated day cannot stand in for a missing one", () => {
    const result = presentGridCard({
      ...baseInput,
      previousMonthDays: [...daysOf("2026-08", 30), { date: "2026-08-30", kwh: "8.0" }],
    });
    expect(result.previousMonthEstimateKwh).toBeNull();
  });

  it("counts only days inside the previous month, ignoring the days either side of it", () => {
    const result = presentGridCard({
      ...baseInput,
      previousMonthDays: [
        ...daysOf("2026-08", 31),
        { date: "2026-07-31", kwh: "99.0" },
        { date: "2026-09-01", kwh: "99.0" },
      ],
    });
    expect(result.previousMonthEstimateKwh).toBe("248");
  });

  it("uses the month's real length — February is 28 days in 2026, not 31", () => {
    const result = presentGridCard({
      ...baseInput,
      generatedAt: "2026-03-05T00:00:00.000+08:00",
      previousMonthDays: daysOf("2026-02", 28),
    });
    expect(result.previousMonth).toBe("2026-02");
    expect(result.previousMonthEstimateKwh).toBe("224");
  });

  it("estimates across the year boundary, from last December's days", () => {
    const result = presentGridCard({
      ...baseInput,
      generatedAt: "2026-01-05T00:30:00.000+08:00",
      previousMonthDays: daysOf("2025-12", 31),
    });
    expect(result.previousMonthEstimateKwh).toBe("248");
  });

  it("stops estimating once the settled figure exists — one number on the row, never two", () => {
    const result = presentGridCard({
      ...baseInput,
      previousMonthSummaries: [{ month: "2026-08", kwh: "253.0" }],
      previousMonthDays: daysOf("2026-08", 31),
    });
    expect(result.previousMonthValue).toBe("253.0");
    expect(result.previousMonthEstimateKwh).toBeNull();
  });

  it("does not estimate when the meter's own lagging counter already supplies last month's figure", () => {
    const result = presentGridCard({
      ...baseInput,
      currentMonthKwh: "56.7",
      currentMonthObservedAt: "2026-08-20T10:00:00.000+08:00",
      previousMonthDays: daysOf("2026-08", 31),
    });
    expect(result.previousMonthValue).toBe("56.7");
    expect(result.previousMonthEstimateKwh).toBeNull();
  });

  it("estimates nothing at all when no daily rows were supplied", () => {
    const result = presentGridCard(baseInput);
    expect(result.previousMonthEstimateKwh).toBeNull();
    expect(result.previousMonthEstimateChargeCny).toBeNull();
  });

  // The money is the part that is genuinely estimated. 国网 publishes each
  // day's 度 but leaves that day's charge null (all 31 of August 2026's rows
  // carry charge: null), so the month's cost has to come from the tariff the
  // already-settled months imply — never from a hard-coded rate.
  //
  // Synthetic tariffs throughout: this household's real charges are financial
  // figures and do not belong in a tracked file.
  const settled = (rate: number) => [
    { month: "2026-06", kwh: "100.0", chargeCny: (100 * rate).toFixed(2) },
    { month: "2026-07", kwh: "200.0", chargeCny: (200 * rate).toFixed(2) },
  ];

  it("estimates last month's charge from the tariff its settled neighbours imply", () => {
    const result = presentGridCard({
      ...baseInput,
      previousMonthSummaries: settled(0.5),
      previousMonthDays: daysOf("2026-08", 31),
    });
    expect(result.previousMonthEstimateKwh).toBe("248");
    expect(result.previousMonthEstimateChargeCny).toBe("124");
  });

  it("reports no charge estimate when the settled months disagree on the tariff, while still reporting the 度", () => {
    const result = presentGridCard({
      ...baseInput,
      previousMonthSummaries: [
        { month: "2026-06", kwh: "100.0", chargeCny: "50.00" },
        { month: "2026-07", kwh: "200.0", chargeCny: "180.00" },
      ],
      previousMonthDays: daysOf("2026-08", 31),
    });
    expect(result.previousMonthEstimateKwh).toBe("248");
    expect(result.previousMonthEstimateChargeCny).toBeNull();
  });

  it("reports no charge estimate from a single settled month — one ratio is not a tariff", () => {
    const result = presentGridCard({
      ...baseInput,
      previousMonthSummaries: [{ month: "2026-07", kwh: "200.0", chargeCny: "100.00" }],
      previousMonthDays: daysOf("2026-08", 31),
    });
    expect(result.previousMonthEstimateChargeCny).toBeNull();
  });

  it("reports no charge estimate when the settled months carry usage but no charge at all", () => {
    const result = presentGridCard({
      ...baseInput,
      previousMonthSummaries: [{ month: "2026-06", kwh: "100.0" }, { month: "2026-07", kwh: "200.0" }],
      previousMonthDays: daysOf("2026-08", 31),
    });
    expect(result.previousMonthEstimateChargeCny).toBeNull();
  });

  it("estimates no charge for an incomplete month, since there is no total to price", () => {
    const result = presentGridCard({
      ...baseInput,
      previousMonthSummaries: settled(0.5),
      previousMonthDays: daysOf("2026-08", 30),
    });
    expect(result.previousMonthEstimateKwh).toBeNull();
    expect(result.previousMonthEstimateChargeCny).toBeNull();
  });

  it("drops both estimates once the month itself is settled", () => {
    const result = presentGridCard({
      ...baseInput,
      previousMonthSummaries: [...settled(0.5), { month: "2026-08", kwh: "253.0", chargeCny: "126.50" }],
      previousMonthDays: daysOf("2026-08", 31),
    });
    expect(result.previousMonthValue).toBe("253.0");
    expect(result.previousMonthEstimateKwh).toBeNull();
    expect(result.previousMonthEstimateChargeCny).toBeNull();
  });

  it("renders the plain balance under the '余额' label for a normal-severity account", () => {
    const result = presentGridCard({
      ...baseInput,
      account: { balanceCny: "123.4", historyOweCny: null, penaltyCny: null, severity: "normal" },
    });
    expect(result.accountPrimaryLabel).toBe("余额");
    expect(result.accountPrimaryValue).toBe("123.4");
  });

  // PLAN_UI_FIX_3 §10 fixed this exact bug class once already (a label and
  // the number beside it must describe the same quantity — that time it was
  // an irradiance ratio captioned "发电"). Relabelling this "欠费" while
  // still showing account.balance_cny underneath would repeat it: the number
  // never changes with severity, only the owe/penalty warning line and
  // AccountBalanceCard (elsewhere) carry those amounts, each under their own
  // matching label.
  it("keeps the '余额' label and the balance value even in a real positive-owe warning state", () => {
    const result = presentGridCard({
      ...baseInput,
      account: { balanceCny: "-50.0", historyOweCny: "50.0", penaltyCny: null, severity: "warning" },
    });
    expect(result.accountPrimaryLabel).toBe("余额");
    expect(result.accountPrimaryValue).toBe("-50.0");
  });

  it("keeps the '余额' label and the balance value even in a real positive-penalty warning state", () => {
    const result = presentGridCard({
      ...baseInput,
      account: { balanceCny: "-12.0", historyOweCny: null, penaltyCny: "12.0", severity: "warning" },
    });
    expect(result.accountPrimaryLabel).toBe("余额");
    expect(result.accountPrimaryValue).toBe("-12.0");
  });

  it("renders '余额' with a null value (never 0) when the account is entirely missing", () => {
    const result = presentGridCard({ ...baseInput, account: null });
    expect(result.accountPrimaryLabel).toBe("余额");
    expect(result.accountPrimaryValue).toBeNull();
  });

  it("renders a null value (never 0) when the account exists but its balance itself is not yet known", () => {
    const result = presentGridCard({
      ...baseInput,
      account: { balanceCny: null, historyOweCny: null, penaltyCny: null, severity: "normal" },
    });
    expect(result.accountPrimaryValue).toBeNull();
  });
});

// The home card's three-cell strip (synthetic figures only).
describe("gridCardStats", () => {
  const base = {
    generatedAt: "2026-09-15T00:00:00.000+08:00",
    currentMonthKwh: null,
    currentMonthObservedAt: null,
    latestDailyKwh: null,
    latestDailyDate: null,
    previousMonthSummaries: [],
    account: null,
  };
  const days = (count: number) => Array.from({ length: count }, (_, index) => ({ date: `2026-08-${String(index + 1).padStart(2, "0")}`, kwh: "8.0" }));

  it("reads 待出 in all three cells, with the generic latest-day label, when nothing is out yet", () => {
    expect(gridCardStats(presentGridCard(base))).toEqual([
      { label: "最近一日", value: "待出" },
      { label: "本月", value: "待出" },
      { label: "8月", value: "待出", note: undefined },
    ]);
  });

  it("uses short labels and 度 values when the day and the month are known", () => {
    const stats = gridCardStats(presentGridCard({ ...base, latestDailyKwh: "7.5", latestDailyDate: "2026-09-12", currentMonthKwh: "60.1", currentMonthObservedAt: "2026-09-13T00:00:00.000+08:00" }));
    expect(stats[0]).toEqual({ label: "9月12日", value: "7.5度" });
    expect(stats[1]).toEqual({ label: "本月", value: "60.1度" });
  });

  it("shows a settled last month plainly with no note", () => {
    const stats = gridCardStats(presentGridCard({ ...base, previousMonthSummaries: [{ month: "2026-08", kwh: "111.1", chargeCny: "55.55" }] }));
    expect(stats[2]).toEqual({ label: "8月", value: "111.1度", note: undefined });
  });

  it("puts the money estimate on the note line, 约 attached to the money, when the month is unsettled but complete", () => {
    const summaries = [
      { month: "2026-06", kwh: "100.0", chargeCny: "50.00" },
      { month: "2026-07", kwh: "200.0", chargeCny: "100.00" },
    ];
    const stats = gridCardStats(presentGridCard({ ...base, previousMonthSummaries: summaries, previousMonthDays: days(31) }));
    expect(stats[2]).toEqual({ label: "8月", value: "248度", note: "约124元" });
  });

  it("shows the estimated 度 with no note when no tariff can be inferred", () => {
    const stats = gridCardStats(presentGridCard({ ...base, previousMonthDays: days(31) }));
    expect(stats[2]).toEqual({ label: "8月", value: "248度", note: undefined });
  });
});
