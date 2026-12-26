"use client";

import * as React from "react";
import { Dialog } from "@base-ui/react/dialog";
import { DayPicker } from "react-day-picker";
import { zhCN } from "react-day-picker/locale";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ChevronDown, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DETAIL_SURFACE, DetailSection } from "@/components/ui/detail-section";
import { cn } from "@/lib/cn";
import type { GridCalendarCell } from "@/domain/presentation/grid-presentation";
import type { EnergyCalendarRow } from "@/domain/presentation/energy-calendar-presentation";
import {
  buildMonthlyTimeline,
  dayCellDisplayStatus,
  defaultExpandedMonths,
  monthIsExpandable,
  pinnedExpandedMonth,
  type DayCellDisplayStatus,
  type MonthlySummaryInput,
  type MonthTimelineBlock,
  type MonthTimelineDailyBlock,
} from "@/domain/presentation/multi-month-calendar";
import { motionTransition, staggerDelay } from "@/components/motion/transitions";
import { useStickyStackOffset } from "@/hooks/use-sticky-stack-offset";

export type EnergyCalendarDomain = "grid" | "inverter";

type RDPComponents = NonNullable<React.ComponentProps<typeof DayPicker>["components"]>;

function isoDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function isoMonth(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function monthStart(month: string): Date {
  return new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1);
}

function shortDate(date: string): string {
  return `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`;
}

// Sequential, one-hue-per-domain heatmap ramps (light -> dark == low -> high
// usage that day), matching the dataviz skill's "compare magnitude" color
// job. Grid keeps its pre-existing teal steps; inverter gets the same
// treatment in its own --inverter amber hue family so the two domains never
// look interchangeable inside the shared component.
const LEVEL_CLASSES: Record<EnergyCalendarDomain, string[]> = {
  grid: [
    "bg-[var(--surface-muted)] text-[var(--foreground)]",
    "bg-[#dceef1] text-[#214b55]",
    "bg-[#b7dce1] text-[#173f49]",
    "bg-[#70b1bd] text-[#102f37]",
    "bg-[#397f8d] text-white",
  ],
  inverter: [
    "bg-[var(--surface-muted)] text-[var(--foreground)]",
    "bg-[#f6e6cf] text-[#5c4116]",
    "bg-[#eecf9c] text-[#4a350f]",
    "bg-[#dba955] text-[#3a2a0c]",
    "bg-[#b8791f] text-white",
  ],
};

function valueLevels(cells: GridCalendarCell[]): Map<string, number> {
  const values = cells.filter((cell) => cell.status === "confirmed" && cell.kwh !== null).map((cell) => Number(cell.kwh)).sort((a, b) => a - b);
  const max = values.at(-1) ?? 0;
  return new Map(cells.map((cell) => {
    if (cell.status !== "confirmed" || cell.kwh === null || max <= 0) return [cell.date, 0];
    return [cell.date, Math.min(4, Math.max(1, Math.ceil((Number(cell.kwh) / max) * 4)))];
  }));
}

function cellClasses(domain: EnergyCalendarDomain, displayStatus: DayCellDisplayStatus, level: number): string {
  if (displayStatus === "confirmed") return LEVEL_CLASSES[domain][level] ?? LEVEL_CLASSES[domain][0]!;
  if (displayStatus === "provisional") return "border-dashed border-[var(--warning)] bg-[var(--warning-soft)] text-[var(--warning-ink)]";
  if (displayStatus === "pending") return "bg-[var(--surface-muted)] text-[var(--muted)]";
  if (displayStatus === "missing") return "bg-[var(--warning-soft)] text-[var(--warning-ink)]";
  if (displayStatus === "not_connected") return "border border-dashed border-[var(--border-strong)] bg-[var(--surface)] text-[var(--muted)]";
  return "text-[var(--muted)] opacity-45";
}

function cellValueText(displayStatus: DayCellDisplayStatus, cell: GridCalendarCell): string {
  if (displayStatus === "confirmed") return cell.kwh ?? "—";
  if (displayStatus === "provisional") return cell.kwh ?? "进行中";
  if (displayStatus === "pending") return "待";
  if (displayStatus === "missing") return "缺";
  if (displayStatus === "not_connected") return "·";
  return "—";
}

// Exhaustive over DayCellDisplayStatus, so a new status cannot silently fall
// through to the "future" arm the way a nested ternary would allow. The
// badge always carries the word as well as the colour.
const BADGE_VARIANT_BY_STATUS: Record<DayCellDisplayStatus, "neutral" | "warning"> = {
  confirmed: "neutral", not_connected: "neutral", provisional: "warning", pending: "warning", missing: "warning", future: "warning",
};
const BADGE_TEXT_BY_STATUS: Record<DayCellDisplayStatus, string> = {
  confirmed: "已出数", provisional: "进行中", pending: "待出数", missing: "数据缺失", not_connected: "未接入", future: "未来日期",
};

// PLAN_UI_FIX_3 §5.2: the day grid is a fixed 7-column layout — about 39px
// per cell at a 320px viewport — so how large a cell's value text may be
// depends on the text's own character length, not on a viewport breakpoint.
// Steps down in discrete tiers rather than rounding: rounding a 5-character
// reading ("12.34") down to the 4-character tier's size would disagree with
// the exact figure the day-detail dialog shows for the same cell.
function cellValueClass(text: string): string {
  if (text.length <= 4) return "text-[16px]";
  if (text.length === 5) return "text-[14px]";
  return "text-[12px]";
}

function statusText(displayStatus: DayCellDisplayStatus, cell: GridCalendarCell): string {
  if (displayStatus === "confirmed") return `${cell.kwh}度`;
  if (displayStatus === "provisional") return `${cell.kwh}度，进行中`;
  if (displayStatus === "pending") return "待出数";
  if (displayStatus === "missing") return "数据缺失";
  if (displayStatus === "not_connected") return "未接入，该日期早于设备接入";
  return "未来日期";
}

