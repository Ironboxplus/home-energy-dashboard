"use client";

import * as React from "react";
import { animate, useReducedMotion } from "motion/react";
import { cn } from "@/lib/cn";
import { MOTION_EASE, MOTION_TWEEN_MS } from "@/components/motion/transitions";

function toNumeric(value: string | number | null): number | null {
  if (value === null) return null;
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

/**
 * The one animated-value primitive for every numeric readout that should
 * transition rather than snap: the home-screen balance line, TOU percentages,
 * yearly totals, plug temperature, the refresh button's written-row count.
 *
 * Renders "—" for `null` and never turns `null` into 0. A non-numeric string
 * is passed through verbatim rather than collapsed to "—", so a caller that
 * already formatted its own value does not silently lose it. Snaps instantly
 * under `prefers-reduced-motion`.
 *
 * Formats through `toLocaleString("zh-CN")` so large cumulative values (annual
 * kWh, annual CNY) get thousands separators. The unit is a separate muted span
 * matching the manually-written unit spans elsewhere in the app; it
 * deliberately does not set a font size, so it inherits whatever the caller
 * is using.
 *
 * `prefix` is the leading counterpart of `unit` — it exists for the four CNY
 * readouts (home balance line, account card, month charge, yearly charge)
 * that each wrapped this component in their own
 * `value === null ? "—" : <>¥<AnimatedNumber/></>` ternary. That hand-written
 * guard re-implemented the null handling this component already owns, and got
 * it subtly right four separate times; folding it in leaves one place where
 * "a missing amount shows no currency symbol" is decided. Unlike `unit` it is
 * not muted, matching the plain "¥" those call sites rendered.
 */
export function AnimatedNumber({
  value,
  unit,
  prefix,
  decimals = 0,
  className,
}: {
  value: string | number | null;
  unit?: string;
  prefix?: string;
  decimals?: number;
  className?: string;
}): React.ReactElement {
  const reducedMotion = useReducedMotion() ?? false;
  const numeric = toNumeric(value);
  const isNumeric = numeric !== null;
  const previousRef = React.useRef<number | null>(numeric);
  const [display, setDisplay] = React.useState<number | null>(numeric);

  React.useEffect(() => {
    if (numeric === null) {
      previousRef.current = null;
      setDisplay(null);
      return;
    }
    const from = previousRef.current ?? numeric;
    previousRef.current = numeric;
    if (reducedMotion || from === numeric) {
      setDisplay(numeric);
      return;
    }
    const controls = animate(from, numeric, {
      duration: MOTION_TWEEN_MS / 1000,
      ease: MOTION_EASE,
      onUpdate: (latest) => setDisplay(latest),
    });
    return () => controls.stop();
    // Intentionally keyed on the numeric target only: `from` is read via a ref
    // so a value that is mid-animation doesn't restart on every render.
  }, [numeric, reducedMotion]);

  const text = !isNumeric
    ? value === null ? "—" : String(value)
    : display === null ? "—" : display.toLocaleString("zh-CN", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });

  return (
    <span className={cn("tabular-nums", className)}>
      {isNumeric && prefix ? prefix : null}
      {text}
      {isNumeric && unit ? <span className="ml-1 font-normal text-[var(--muted)]">{unit}</span> : null}
    </span>
  );
}
