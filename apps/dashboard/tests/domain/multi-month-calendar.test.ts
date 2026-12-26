import { describe, expect, it } from "vitest";
import {
  buildMonthlyTimeline,
  dayCellDisplayStatus,
  defaultExpandedMonths,
  monthIsExpandable,
  pinnedExpandedMonth,
} from "@/domain/presentation/multi-month-calendar";

function dailyRow(date: string, kwh: string, sourceUpdatedAt = `${date}T20:00:00.000Z`) {
  return { date, kwh, sourceUpdatedAt };
}

describe("continuous multi-month calendar timeline (grid: daily-detail months + monthly-summary months)", () => {
  it("stacks daily-detail months (July, August) above monthly-summary months (Jan-June), newest first", () => {
    const dailyRows = [
      ...Array.from({ length: 31 }, (_, index) => dailyRow(`2026-07-${String(index + 1).padStart(2, "0")}`, index % 3 === 0 ? "0" : "4.5")),
      ...Array.from({ length: 31 }, (_, index) => dailyRow(`2026-08-${String(index + 1).padStart(2, "0")}`, "5.2")),
    ];
    const monthlySummaries = ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"].map((month) => ({ month, kwh: "40", chargeCny: "20.80" }));

    const timeline = buildMonthlyTimeline({
      dailyRows,
      monthlySummaries,
      generatedAt: "2026-09-01T08:00:00.000Z",
      completeThrough: "2026-08-31",
    });

    expect(timeline.map((block) => block.month)).toEqual([
      "2026-08", "2026-07", "2026-06", "2026-05", "2026-04", "2026-03", "2026-02", "2026-01",
    ]);
    expect(timeline[0]).toMatchObject({ kind: "daily", label: "2026年8月" });
    expect(timeline[2]).toMatchObject({ kind: "summary", label: "2026年6月", totalKwh: "40", chargeCny: "20.80" });
    // A month with real daily rows is never also rendered as a duplicate summary block.
    expect(timeline.filter((block) => block.month === "2026-07")).toHaveLength(1);
  });

  // Production, 2026-09: July's 31 daily rows were collected before the charge
  // adapter existed, so every one carries chargeCny null, and Home Assistant's
  // daily_history window has since rolled past July so they can never be
  // backfilled. But 国网 settled July long ago and grid_monthly holds the real
  // bill. Deriving the month's charge only from its day cells threw that known
  // figure away and drew "—" next to a month whose cost we actually know.
  it("falls back to the settled monthly bill when a fully-covered daily month has no per-day charges", () => {
    const dailyRows = Array.from({ length: 31 }, (_, index) => dailyRow(`2026-07-${String(index + 1).padStart(2, "0")}`, "1.254"));

    const timeline = buildMonthlyTimeline({
      dailyRows,
      monthlySummaries: [{ month: "2026-07", kwh: "39", chargeCny: "20.28" }],
      generatedAt: "2026-09-02T08:00:00.000Z",
      completeThrough: "2026-07-31",
    });

    // Still one daily block — the day grid stays openable, it only borrows the
    // charge. The kwh stays the day cells' own sum, which is more precise than
    // the whole-degree monthly aggregate and is what the opened cells add up to.
    expect(timeline).toHaveLength(1);
    expect(timeline[0]).toMatchObject({ kind: "daily", totalKwh: "38.874", totalChargeCny: "20.28" });
  });

  it("prefers the month's own daily charges over the settled bill when the day cells carry them", () => {
    const dailyRows = Array.from({ length: 31 }, (_, index) => ({
      ...dailyRow(`2026-07-${String(index + 1).padStart(2, "0")}`, "1"),
      chargeCny: "0.52",
    }));

    const timeline = buildMonthlyTimeline({
      dailyRows,
      monthlySummaries: [{ month: "2026-07", kwh: "39", chargeCny: "20.28" }],
      generatedAt: "2026-09-02T08:00:00.000Z",
      completeThrough: "2026-07-31",
    });

    expect(timeline[0]).toMatchObject({ kind: "daily", totalChargeCny: "16.12" });
  });

  // The bill covers a whole month; the day cells here cover four days of it.
  // Pairing them would print a four-day 度 next to a full-month ¥ and read as
  // an absurd unit price. "—" is the honest answer until the month fills in.
  it("does not pair a partially-covered daily month with the whole month's bill", () => {
    const dailyRows = Array.from({ length: 4 }, (_, index) => dailyRow(`2026-07-${String(index + 1).padStart(2, "0")}`, "1.2"));

    const timeline = buildMonthlyTimeline({
      dailyRows,
      monthlySummaries: [{ month: "2026-07", kwh: "39", chargeCny: "20.28" }],
      generatedAt: "2026-09-02T08:00:00.000Z",
      completeThrough: "2026-07-04",
    });

    expect(timeline[0]).toMatchObject({ kind: "daily", totalChargeCny: null });
  });

  // Only the newest two months with real observed days open expanded; every
  // older month, and every month with nothing to show, stays collapsed to its
  // own totals row. Production is exactly the shape asserted here: seven
  // settled monthly totals, about two months of daily history.
  it("opens only the newest two months that actually have observed days", () => {
    const dailyRows = [
      ...Array.from({ length: 31 }, (_, index) => dailyRow(`2026-07-${String(index + 1).padStart(2, "0")}`, "4.5")),
      ...Array.from({ length: 31 }, (_, index) => dailyRow(`2026-08-${String(index + 1).padStart(2, "0")}`, "5.2")),
    ];
    const monthlySummaries = ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"].map((month) => ({ month, kwh: "40", chargeCny: "20.80" }));
    const timeline = buildMonthlyTimeline({ dailyRows, monthlySummaries, generatedAt: "2026-09-01T08:00:00.000Z", completeThrough: "2026-08-31" });

    expect(defaultExpandedMonths(timeline)).toEqual(["2026-08", "2026-07"]);
    // The six settled summary months are never expandable: there are no day
    // cells behind them to reveal, only the monthly total already on the row.
    for (const block of timeline.filter((candidate) => candidate.kind === "summary")) {
      expect(monthIsExpandable(block)).toBe(false);
    }
  });

  // Collapsed-by-default and unopenable are different things. A month with no
  // observed days still has day cells, and those cells carry the only
  // distinction between 未接入 and 数据缺失 — the reader must be able to reach
  // them, just not be shown them unasked.
  it("keeps a zero-observed-day month openable even though it does not open by default", () => {
    const timeline = buildMonthlyTimeline({
      dailyRows: [dailyRow("2026-08-15", "5.2")],
      monthlySummaries: [],
      generatedAt: "2026-09-10T08:00:00.000Z",
      completeThrough: "2026-08-31",
      monthRange: ["2026-09"],
    });
    const september = timeline.find((block) => block.month === "2026-09")!;
    expect(september).toMatchObject({ kind: "daily", observedDays: 0 });
    expect(monthIsExpandable(september)).toBe(true);
    expect(defaultExpandedMonths(timeline)).toEqual(["2026-08"]);
  });

  // A leading month that exists only to keep the sequence contiguous has zero
  // observed days. If it consumed one of the two slots, the reader would open
  // the dialog to one real month and one blank grid.
  it("does not spend an expanded slot on a month with no observed days", () => {
    const timeline = buildMonthlyTimeline({
      dailyRows: [dailyRow("2026-07-15", "4.5"), dailyRow("2026-08-15", "5.2")],
      monthlySummaries: [],
      generatedAt: "2026-09-10T08:00:00.000Z",
      completeThrough: "2026-08-31",
      monthRange: ["2026-09"],
    });
    expect(timeline[0]).toMatchObject({ month: "2026-09", observedDays: 0 });
    expect(defaultExpandedMonths(timeline)).toEqual(["2026-08", "2026-07"]);
  });

  it("never fabricates an all-missing month before the earliest data point (no phantom summary before Jan)", () => {
    const timeline = buildMonthlyTimeline({
      dailyRows: [dailyRow("2026-09-01", "10.57")],
      monthlySummaries: [],
      generatedAt: "2026-09-01T08:30:00.000Z",
      completeThrough: null,
    });
    expect(timeline).toHaveLength(1);
    expect(timeline[0]!.month).toBe("2026-09");
  });

  it("marks the earliest daily block since-label when there is no earlier monthly summary (inverter case)", () => {
    const timeline = buildMonthlyTimeline({
      dailyRows: [dailyRow("2026-09-01", "10.57")],
      monthlySummaries: [],
      generatedAt: "2026-09-01T08:30:00.000Z",
      completeThrough: null,
    });
    expect(timeline[0]).toMatchObject({ kind: "daily", sinceLabel: "自 2026-09 起统计" });
  });

  it("does not attach a since-label to grid's earliest daily block because an earlier settled month exists", () => {
    const timeline = buildMonthlyTimeline({
      dailyRows: [dailyRow("2026-07-01", "3.0")],
      monthlySummaries: [{ month: "2026-01", kwh: "43", chargeCny: "22.36" }],
      generatedAt: "2026-09-01T08:00:00.000Z",
      completeThrough: "2026-07-01",
    });
    const julyBlock = timeline.find((block) => block.month === "2026-07");
    expect(julyBlock).toMatchObject({ kind: "daily", sinceLabel: null });
  });

  it("distinguishes a real observed zero from a missing (not-yet-connected) day within the same daily block", () => {
    const timeline = buildMonthlyTimeline({
      dailyRows: [dailyRow("2026-09-15", "0"), dailyRow("2026-09-16", "3.2")],
      monthlySummaries: [],
      generatedAt: "2026-09-17T08:00:00.000Z",
      completeThrough: "2026-09-16",
    });
    const block = timeline[0]!;
    if (block.kind !== "daily") throw new Error("expected a daily block");
    expect(block.cells.find((cell) => cell.date === "2026-09-15")).toMatchObject({ status: "confirmed", kwh: "0" });
    expect(block.cells.find((cell) => cell.date === "2026-09-01")).toMatchObject({ status: "missing" });
  });
});