// A literal `[]` default parameter is re-evaluated on every call of this
// component — including a re-render triggered purely by this component's own
// `selectedDate` state (i.e. opening/closing the day-detail dialog), with no
// caller prop actually changing. That fresh array would break referential
// equality on the `timeline` useMemo below on every such render. Hoisting the
// defaults to stable module constants keeps `monthlySummaries`/`monthRange`
// referentially identical across renders whenever the caller doesn't pass its
// own, so `timeline` stays unchanged too and the grid never remounts just
// because a dialog opened or SSE delivered an update to unrelated state.
const NO_MONTHLY_SUMMARIES: MonthlySummaryInput[] = [];
const NO_MONTH_RANGE: string[] = [];

// One shared weekday row for the whole continuous scroll, computed once with
// the platform Intl API (no date library added). Each label becomes one of
// the seven direct grid-item children rendered by GridMonths, ahead of every
// month's own day cells — see GridMonths below for why that alone is what
// keeps the header aligned to the same columns as the dates underneath.
const WEEKDAY_HEADER_HEIGHT_PX = 36;
// Anchored on 2026-01-05 (a Monday, matching date-fns zh-CN's weekStartsOn:
// 1, the locale react-day-picker uses below) so this label order lines up
// with the day-grid columns react-day-picker renders for every month.
const WEEKDAY_LABELS: readonly string[] = Array.from({ length: 7 }, (_, index) => {
  const date = new Date(Date.UTC(2026, 0, 5 + index));
  return new Intl.DateTimeFormat("zh-CN", { weekday: "narrow", timeZone: "UTC" }).format(date);
});

// ---------------------------------------------------------------------------
// One continuous react-day-picker instance, not one per month.
//
// PLAN_UI_FIX_2.MD §1: the previous design gave every month its own <Calendar>
// (its own react-day-picker instance, its own table/thead/tbody), which is
// why the shared weekday row above it could never actually align to the date
// columns below — they were never in the same grid. The fix keeps
// react-day-picker (date generation, week-start, localisation, keyboard nav,
// a11y are all already-solved problems, not worth reimplementing) but flips
// numberOfMonths to the full span and overrides every structural layer
// (Months/Month/MonthGrid/Weeks/Week) to `display: contents`, so every
// month's day cells become direct participants in ONE CSS grid owned by
// Months. MonthCaption stays a real box spanning the full row
// (grid-column: 1/-1) as the sticky month divider. Day/DayButton keep their
// existing td/button rendering job, just retargeted from closures over one
// month's data to a shared context (see CalendarGridContext) so every
// override function below can be a stable module-scope reference — which is
// what actually stops react-day-picker's "component type changed" remount
// (PLAN §3) when SSE delivers new data, independent of anything the caller's
// own props do.
type CalendarCellEntry = { cell: GridCalendarCell; block: MonthTimelineDailyBlock; cellIndexInMonth: number };

type CalendarGridContextValue = {
  domain: EnergyCalendarDomain;
  cellIndex: Map<string, CalendarCellEntry>;
  levelsByDate: Map<string, number>;
  monthLookup: Map<string, MonthTimelineBlock>;
  reducedMotion: boolean;
  showCharge: boolean;
  expandedMonths: ReadonlySet<string>;
  toggleMonth: (month: string) => void;
  // PLAN_UI_FIX_3 §8: the newest month with real observed days — the caption
  // for it renders as a plain, non-interactive block (no chevron, no
  // aria-expanded) rather than a collapse/expand button, because it can
  // never actually be collapsed. See pinnedExpandedMonth.
  pinnedMonth: string | null;
  // How much vertical space is already occupied, at the top of the real
  // scrolling ancestor, by sticky content this calendar does not own — see
  // useStickyStackOffset below. 0 wherever nothing else is stuck above it.
  stickyOffsetPx: number;
  // PLAN_UI_FIX_4 §2: whether the per-cell reveal is allowed to arm its
  // IntersectionObserver yet — see the EnergyCalendar prop of the same name
  // for why this exists and what it's measured to fix.
  revealGate: boolean;
  revealedMonths: ReadonlySet<string>;
  markRevealed: (month: string) => void;
  registerCaptionRef: (month: string) => (node: HTMLElement | null) => void;
  onSelectDate: (date: string) => void;
};

// One definition of "what number does this month show", shared by the bar
// chart and the month divider so the two can never disagree. A daily block
// with zero observed days has totalKwh === "0" from buildGridMonthStatistics,
// but that is an absence of measurement, not a measured zero — it must read
// as "—" in both places, never as 0度.
function monthTotals(block: MonthTimelineBlock): { kwh: string | null; chargeCny: string | null } {
  if (block.kind === "daily") {
    return { kwh: block.observedDays > 0 ? block.totalKwh : null, chargeCny: block.totalChargeCny };
  }
  return { kwh: block.totalKwh, chargeCny: block.chargeCny };
}

const CalendarGridContext = React.createContext<CalendarGridContextValue | null>(null);

