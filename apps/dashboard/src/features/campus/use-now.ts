"use client";

import * as React from "react";

/**
 * The current time, re-read every `intervalMs` so relative times ("3分钟前")
 * keep moving while a page sits open. Null until mounted: SSR and the first
 * client render must agree, and household devices' clocks do not.
 */
export function useNow(intervalMs = 30_000): Date | null {
  const [now, setNow] = React.useState<Date | null>(null);
  React.useEffect(() => {
    setNow(new Date());
    const timer = window.setInterval(() => setNow(new Date()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}
