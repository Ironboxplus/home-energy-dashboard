"use client";

import type * as React from "react";
import { ChevronRight, TriangleAlert } from "lucide-react";
import { motion } from "motion/react";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/cn";
import { AnimatedNumber } from "@/components/motion/animated-number";
import { motionTransition } from "@/components/motion/transitions";

export type EnergyDomainId = "state-grid" | "solar-inverter" | "solar-forecast" | "camera";
const MotionCard = motion.create(Card);
// The card half of the shared-layout morph. Resolved with reducedMotion=false
// rather than via useReducedMotion() because this card sits inside
// <MotionConfig reducedMotion="user">, which already collapses the animation
// for users who ask for that — reading the preference here too would be a
// second, redundant source of truth. The dialog half in dashboard-overview.tsx
// must stay on this same tween or the two ends of the morph disagree.
const morphTransition = motionTransition(false);

// OVERVIEW.md core scenario #3: "当前余额或应交金额" belongs on the home
// screen itself, not buried in the detail view. Severity escalates to
// warning (icon + color, never color alone) when a real owe or penalty
// amount is present.
//
// PLAN_UI_FIX_4 §3: the plain balance now lives in the card's primary number
// (primaryValue/primaryPrefix below), so this slot's only remaining job is
// the warning line — a real positive 欠费/滞纳金 amount. The caller no longer
// produces a "normal" BalanceLine for the plain-balance case (it would just
// repeat the primary number), but the type keeps both severities so a future
// caller isn't forced to invent a warning-only shape.
// One cell of the full-width stat strip under the headline number. `note` is an
// optional second line (e.g. last month's "约xx元" estimate) -- kept as its own
// field so the qualifier stays attached to the thing it qualifies.
export type SecondaryItem = { label: string; value: string; note?: string };

// Tailwind needs the class names spelled out statically, hence a lookup rather
// than a template string. Grid, not flex-wrap: equal columns are what stop a
// CJK value like "0度" from breaking between "0" and "度" -- that was the
// user's "本月用电 0度" report (the 度 landed alone on the next line).
const STRIP_COLUMNS: Record<number, string> = { 1: "grid-cols-1", 2: "grid-cols-2", 3: "grid-cols-3" };

export type BalanceLine = { label: string; valueCny: string | null; severity: "normal" | "warning" };

// Each domain's tinted surface. Exported because the expanded detail dialog in
// dashboard-overview.tsx is the other half of this card's shared-layout morph
// and must land on the identical tint — it previously carried three
// copy-pasted full-length class strings that differed only in this one token.
export const DOMAIN_SURFACE_CLASS: Record<EnergyDomainId, string> = {
  "state-grid": "bg-[var(--grid-surface)]",
  "solar-inverter": "bg-[var(--inverter-surface)]",
  "solar-forecast": "bg-[var(--forecast-surface)]",
  camera: "bg-[var(--camera-surface)]",
};
const BADGE_VARIANT: Record<EnergyDomainId, "grid" | "inverter" | "forecast" | "camera"> = {
  "state-grid": "grid",
  "solar-inverter": "inverter",
  "solar-forecast": "forecast",
  camera: "camera",
};