describe("dayCellDisplayStatus (未接入 vs 数据缺失 vs 发电0度 — presentation-layer distinction)", () => {
  it("labels a missing day before the entity's own first reading, within the earliest block, as not_connected (未接入) rather than a fault", () => {
    const timeline = buildMonthlyTimeline({
      dailyRows: [dailyRow("2026-09-05", "10.57")],
      monthlySummaries: [],
      generatedAt: "2026-09-06T08:00:00.000Z",
      completeThrough: "2026-09-05",
    });
    const block = timeline[0]!;
    if (block.kind !== "daily") throw new Error("expected a daily block");
    const beforeEntityExisted = block.cells.find((cell) => cell.date === "2026-09-01")!;
    expect(beforeEntityExisted.status).toBe("missing");
    expect(dayCellDisplayStatus(block, beforeEntityExisted)).toBe("not_connected");
  });

  it("keeps a genuine post-entity sync gap as missing (数据缺失), not not_connected", () => {
    const timeline = buildMonthlyTimeline({
      dailyRows: [dailyRow("2026-09-01", "10.57"), dailyRow("2026-09-10", "9.2")],
      monthlySummaries: [],
      generatedAt: "2026-09-11T08:00:00.000Z",
      completeThrough: "2026-09-10",
    });
    const block = timeline[0]!;
    if (block.kind !== "daily") throw new Error("expected a daily block");
    const realGap = block.cells.find((cell) => cell.date === "2026-09-05")!;
    expect(realGap.status).toBe("missing");
    expect(dayCellDisplayStatus(block, realGap)).toBe("missing");
  });

  it("does not reclassify missing days in a block that is not the globally-earliest month (sinceLabel is null)", () => {
    const timeline = buildMonthlyTimeline({
      dailyRows: [dailyRow("2026-07-10", "3.0")],
      monthlySummaries: [{ month: "2026-01", kwh: "43", chargeCny: "22.36" }],
      generatedAt: "2026-09-01T08:00:00.000Z",
      completeThrough: "2026-07-10",
    });
    const julyBlock = timeline.find((block) => block.month === "2026-07")!;
    if (julyBlock.kind !== "daily") throw new Error("expected a daily block");
    expect(julyBlock.sinceLabel).toBeNull();
    const beforeFirstReading = julyBlock.cells.find((cell) => cell.date === "2026-07-01")!;
    expect(beforeFirstReading.status).toBe("missing");
    expect(dayCellDisplayStatus(julyBlock, beforeFirstReading)).toBe("missing");
  });

  it("passes through non-missing statuses unchanged", () => {
    const timeline = buildMonthlyTimeline({
      dailyRows: [dailyRow("2026-09-05", "10.57")],
      monthlySummaries: [],
      generatedAt: "2026-09-06T08:00:00.000Z",
      completeThrough: "2026-09-05",
    });
    const block = timeline[0]!;
    if (block.kind !== "daily") throw new Error("expected a daily block");
    const observed = block.cells.find((cell) => cell.date === "2026-09-05")!;
    expect(dayCellDisplayStatus(block, observed)).toBe("confirmed");
  });
});