// The sole CSS grid: `grid-template-columns: repeat(7, ...)` plus the seven
// weekday labels as its first children. Every date cell rendered anywhere
// below (any month) becomes a later child of this same element once Month/
// MonthGrid/Weeks/Week are flattened, so column N of the weekday row and
// column N of every date row are the same grid column by construction — not
// by matching padding across two separate elements.
// `Months` is the calendar's content root, and a plain block — NOT the grid.
//
// It used to be the single seven-column grid that every month's day cells
// joined via `display: contents`, which did make the weekday row share the
// day columns by construction. But it also made the weekday labels and each
// month divider *grid items*, and a sticky grid item's containing block is
// its own grid area — one row tall. Its sticky travel was therefore zero and
// nothing ever pinned, measured in the browser rather than inferred.
//
// So the grid moves down to MonthGrid (one per month) and the sticky elements
// become ordinary blocks whose containing blocks span what they need to
// travel: the weekday row spans all months, a month divider spans its own
// month. Column alignment is not lost by dropping to one grid per month —
// the weekday row and every MonthGrid are same-width siblings with the same
// `grid-cols-7 gap-1` template, and the alignment e2e test measures the
// rendered centres to prove it rather than trusting that argument.
const GridMonths: NonNullable<RDPComponents["Months"]> = ({ className, style, children, ...rest }) => {
  const ctx = React.useContext(CalendarGridContext);
  const domain = ctx?.domain ?? "grid";
  return (
    <div className={cn("relative", className)} style={style} {...rest}>
      <div
        className={cn(
          "sticky z-20 grid grid-cols-7 gap-1 border-b border-[var(--border)]",
          domain === "grid" ? "bg-[var(--grid-surface)]" : "bg-[var(--inverter-surface)]",
        )}
        // PLAN_UI_FIX_3 §13.x: top is no longer the Tailwind constant `top-0`
        // — see useStickyStackOffset — because this now resolves against
        // Dialog.Viewport, the same scrolling ancestor dashboard-overview.tsx's
        // §7 domain-title row is sticky against, and that row is not 0px tall.
        style={{ height: WEEKDAY_HEADER_HEIGHT_PX, top: ctx?.stickyOffsetPx ?? 0 }}
      >
        {WEEKDAY_LABELS.map((label, index) => (
          <span
            key={index}
            aria-hidden="true"
            data-testid="calendar-weekday-header-cell"
            className="flex min-w-0 items-center justify-center text-sm font-semibold text-[var(--muted)]"
          >
            {label}
          </span>
        ))}
      </div>
      {children}
    </div>
  );
};

// A real block, not `display: contents`: it is the containing block that lets
// this month's divider stay pinned for exactly the height of this month and
// then be pushed off by the next one.
const GridMonth: NonNullable<RDPComponents["Month"]> = ({ className, style, calendarMonth, displayIndex, children, ...rest }) => {
  void displayIndex;
  const ctx = React.useContext(CalendarGridContext);
  const month = isoMonth(calendarMonth.date);
  const expanded = ctx?.expandedMonths.has(month) ?? false;
  return (
    <div className={cn("relative", className)} style={style} data-month={month} data-expanded={expanded ? "true" : "false"} {...rest}>
      {children}
    </div>
  );
};

// The seven-column grid, one per month. A collapsed month still renders every
// date slot (GridDayButton returns nothing for them) so there is no separate
// "collapsed" layout to keep in sync; the rows simply have zero intrinsic
// height and the month shrinks to its divider.
const GridMonthGrid: NonNullable<RDPComponents["MonthGrid"]> = ({ className, style, children, ...rest }) => (
  <div className={cn("grid grid-cols-7 gap-1", className)} style={style} {...rest}>{children}</div>
);

const GridWeeks: NonNullable<RDPComponents["Weeks"]> = ({ className, style, children, ...rest }) => (
  <div className={cn("contents", className)} style={style} {...rest}>{children}</div>
);

const GridWeek: NonNullable<RDPComponents["Week"]> = ({ className, style, week, children, ...rest }) => {
  void week;
  return <div className={cn("contents", className)} style={style} {...rest}>{children}</div>;
};

