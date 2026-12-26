import type * as React from "react";
import { cn } from "@/lib/cn";

/**
 * The one panel surface used by every block inside a domain detail view: the
 * account/yearly/temperature cards, the TOU breakdown, the calendar and its
 * month statistics, and every section of the solar-forecast board.
 *
 * Three packages were developed in parallel and each wrote this same
 * rounded-border-surface trio out by hand, so the app had seventeen literal
 * copies of one visual decision (JOURNAL.md 全局产品原则: "同类 UI 必须由可复用
 * 组件构成，统一圆角、色阶、字体、间距…不能一块一个临时风格"). It is deliberately
 * distinct from `Card` in card.tsx, which is the *home screen* surface — 24px
 * radius plus a drop shadow — whereas panels nested inside an already-elevated
 * detail dialog are flat and 20px.
 *
 * Padding is intentionally NOT baked in. The real call sites use four
 * different padding ramps (p-4 sm:p-5, p-3 sm:p-5, p-2 sm:p-4, p-4, p-6), and
 * a baked-in default would leave a caller that only overrides `p-*` silently
 * inheriting the default's `sm:p-*` at the breakpoint. Every caller states its
 * own padding.
 */
export const DETAIL_SURFACE = "rounded-[20px] border border-[var(--border)] bg-[var(--surface)]";

export function DetailSection({ className, ...props }: React.ComponentProps<"section">) {
  return <section className={cn(DETAIL_SURFACE, className)} {...props} />;
}

/**
 * The shared "there is nothing to draw yet" line — used where a chart or panel
 * has real data pending rather than missing (still accumulating power samples,
 * tomorrow's forecast not generated yet, detail still loading). Each package
 * had written the same centred muted paragraph; the caller supplies the height
 * it needs to reserve so the surrounding layout does not jump.
 *
 * This states that data is pending. It never stands in for a reading: a
 * missing measurement renders as "—" via `AnimatedNumber`, never as 0.
 */
export function SectionPlaceholder({ className, ...props }: React.ComponentProps<"p">) {
  return <p className={cn("grid place-items-center text-base text-[var(--muted)]", className)} {...props} />;
}