// PLAN_UI_FIX_2.MD §4: the inverter calendar used to lose whole months
// (July, August) simply because it had zero rows for them — dailyByMonth had
// no entry, so the month never entered the rendered set at all. `monthRange`
// lets a caller (dashboard-overview.tsx, passing the grid calendar's own
// daily-detail months) force those months into the inverter's own timeline
// so they render honestly instead of vanishing.
describe("monthRange keeps a domain's timeline covering the same months a sibling domain has (PLAN_UI_FIX_2 §4)", () => {
  it("forces requested months into the timeline with zero rows, and every day in them reads as not_connected", () => {
    const timeline = buildMonthlyTimeline({
      dailyRows: [dailyRow("2026-09-01", "10.57")],
      monthlySummaries: [],
      generatedAt: "2026-09-02T08:00:00.000Z",
      completeThrough: "2026-09-01",
      monthRange: ["2026-07", "2026-08"],
    });
    expect(timeline.map((block) => block.month)).toEqual(["2026-09", "2026-08", "2026-07"]);

    const july = timeline.find((block) => block.month === "2026-07")!;
    const august = timeline.find((block) => block.month === "2026-08")!;
    const september = timeline.find((block) => block.month === "2026-09")!;
    if (july.kind !== "daily" || august.kind !== "daily" || september.kind !== "daily") {
      throw new Error("expected daily blocks");
    }

    // The since-label stays on September, where real data actually starts —
    // neither forced month claims to be where collection began.
    expect(july.sinceLabel).toBeNull();
    expect(august.sinceLabel).toBeNull();
    expect(september.sinceLabel).toBe("自 2026-09 起统计");

    for (const cell of [...july.cells, ...august.cells]) {
      expect(cell.status).toBe("missing");
      const owningBlock = cell.date.slice(0, 7) === "2026-07" ? july : august;
      expect(dayCellDisplayStatus(owningBlock, cell)).toBe("not_connected");
    }
  });

  it("fills any gap between a requested month and known data, because a single react-day-picker instance requires a consecutive month sequence", () => {
    const timeline = buildMonthlyTimeline({
      dailyRows: [dailyRow("2026-09-01", "10.57")],
      monthlySummaries: [],
      generatedAt: "2026-09-02T08:00:00.000Z",
      completeThrough: "2026-09-01",
      monthRange: ["2026-07"], // August itself is never requested, only July and September are
    });
    expect(timeline.map((block) => block.month)).toEqual(["2026-09", "2026-08", "2026-07"]);
    const august = timeline.find((block) => block.month === "2026-08")!;
    if (august.kind !== "daily") throw new Error("expected a daily block");
    expect(august.sinceLabel).toBeNull();
  });
});

