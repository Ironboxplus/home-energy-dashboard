"use client";

import * as React from "react";
import { motion, useReducedMotion } from "motion/react";
import { motionTransition, staggerDelay } from "@/components/motion/transitions";

/**
 * Wraps one block (a month block, a day cell, a chart, a status row) so it
 * animates in as it scrolls into view, staggered by `index`. Transform and
 * opacity only — composite-layer friendly, no layout thrash — with a single
 * `whileInView` per wrapped block rather than per-frame JS work, and a plain
 * non-animated `<div>` under `prefers-reduced-motion`. `viewport.once` keeps a
 * long scrolling calendar cheap: each block animates in exactly once and never
 * re-triggers.
 *
 * The root is always a `<div>`, which does rule it out as a direct child of a
 * `<ul>`. It is *not* ruled out as a flex item: DailyForecastBars in
 * solar-forecast-detail-view.tsx uses it for exactly that, passing the flex
 * classes through `className` so the wrapper itself is the flex item.
 *
 */
export function StaggerReveal({
  index,
  children,
  className,
}: {
  index: number;
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  const reducedMotion = useReducedMotion() ?? false;
  const transition = motionTransition(reducedMotion);

  if (reducedMotion) {
    return <div className={className}>{children}</div>;
  }

  return (
    <motion.div
      className={className}
      initial={{ opacity: 0, y: 8 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: "0px 0px -10% 0px" }}
      transition={{ ...transition, delay: staggerDelay(index, reducedMotion) }}
      style={{ willChange: "transform, opacity" }}
    >
      {children}
    </motion.div>
  );
}