export function EnergyDomainCard({
  id,
  title,
  titleBadge,
  primaryLabel,
  primaryValue,
  primaryPrefix,
  primaryDecimals,
  unit,
  secondaryItems,
  balance,
  recency,
  recencyWarning = false,
  chart,
  cover,
  onPrefetch,
  onOpen,
}: {
  id: EnergyDomainId;
  title: string;
  // A caveat about the whole card's figures (e.g. the inverter's "仅大逆变器"),
  // sat beside the title rather than in the recency slot, which stays about
  // freshness only. The caller renders null when there is nothing to say.
  titleBadge?: React.ReactNode;
  // Optional because the camera domain (PLAN_CAMERA.md §4) has no number to
  // headline — "what does the camera see right now" isn't a quantity, it's a
  // picture, which `cover` below carries instead. The three energy domains
  // keep passing all of these exactly as before.
  primaryLabel?: string;
  primaryValue?: string | null;
  // The state-grid card's primary number is money (¥ prefix, two decimals),
  // not energy (a trailing "度"/"W" unit) — prefix and suffix are mutually
  // exclusive, so passing primaryPrefix routes the number through
  // AnimatedNumber (for its decimals handling) and suppresses the `unit`
  // suffix span. Domains that don't pass it (inverter, forecast) keep the
  // exact plain-text rendering they always had.
  primaryPrefix?: string;
  primaryDecimals?: number;
  unit?: string;
  secondaryItems?: SecondaryItem[];
  balance?: BalanceLine;
  recency: string;
  recencyWarning?: boolean;
  chart?: React.ReactNode;
  // Replaces the whole number/secondary-items/chart block with a single
  // full-width slot — used by the camera domain's static snapshot cover
  // (PLAN_CAMERA.md §4). Title, badge and the open affordance are unchanged:
  // every domain still morphs the same way and still says the same "how
  // fresh is this" thing in the same top-right badge.
  cover?: React.ReactNode;
  // Fired on pointerdown, before the click that calls onOpen: the caller warms
  // the lazily-loaded detail chunks so the first tap is not slower.
  onPrefetch?: () => void;
  onOpen: () => void;
}) {
  const surfaceClass = DOMAIN_SURFACE_CLASS[id];
  return (
    <MotionCard
      data-testid={`domain-card-${id}`}
      layoutId={`domain-shell-${id}`}
      transition={morphTransition}
      className={`relative isolate overflow-hidden ${surfaceClass} will-change-transform [backface-visibility:hidden] [transform:translateZ(0)]`}
    >
      <div className={`absolute inset-0 -z-10 rounded-[inherit] ${surfaceClass}`} />
      <motion.button
        type="button"
        whileTap={{ scale: 0.988 }}
        onPointerDown={onPrefetch}
        onClick={onOpen}
        className="relative grid min-h-12 w-full grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-3 p-4 text-left outline-none focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] sm:p-5"
        aria-label={`打开${title}详情`}
      >
        {/* PLAN_UI_FIX_4 §2: measured with a real instrumented timeline
            (see the delivery report) — during the ~300ms shell morph the
            card and dialog rects have different aspect ratios, so motion
            applies a non-uniform scale (scaleX != scaleY) to get from one to
            the other. A plain (non-motion) descendant inherits that raw
            transform and visibly warps for the whole animation, snapping to
            its true proportions only in the final frame — the "re-rendered"
            flash PLAN_UI_FIX_4.MD §2 describes. `layout` (no layoutId — this
            element isn't flying to a separately-tracked target, it just
            needs Motion's automatic inverse-scale correction so it stays
            undistorted while riding along inside the transforming shell) plus
            the same `morphTransition` the shell itself uses fixes that. */}
        {/* flex-wrap so a narrow phone drops the badge under the title instead
            of squeezing the recency badge; spacing is the badge's own margin,
            not flex `gap`, which Chrome 74 (荣耀 9X WebView) does not support. */}
        <div className="flex min-w-0 flex-wrap items-center">
          <motion.h2 layout transition={morphTransition} className="text-xl font-bold tracking-[-0.02em]">{title}</motion.h2>
          {titleBadge}
        </div>
        <Badge variant={recencyWarning ? "warning" : BADGE_VARIANT[id]} className="max-w-[55vw]">
          {/* `truncate` on the inline-flex Badge itself never ellipsizes: the
              text is an anonymous flex item. The inner span is what shrinks. */}
          <span className="min-w-0 truncate">{recency}</span>
        </Badge>

        {cover ? (
          <div className="col-span-2">{cover}</div>
        ) : (
          <>
            <div className="min-w-0 self-center">
              <motion.p layout transition={morphTransition} className="text-base font-semibold text-[var(--muted)]">{primaryLabel}</motion.p>
              <motion.p layout transition={morphTransition} className="mt-1 text-[clamp(1.9rem,9vw,2.5rem)] font-bold tracking-[-0.04em] tabular-nums">
                {primaryPrefix ? <AnimatedNumber value={primaryValue ?? null} prefix={primaryPrefix} decimals={primaryDecimals ?? 0} /> : (primaryValue ?? "—")}
                {!primaryPrefix && primaryValue !== null && primaryValue !== undefined ? <span className="ml-1.5 text-xl font-semibold tracking-normal text-[var(--muted)]">{unit}</span> : null}
              </motion.p>
            </div>
            <div className="flex min-w-[108px] max-w-[172px] items-end justify-end self-stretch pr-5 sm:min-w-[170px] sm:max-w-[230px]">
              <div className="h-16 w-full" aria-hidden="true">{chart}</div>
            </div>
            {/* Stat strip: full width under the number + chart row instead of
                being squeezed into the left column beside the chart. Each
                cell is label over value, the value `whitespace-nowrap` so a
                number never separates from its unit. `motion.*` + `layout` +
                the shell's morphTransition, like the siblings above, so the
                text doesn't warp under the shell's non-uniform morph scale.
                `pr-4` keeps the last column clear of the corner chevron. */}
            {secondaryItems && secondaryItems.length > 0 ? (
              <motion.div layout transition={morphTransition} className={cn("col-span-2 grid gap-x-2 pr-4", STRIP_COLUMNS[Math.min(secondaryItems.length, 3)])}>
                {secondaryItems.map((item) => (
                  <div key={`${item.label}-${item.value}`} className="min-w-0">
                    <p className="whitespace-nowrap text-sm text-[var(--muted)]">{item.label}</p>
                    <p className="whitespace-nowrap text-base font-bold tabular-nums text-[var(--foreground)]">{item.value}</p>
                    {item.note ? <p className="whitespace-nowrap text-sm text-[var(--muted)]">{item.note}</p> : null}
                  </div>
                ))}
              </motion.div>
            ) : null}
            {balance ? (
              <motion.p layout transition={morphTransition} className={cn("col-span-2 flex items-center gap-1.5 text-base font-semibold", balance.severity === "warning" ? "text-[var(--warning-ink)]" : "text-[var(--muted)]")}>
                {balance.severity === "warning" ? <TriangleAlert className="size-4 shrink-0" aria-hidden="true" /> : null}
                <span>{balance.label}</span>
                <strong className="font-bold tabular-nums text-[var(--foreground)]">
                  <AnimatedNumber value={balance.valueCny} prefix="¥" decimals={2} />
                </strong>
              </motion.p>
            ) : null}
          </>
        )}
        <ChevronRight className="absolute right-3 bottom-4 size-5 text-[var(--muted)]" aria-hidden="true" />
      </motion.button>
    </MotionCard>
  );
}