describe("pinnedExpandedMonth (PLAN_UI_FIX_3 §8: 近1个月不可折叠)", () => {
  it("pins the newest daily month that has at least one real observed day", () => {
    const dailyRows = [
      ...Array.from({ length: 31 }, (_, index) => dailyRow(`2026-07-${String(index + 1).padStart(2, "0")}`, "4.5")),
      ...Array.from({ length: 31 }, (_, index) => dailyRow(`2026-08-${String(index + 1).padStart(2, "0")}`, "5.2")),
    ];
    const monthlySummaries = ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"].map((month) => ({ month, kwh: "40", chargeCny: "20.80" }));
    const timeline = buildMonthlyTimeline({ dailyRows, monthlySummaries, generatedAt: "2026-09-01T08:00:00.000Z", completeThrough: "2026-08-31" });

    expect(pinnedExpandedMonth(timeline)).toBe("2026-08");
  });

  it("returns null when the timeline is entirely settled monthly-summary months (no daily block at all)", () => {
    const monthlySummaries = ["2026-01", "2026-02"].map((month) => ({ month, kwh: "40", chargeCny: "20.80" }));
    const timeline = buildMonthlyTimeline({ dailyRows: [], monthlySummaries, generatedAt: "2026-09-01T08:00:00.000Z", completeThrough: null });

    expect(timeline.every((block) => block.kind === "summary")).toBe(true);
    expect(pinnedExpandedMonth(timeline)).toBeNull();
  });

  it("returns null when every daily block has zero observed days (an all-未接入/forced-empty timeline)", () => {
    const timeline = buildMonthlyTimeline({
      dailyRows: [],
      monthlySummaries: [],
      generatedAt: "2026-09-10T08:00:00.000Z",
      completeThrough: null,
      monthRange: ["2026-08", "2026-09"],
    });

    expect(timeline.every((block) => block.kind === "daily" && block.observedDays === 0)).toBe(true);
    expect(pinnedExpandedMonth(timeline)).toBeNull();
  });

  it("skips a newer empty month to pin the newest one that actually has an observed day", () => {
    const timeline = buildMonthlyTimeline({
      dailyRows: [dailyRow("2026-08-15", "5.2")],
      monthlySummaries: [],
      generatedAt: "2026-09-10T08:00:00.000Z",
      completeThrough: "2026-08-31",
      monthRange: ["2026-09"],
    });

    // September exists only to keep the sequence contiguous (0 observed days);
    // August is where the real data actually is.
    expect(timeline[0]).toMatchObject({ month: "2026-09", observedDays: 0 });
    expect(pinnedExpandedMonth(timeline)).toBe("2026-08");
  });
});

// PLAN_UI_FIX_2.MD §2: "现在是9月1号没有9月数据，那我到了9月中旬，这个图表展示的是9月
// 还是8月？答案必须是9月". The monthly bar chart reads directly off this
// timeline, so the underlying month set must include the current month as
// soon as it has one real row — never a fixed trailing window that could lag
// behind or jump ahead of what has actually been collected.
it("includes the current month as soon as it has a single real row, mid-month, not a fixed window", () => {
  const timeline = buildMonthlyTimeline({
    dailyRows: [dailyRow("2026-08-01", "5.0"), dailyRow("2026-09-15", "3.1")],
    monthlySummaries: [],
    generatedAt: "2026-09-15T09:00:00.000Z",
    completeThrough: "2026-08-31",
  });
  expect(timeline.map((block) => block.month)).toContain("2026-09");
});