// The sticky month divider — the one real box between months. Spans every
// column (`grid-column: 1 / -1`) so it always starts a fresh grid row
// regardless of how many cells the previous month's own trailing week
// contributed, which is also what keeps the *next* month's first date
// landing back in its correct weekday column automatically (CSS Grid's
// auto-placement breaks a full-span item to a new row, then resumes at
// column 1 for whatever follows).
//
// This row is the month's whole summary, not just its name. Every month
// already had totals computed (buildGridMonthStatistics for daily months, the
// settled aggregate for summary months) and spent them only on the bar chart,
// leaving a full-width row carrying one label and nothing else. A collapsed
// month is then not an absence — it still states its own total.
//
// A month with no per-day data at all (a settled monthly-summary month, or a
// forced-empty month — see multi-month-calendar.ts's isBeforeFirstKnownMonth)
// still renders every one of its date slots (GridDayButton returns nothing for
// them), but with zero intrinsic height, so the whole month's rows collapse
// to nothing under this divider instead of a fake blank day grid. The same
// mechanism collapses a month the reader has closed.
const GridMonthCaption: NonNullable<RDPComponents["MonthCaption"]> = ({ className, style, calendarMonth, displayIndex, ...rest }) => {
  void displayIndex;
  const ctx = React.useContext(CalendarGridContext);
  const month = isoMonth(calendarMonth.date);
  const block = ctx?.monthLookup.get(month) ?? null;
  const reducedMotion = ctx?.reducedMotion ?? false;
  const revealed = reducedMotion || (ctx?.revealedMonths.has(month) ?? false);
  const localRef = React.useRef<HTMLElement | null>(null);

  React.useEffect(() => {
    if (reducedMotion) { ctx?.markRevealed(month); return; }
    // PLAN_UI_FIX_4 §2: content used to mount only once the card->dialog
    // morph's contentReady flipped true, so this observer never even existed
    // until the morph (and the fade-in that follows it) had already begun.
    // Now that content mounts immediately (see dashboard-overview.tsx), this
    // effect would otherwise run — and could fire — while the dialog shell is
    // still mid-transform. Measured with tests/e2e/_measure-morph.spec.ts:
    // revealedCells went 0 -> 31 at ~t=200ms while the shell's transform was
    // still matrix(0.978, 0, 0, 0.958, ...) (not "none" until ~t=371ms), i.e.
    // a good third of the reveal window happened before the ancestor settled.
    // ctx.revealGate mirrors the dialog's own contentReady, so this observer
    // now arms at the exact same moment the content is allowed to start
    // becoming visible — matching what happened naturally before content
    // mounted immediately, instead of a new, earlier time. Standalone
    // callers (the /details page, tests that mount EnergyCalendar directly)
    // never set revealGate to false, so they observe immediately, unchanged.
    if (ctx && !ctx.revealGate) return;
    const node = localRef.current;
    if (!node || typeof IntersectionObserver === "undefined") { ctx?.markRevealed(month); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        ctx?.markRevealed(month);
        observer.disconnect();
      }
    }, { threshold: 0.1, rootMargin: "0px 0px -8% 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [reducedMotion, month, ctx]);

  const setRefs = React.useCallback((node: HTMLElement | null) => {
    localRef.current = node;
    ctx?.registerCaptionRef(month)(node);
  }, [ctx, month]);

  if (!block) return <div ref={setRefs} className={cn("contents", className)} style={style} {...rest} />;

  const domain = ctx?.domain ?? "grid";
  // PLAN_UI_FIX_3 §8: the pinned month is a daily block (monthIsExpandable
  // would say yes) that must nonetheless never become a collapse/expand
  // control — it can never actually be collapsed, so offering the control
  // would promise an interaction that does not exist (the same principle the
  // existing summary-month branch already applies to "仅月度总计" months).
  const pinned = block.kind === "daily" && ctx?.pinnedMonth === month;
  const expandable = monthIsExpandable(block);
  const expanded = expandable && (ctx?.expandedMonths.has(month) ?? false);
  const totals = monthTotals(block);
  const showCharge = ctx?.showCharge ?? false;
  const summary = [
    totals.kwh === null ? "暂无数据" : `${totals.kwh}度`,
    showCharge && totals.chargeCny !== null ? `¥${totals.chargeCny}` : null,
  ].filter(Boolean).join("，");

  const body = (
    <>
      <span className={cn("text-lg font-bold tracking-[-0.01em]", domain === "grid" ? "text-[var(--grid-ink)]" : "text-[var(--inverter-ink)]")}>
        {block.label}
      </span>
      <span className="text-lg font-bold tabular-nums">
        {totals.kwh === null ? "—" : totals.kwh}
        <span className="ml-1 text-sm font-semibold text-[var(--muted)]">度</span>
      </span>
      {showCharge && totals.chargeCny !== null ? (
        <span className="text-base font-semibold tabular-nums text-[var(--muted)]">¥{totals.chargeCny}</span>
      ) : null}
      {/* States why this row has no chevron: upstream supplies daily detail
          only for the last couple of months, so a settled month has a real
          total and genuinely nothing behind it. "仅月度总计" described what we
          have; a reader still asked whether it could be opened, so this says
          what is missing instead. */}
      {block.kind === "summary" ? <Badge variant="neutral">无日明细</Badge> : null}
      {block.kind === "daily" && block.sinceLabel ? <Badge variant="neutral">{block.sinceLabel}</Badge> : null}
      {expandable && !pinned ? (
        <ChevronDown
          aria-hidden="true"
          className={cn("ml-auto size-5 shrink-0 text-[var(--muted)] transition-transform", expanded && "rotate-180")}
        />
      ) : null}
    </>
  );

  const shared = {
    ref: setRefs,
    "data-testid": "calendar-month-divider",
    initial: reducedMotion ? false : ({ opacity: 0, y: 10 } as const),
    animate: revealed ? { opacity: 1, y: 0 } : { opacity: 0, y: 10 },
    transition: motionTransition(reducedMotion),
    className: cn(
      "sticky z-10 flex w-full flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-[var(--border)] px-3 py-2.5 text-left sm:px-5",
      block.kind === "daily" && expanded && "mb-3",
      domain === "grid" ? "bg-[var(--grid-surface)]" : "bg-[var(--inverter-surface)]",
      className,
    ),
    // Stacks below GridMonths' own weekday header (see its comment) and,
    // through it, below whatever sticky content the dialog shell itself
    // renders above this calendar. scrollMarginTop mirrors the same number
    // so scrollToMonth's scrollIntoView() lands a caption in the clear
    // space below both, not partway behind either one.
    style: {
      ...style,
      top: (ctx?.stickyOffsetPx ?? 0) + WEEKDAY_HEADER_HEIGHT_PX,
      scrollMarginTop: (ctx?.stickyOffsetPx ?? 0) + WEEKDAY_HEADER_HEIGHT_PX,
    },
  };

  // Only a month that has something behind it, and can actually change state,
  // becomes a control. A settled monthly-summary month is already showing
  // everything it knows, and the pinned month can never collapse — both would
  // promise an interaction that does not exist.
  //
  // react-day-picker's remaining caption props are deliberately not spread on
  // to these two: they are typed for a plain <div>, and the only ones that
  // carry meaning here (className, style) are already merged into `shared`.
  // Forwarding the rest would also hand a <button> a set of div-shaped event
  // handler types.
  if (!expandable || pinned) return <motion.div {...shared}>{body}</motion.div>;
  return (
    <motion.button
      type="button"
      {...shared}
      aria-expanded={expanded}
      aria-label={`${block.label}，${summary}，${expanded ? "收起" : "展开"}每日明细`}
      onClick={() => ctx?.toggleMonth(month)}
    >
      {body}
    </motion.button>
  );
};

// Every date slot react-day-picker generates for the whole span (including
// each month's own leading/trailing week padding) still renders as a real
// grid item — dropping any of them would shift every later month's column
// alignment by however many cells went missing. What changes is content: a
// slot with nothing to show (hidden padding, or a date inside a
// no-daily-data month) collapses to zero intrinsic height instead of a
// fixed-height placeholder, so CSS Grid's own row auto-sizing does the
// "collapse an empty month to nothing" work for free.
const GridDay: NonNullable<RDPComponents["Day"]> = ({ day, modifiers, className, style, children, ...rest }) => {
  const ctx = React.useContext(CalendarGridContext);
  const hasEntry = ctx?.cellIndex.has(isoDate(day.date)) ?? false;
  return (
    <div
      className={cn("min-w-0", className)}
      style={style}
      aria-hidden={!hasEntry && !modifiers.hidden ? true : undefined}
      {...rest}
    >
      {children}
    </div>
  );
};

const GridDayButton: NonNullable<RDPComponents["DayButton"]> = ({ day, modifiers, className, ...rest }) => {
  void modifiers;
  const ctx = React.useContext(CalendarGridContext);
  // A day with nothing to show — RDP's own hidden-padding days never even
  // reach here (see the DayPicker.js gate that skips invoking DayButton for
  // them), so this is only real dates inside a no-daily-data month (a
  // settled monthly-summary month, or a forced-empty/未接入 month). Render
  // nothing rather than null: react-day-picker's DayButton slot type requires
  // a real element back, and an empty fragment produces no DOM node either
  // way, so the cell still collapses to zero height (see GridDay above).
  if (!ctx) return <></>;
  const entry = ctx.cellIndex.get(isoDate(day.date));
  if (!entry) return <></>;
  const { cell, block, cellIndexInMonth } = entry;
  // A collapsed month reuses exactly the same "nothing to render" path as a
  // month that has no data, so there is no second collapsed layout that could
  // drift from this one.
  if (!ctx.expandedMonths.has(block.month)) return <></>;
  const displayStatus = dayCellDisplayStatus(block, cell);
  const level = ctx.levelsByDate.get(cell.date) ?? 0;
  const revealed = ctx.reducedMotion || ctx.revealedMonths.has(block.month);
  const valueText = cellValueText(displayStatus, cell);
  return (
    <button
      type="button"
      {...rest}
      // react-day-picker's own DayButton props (spread above) include its
      // own internal onClick for selection-state bookkeeping. Ours must come
      // after so it always wins — this component owns click handling
      // directly rather than going through a mode="single"/onSelect flow.
      onClick={() => ctx.onSelectDate(cell.date)}
      data-reveal={revealed ? "true" : "false"}
      className={cn(
        "cell-reveal flex h-16 min-w-0 w-full flex-col items-center justify-center gap-1 rounded-xl border border-transparent px-0 leading-none outline-none transition-[background-color,color,box-shadow,transform] active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]",
        cellClasses(ctx.domain, displayStatus, level),
        className,
      )}
      // staggerDelay is in seconds (Motion's own unit); this is the one call
      // site that needs CSS milliseconds, so it converts here rather than
      // bending the shared contract. reducedMotion must be passed through for
      // real: tokens.css's global reduce override only neutralises
      // animation-duration, not animation-delay.
      style={{ "--cell-delay": `${staggerDelay(cellIndexInMonth, ctx.reducedMotion) * 1000}ms` } as React.CSSProperties}
      aria-label={`${shortDate(cell.date)}，${statusText(displayStatus, cell)}`}
    >
      <span className="text-[17px] font-bold">{day.date.getDate()}</span>
      <span className={cn("font-semibold tabular-nums", cellValueClass(valueText))}>{valueText}</span>
    </button>
  );
};

// ---------------------------------------------------------------------------
// Monthly usage bars — replaces the old per-month "本月用电统计" block that
// used to sit wedged between month grids (PLAN §1.2.5/§2). One bar per
// rendered month, oldest to newest left-to-right, height proportional to
// that month's total; clicking a bar scrolls the continuous calendar below
// to that month's divider.
type BarRow = { month: string; shortLabel: string; kwh: string | null; chargeCny: string | null };

function buildBarRows(timeline: MonthTimelineBlock[]): BarRow[] {
  return [...timeline]
    .sort((left, right) => left.month.localeCompare(right.month))
    .map((block) => ({
      month: block.month,
      shortLabel: `${Number(block.month.slice(5, 7))}月`,
      ...monthTotals(block),
    }));
}

function MonthlyUsageBars({ rows, domain, showCharge, onSelectMonth }: { rows: BarRow[]; domain: EnergyCalendarDomain; showCharge: boolean; onSelectMonth: (month: string) => void }) {
  if (rows.length === 0) return null;
  const max = Math.max(0, ...rows.map((row) => Number(row.kwh ?? 0)));
  return (
    <DetailSection aria-label="月度用电" className="overflow-x-auto p-3 sm:p-4">
      <div className="flex min-w-max items-end gap-1">
        {rows.map((row) => {
          const value = row.kwh === null ? null : Number(row.kwh);
          const heightPct = value === null || max <= 0 ? 0 : Math.max(value > 0 ? 6 : 0, Math.round((value / max) * 100));
          return (
            <button
              key={row.month}
              type="button"
              onClick={() => onSelectMonth(row.month)}
              className="flex w-11 flex-none flex-col items-center gap-1 rounded-lg px-1 py-1 outline-none transition-colors hover:bg-[var(--surface-muted)] focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]"
              aria-label={`跳转到${row.shortLabel}，${row.kwh === null ? "暂无数据" : `${row.kwh}度`}${showCharge && row.chargeCny !== null ? `，¥${row.chargeCny}` : ""}`}
            >
              <span className="flex h-16 w-full items-end justify-center">
                <span
                  className={cn("w-full max-w-[22px] rounded-t-md", domain === "grid" ? "bg-[var(--grid)]" : "bg-[var(--inverter)]")}
                  style={{ height: `${heightPct}%` }}
                />
              </span>
              {/* PLAN_UI_FIX_3 §5.1: every bar states its own real number —
                  previously only the month label was printed, and with
                  showCharge false (the inverter calendar) a bar carried no
                  number at all. row.kwh is only ever null when the month has
                  no observed days, which must read as "—", never a
                  fabricated 0. */}
              <span className="text-[13px] font-bold tabular-nums">{row.kwh === null ? "—" : row.kwh}</span>
              <span className="text-[13px] font-semibold tabular-nums text-[var(--muted)]">{row.shortLabel}</span>
              {showCharge ? <span className="text-xs tabular-nums text-[var(--muted)]">{row.chargeCny === null ? "—" : `¥${row.chargeCny}`}</span> : null}
            </button>
          );
        })}
      </div>
    </DetailSection>
  );
}

// PLAN_UI_FIX_3 §13.x ("expand the calendar, drop its own scrollport"): the
// calendar used to own a bounded `max-h/overflow-y-auto` scrollport, so its
// weekday header and month dividers only ever stuck within that small box —
// nested inside the detail dialog's own scroll, which is exactly the "two
// scrollbars fighting each other" problem elderly users reported. Removing
// that scrollport (see EnergyCalendar below) makes Dialog.Viewport — the
// dialog's own outer scroller — the nearest scrolling ancestor instead, so
// the calendar is now one continuous scroll with the rest of the dialog.
//
// But dashboard-overview.tsx's own §7 domain-title row is *also* sticky at
// top:0 against that same Dialog.Viewport, and it sits earlier in the DOM.
// CSS does not stack same-offset sticky siblings automatically: without an
// offset, this calendar's own sticky content would lock to the identical
// pixels and render invisibly behind the title row's opaque background (it
// has the higher z-index) for the rest of the scroll — not a glitch, just
// permanently hidden the moment it starts sticking.
//
// This measures that title row's real rendered height — not a constant, it
// grows with env(safe-area-inset-top) on notched phones — by locating, and
// only ever reading, the one sticky element above this calendar inside the
// dialog shell (data-testid="domain-morph-shell", already a stable anchor
// other tests in this codebase key off; see energy-calendar.tsx's own
// tests). It never touches dashboard-overview.tsx, so nothing here counts
// as editing a file this component does not own. Falls back to 0 (stick at
// the very top) wherever that shell is absent — e.g. a test that mounts
// EnergyCalendar on its own — so standalone rendering is unaffected.
//
// Extracted to @/hooks/use-sticky-stack-offset (PLAN_CAM_PLAYBACK_UI.md
// §1.2/§3.1): the camera playback day header needs this exact same offset
// math, and PLAN_CAM_NEXT.md §1 forbids a second implementation of an
// already-solved layer. tests/e2e/energy-calendar-sticky-offset.spec.ts still
// exercises this calendar through the same import path and is unchanged by
// the move -- the hook's behaviour is identical, only its file moved.

export function EnergyCalendar({
  rows,
  domain,
  monthlySummaries = NO_MONTHLY_SUMMARIES,
  generatedAt,
  completeThrough,
  todayIsProvisional = false,
  showCharge = false,
  monthRange = NO_MONTH_RANGE,
  revealGate = true,
}: {
  rows: EnergyCalendarRow[];
  domain: EnergyCalendarDomain;
  monthlySummaries?: MonthlySummaryInput[];
  generatedAt: string;
  completeThrough: string | null;
  todayIsProvisional?: boolean;
  showCharge?: boolean;
  // Extra "YYYY-MM" months to force into this calendar even when this domain
  // has no data for them (PLAN §4: the inverter calendar is given the grid
  // calendar's own daily-detail months so a real gap in inverter history
  // shows up as honest 未接入 months instead of silently vanishing).
  monthRange?: string[];
  // PLAN_UI_FIX_4 §2: gates when the per-cell reveal (see GridMonthCaption)
  // is allowed to arm its IntersectionObserver. Defaults to true so every
  // existing caller (the /details page, direct-mount tests) keeps observing
  // immediately, exactly as before this round. The one caller that must pass
  // false-then-true is the card->dialog detail dialog in
  // dashboard-overview.tsx, which now mounts this calendar's content
  // immediately for correct initial layout (no more height jump) but still
  // wants the reveal animation itself to wait for the same moment the
  // content is allowed to become visible — not fire while still hidden
  // behind the morph's own in-flight transform.
  revealGate?: boolean;
}) {
  const reducedMotion = useReducedMotion() ?? false;
  const timeline = React.useMemo(
    () => buildMonthlyTimeline({ dailyRows: rows, monthlySummaries, generatedAt, completeThrough, todayIsProvisional, monthRange }),
    [rows, monthlySummaries, generatedAt, completeThrough, todayIsProvisional, monthRange],
  );
  const dailyBlocks = React.useMemo(() => timeline.filter((block): block is MonthTimelineDailyBlock => block.kind === "daily"), [timeline]);
  const monthLookup = React.useMemo(() => new Map(timeline.map((block) => [block.month, block])), [timeline]);
  const cellIndex = React.useMemo(() => {
    const map = new Map<string, CalendarCellEntry>();
    for (const block of dailyBlocks) {
      block.cells.forEach((cell, cellIndexInMonth) => map.set(cell.date, { cell, block, cellIndexInMonth }));
    }
    return map;
  }, [dailyBlocks]);
  const levelsByDate = React.useMemo(() => {
    const map = new Map<string, number>();
    for (const block of dailyBlocks) {
      for (const [date, level] of valueLevels(block.cells)) map.set(date, level);
    }
    return map;
  }, [dailyBlocks]);
  const barRows = React.useMemo(() => buildBarRows(timeline), [timeline]);

  const [selectedDate, setSelectedDate] = React.useState<string | null>(null);
  const selected = selectedDate ? cellIndex.get(selectedDate) ?? null : null;

  // Which months have already scrolled into view once — gates the CSS-driven
  // per-cell reveal (tokens.css `[data-reveal]`) so a long scrolling calendar
  // never pays for one IntersectionObserver per day cell, only one per month
  // divider (see GridMonthCaption). Once a month is revealed it stays
  // revealed: a later SSE update to its cells must never flip this back and
  // replay the entrance animation (PLAN §3).
  const [revealedMonths, setRevealedMonths] = React.useState<ReadonlySet<string>>(() => new Set());
  const markRevealed = React.useCallback((month: string) => {
    setRevealedMonths((prev) => (prev.has(month) ? prev : new Set(prev).add(month)));
  }, []);

  // Which months show their day grid. Seeded from the newest months that have
  // real observed days and then owned by the reader — a later SSE update that
  // grows the timeline must not silently re-close a month they opened, nor
  // re-open one they closed, so this is state keyed off the default rather
  // than a value derived from `timeline` on every render.
  const [openedMonths, setOpenedMonths] = React.useState<ReadonlySet<string> | null>(null);
  const defaultExpanded = React.useMemo(() => new Set(defaultExpandedMonths(timeline)), [timeline]);
  // PLAN_UI_FIX_3 §8: the newest month with real observed days can never be
  // collapsed, so it is force-merged into whatever the reader's own
  // open/close choices produced. In practice it is already inside
  // `defaultExpanded` (it is exactly `defaultExpandedMonths`' own first
  // slot), so this only matters for a reader-owned `openedMonths` set that
  // predates the month becoming pinned — belt-and-braces, not the common case.
  const pinnedMonth = React.useMemo(() => pinnedExpandedMonth(timeline), [timeline]);
  const expandedMonths = React.useMemo(() => {
    const base = openedMonths ?? defaultExpanded;
    if (pinnedMonth === null || base.has(pinnedMonth)) return base;
    return new Set(base).add(pinnedMonth);
  }, [openedMonths, defaultExpanded, pinnedMonth]);
  const toggleMonth = React.useCallback((month: string) => {
    // The pinned month has no control wired to call this (GridMonthCaption
    // renders it as a plain div), but staying a no-op here too means nothing
    // upstream could ever accidentally collapse it.
    if (month === pinnedMonth) return;
    setOpenedMonths((prev) => {
      const next = new Set(prev ?? defaultExpanded);
      if (next.has(month)) next.delete(month); else next.add(month);
      return next;
    });
  }, [defaultExpanded, pinnedMonth]);

  const captionRefs = React.useRef(new Map<string, HTMLElement>());
  const registerCaptionRef = React.useCallback((month: string) => (node: HTMLElement | null) => {
    if (node) captionRefs.current.set(month, node); else captionRefs.current.delete(month);
  }, []);
  // PLAN_UI_FIX_3 §13.x ("expand the calendar, drop its own scrollport"):
  // this used to compute a manual scroll delta and call scrollTo on the
  // calendar's own bounded scrollport, because node.scrollIntoView() bubbles
  // through *every* scrollable ancestor — including the detail dialog's own
  // outer viewport — and dragged the whole dialog along too. Now that the
  // scrollport is gone, the dialog viewport *is* the one thing supposed to
  // move, so scrollIntoView is exactly right again. GridMonthCaption's own
  // scrollMarginTop already reserves the space this calendar's sticky
  // headers occupy, so the landing spot clears them instead of stopping
  // partway behind one.
  const scrollToMonth = React.useCallback((month: string) => {
    captionRefs.current.get(month)?.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
  }, [reducedMotion]);

  // Where this calendar's own sticky weekday header/month dividers must
  // offset from, to stack below whatever the dialog shell already sticks
  // above them instead of hiding behind it — see useStickyStackOffset.
  const calendarRootRef = React.useRef<HTMLDivElement | null>(null);
  const stickyOffsetPx = useStickyStackOffset(calendarRootRef);

  const contextValue = React.useMemo<CalendarGridContextValue>(() => ({
    domain, cellIndex, levelsByDate, monthLookup, reducedMotion, showCharge, expandedMonths, toggleMonth, pinnedMonth, stickyOffsetPx,
    revealGate, revealedMonths, markRevealed, registerCaptionRef, onSelectDate: setSelectedDate,
  }), [domain, cellIndex, levelsByDate, monthLookup, reducedMotion, showCharge, expandedMonths, toggleMonth, pinnedMonth, stickyOffsetPx, revealGate, revealedMonths, markRevealed, registerCaptionRef]);

  // The oldest rendered month anchors react-day-picker's numberOfMonths walk
  // forward. Controlled (not defaultMonth) so a timeline that later grows an
  // even-older month — a long-lived tab crossing into a new settled month —
  // is not silently stuck on whatever span was true at first mount; memoized
  // so the Date reference stays stable whenever the string itself doesn't
  // change. `reverseMonths` below only flips DOM/render order — confirmed
  // against react-day-picker's own getMonths, which reverses the
  // already-computed month array rather than walking it differently — so
  // this anchor stays on the oldest month regardless of which end renders
  // first.
  const oldestMonth = timeline.at(-1)?.month ?? null;
  const anchorMonth = React.useMemo(() => (oldestMonth ? monthStart(oldestMonth) : new Date()), [oldestMonth]);

  // PLAN_UI_FIX_4.MD §1: deliberately no initial-scroll effect here anymore.
  // One used to live at this spot (added for the household's "自动滚动肯定要
  // 啊，就是变成滚动详情页了呗" follow-up), written back when PLAN_UI_FIX_3 §6
  // still rendered months oldest-first and the newest month sat at the very
  // bottom of the whole timeline — without a forced scroll, opening a detail
  // dialog left the reader staring at ancient history. §13.x above
  // (`reverseMonths`) already reversed that render order back to
  // newest-first, which makes the newest month `timeline[0]` — the
  // calendar's own first block — for free. The old effect kept running
  // anyway, and its job had silently flipped from "scroll to the newest
  // month" to "scroll Dialog.Viewport past the headline number/balance card
  // and into the calendar", which was the actual "detail page doesn't open
  // at the top" bug this section fixes. There is nothing left for a
  // mount-time scroll to do — DOM order alone already puts the reader where
  // they need to be, so `Dialog.Viewport.scrollTop` stays 0 on open.
  // `scrollToMonth` below (the bar-chart jump) is a distinct, user-initiated
  // action and is unaffected.

  return (
    <div className="space-y-4" ref={calendarRootRef}>
      {timeline.length === 0 ? (
        <p className={cn(DETAIL_SURFACE, "p-6 text-center text-base text-[var(--muted)]")}>正在积累数据</p>
      ) : (
        <>
          <MonthlyUsageBars rows={barRows} domain={domain} showCharge={showCharge} onSelectMonth={scrollToMonth} />
          {/* PLAN_UI_FIX_3 §13.x: this used to be the calendar's own bounded
              max-h/overflow-y-auto scrollport — a second, nested scroll
              region inside the detail dialog that elderly users reported as
              too hard to operate. Dropped so the calendar renders in the
              dialog's own normal flow: one continuous scroll, Dialog.Viewport
              is the only scrolling ancestor, and useStickyStackOffset (above)
              is what keeps the weekday header and month dividers stacking
              below the dialog's own sticky title row instead of hiding
              behind it. The border/rounding stays, purely for visual framing
              consistent with every other bordered panel in this dialog
              (DetailSection and friends) — it is no longer a scroll
              boundary. `overflow-clip`, not `overflow-hidden`/`-auto`: the
              latter two each create a scroll container of their own, which
              would give this box's sticky descendants a new, non-scrolling
              nearest ancestor to pin against instead of Dialog.Viewport —
              the exact bug this whole change is undoing, just relocated one
              level down. `clip` keeps the rounded-corner clipping without
              creating that container (same reasoning as dashboard-
              overview.tsx's own DETAIL_DIALOG_SHELL, see its §7 comment). */}
          <div className="overflow-clip rounded-[20px] border border-[var(--border)]">
          <CalendarGridContext.Provider value={contextValue}>
            <DayPicker
              mode="single"
              locale={zhCN}
              month={anchorMonth}
              numberOfMonths={timeline.length}
              // PLAN_UI_FIX_3 §13.x reverts §6: the household decided the
              // calendar's own nested scrollport was the actual problem, not
              // the ordering — once the calendar is back in one continuous
              // dialog scroll, they want the pre-§6 layout back, newest month
              // on top. That alone puts the newest month at `timeline[0]` —
              // the calendar's own first rendered block — so "land on now"
              // is satisfied by render order the instant this mounts; see
              // PLAN_UI_FIX_4 §1 for why no scroll effect is needed (or
              // wanted) to do that job anymore.
              reverseMonths
              hideNavigation
              hideWeekdays
              showOutsideDays={false}
              components={{
                Months: GridMonths,
                Month: GridMonth,
                MonthGrid: GridMonthGrid,
                Weeks: GridWeeks,
                Week: GridWeek,
                MonthCaption: GridMonthCaption,
                Day: GridDay,
                DayButton: GridDayButton,
              }}
            />
          </CalendarGridContext.Provider>
          </div>
        </>
      )}

      <DayEnergyDialog
        cell={selected?.cell ?? null}
        displayStatus={selected ? dayCellDisplayStatus(selected.block, selected.cell) : "confirmed"}
        open={selected !== null}
        showCharge={showCharge}
        reducedMotion={reducedMotion}
        onClose={() => setSelectedDate(null)}
      />
    </div>
  );
}

function DayEnergyDialog({
  cell,
  displayStatus,
  open,
  showCharge,
  reducedMotion,
  onClose,
}: {
  cell: GridCalendarCell | null;
  displayStatus: DayCellDisplayStatus;
  open: boolean;
  showCharge: boolean;
  reducedMotion: boolean;
  onClose: () => void;
}) {
  const chargeLabel = cell?.chargeQuality === "ok" ? "当日电费" : cell?.chargeQuality === "estimated" ? "预计电费" : "电费待国网出账";
  const badgeVariant = BADGE_VARIANT_BY_STATUS[displayStatus];
  const badgeText = BADGE_TEXT_BY_STATUS[displayStatus];
  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <AnimatePresence>
        {open && cell ? (
          <Dialog.Portal keepMounted>
            <Dialog.Backdrop render={<motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />} className="fixed inset-0 z-[70] bg-slate-950/45 sm:backdrop-blur-[3px]" />
            <Dialog.Viewport className="fixed inset-0 z-[80] grid place-items-end p-3 pb-[max(12px,env(safe-area-inset-bottom))] sm:place-items-center sm:p-5">
              <Dialog.Popup
                aria-label={`${shortDate(cell.date)}用电详情`}
                render={<motion.div initial={reducedMotion ? false : { opacity: 0, y: 28, scale: 0.94 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 24, scale: 0.96 }} transition={reducedMotion ? { duration: 0 } : { type: "spring", bounce: 0.12, duration: 0.34 }} />}
                className="relative w-full max-w-md rounded-[28px] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-[var(--shadow-overlay)] outline-none sm:p-6"
              >
                <Dialog.Title className="pr-12 text-2xl font-bold tracking-[-0.025em]">{shortDate(cell.date)}用电详情</Dialog.Title>
                <Dialog.Close render={<Button variant="ghost" size="icon" className="absolute right-4 top-4" />}><X className="size-5" aria-hidden="true" /><span className="sr-only">关闭日期详情</span></Dialog.Close>
                {/* A day with no number must never put an em-dash next to a
                    unit and leave the reader to interpret it — "—度" was read
                    as "0度" and reported as such. Both no-number cases now say
                    what happened in a sentence instead, and both say the same
                    closing clause, because the one wrong reading is the same
                    one: that the household used no electricity that day.
                    Writing 0 here would also silently shrink the month total,
                    which is summed from the days that do have readings. */}
                {displayStatus === "not_connected" ? (
                  <p className="mt-5 rounded-[20px] bg-[var(--surface-muted)] p-4 text-base leading-relaxed text-[var(--muted)]">该日期早于设备接入，暂无数据，并非用电为零</p>
                ) : displayStatus === "missing" ? (
                  <p className="mt-5 rounded-[20px] bg-[var(--warning-soft)] p-4 text-base leading-relaxed text-[var(--warning-ink)]">这一天上游没有上报用电量，并非用电为零。前后有数据的日子仍然照常计入本月合计。</p>
                ) : (
                  <div className="mt-5 grid gap-3 sm:grid-cols-2">
                    <div className="rounded-[20px] bg-[var(--grid-surface)] p-4"><p className="text-base font-semibold text-[var(--muted)]">当日用电</p><p className="mt-2 text-3xl font-bold tabular-nums">{cell.kwh ?? "—"}<span className="ml-1.5 text-lg text-[var(--muted)]">度</span></p></div>
                    {showCharge ? <div className="rounded-[20px] bg-[var(--surface-muted)] p-4"><p className="text-base font-semibold text-[var(--muted)]">{chargeLabel}</p><p className="mt-2 text-3xl font-bold tabular-nums">{cell.chargeCny === null || cell.chargeCny === undefined ? "—" : `¥${cell.chargeCny}`}</p>{cell.chargeQuality === "estimated" ? <p className="mt-2 text-sm leading-relaxed text-[var(--muted)]">按最近已结算账单的稳定单位电价估算</p> : null}</div> : null}
                  </div>
                )}
                <div className="mt-4"><Badge variant={badgeVariant}>{badgeText}</Badge></div>
              </Dialog.Popup>
            </Dialog.Viewport>
          </Dialog.Portal>
        ) : null}
      </AnimatePresence>
    </Dialog.Root>
  );
}
