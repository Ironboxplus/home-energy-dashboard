"use client";

import * as React from "react";
import { CameraTimelineDensity } from "@/features/camera/components/camera-timeline-density";
import type { TimelineEntry } from "@/domain/camera/timeline-coverage";

const DAY_START = Date.UTC(2026, 9, 9, 0, 0, 0);
const HOUR = 3_600_000;

/** A day of recordings up to `endMs`, built fresh on every call like each re-read of the day is. */
function dayEntries(endMs: number): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  let cursor = DAY_START;
  while (cursor < endMs) {
    const recordedEnd = Math.min(endMs, cursor + HOUR / 2);
    entries.push({ kind: "recorded", start: cursor, end: recordedEnd, narration: "pending", sentences: [], segmentCount: 1 });
    const quietEnd = Math.min(endMs, recordedEnd + HOUR / 2);
    if (quietEnd > recordedEnd) entries.push({ kind: "no-recording", start: recordedEnd, end: quietEnd });
    cursor = quietEnd;
  }
  return entries;
}

export function DayBarHarness() {
  const params = typeof window === "undefined" ? new URLSearchParams() : new URLSearchParams(window.location.search);
  const refreshMs = Number(params.get("refreshMs") ?? "700");
  const [endMs, setEndMs] = React.useState(DAY_START + 20 * HOUR);
  const [reads, setReads] = React.useState(0);
  // Every tick hands the bar a new entries array with the day a minute longer, as a re-read does.
  React.useEffect(() => {
    if (!(refreshMs > 0)) return;
    const timer = window.setInterval(() => {
      setEndMs((current) => current + 60_000);
      setReads((current) => current + 1);
    }, refreshMs);
    return () => window.clearInterval(timer);
  }, [refreshMs]);
  const entries = React.useMemo(() => dayEntries(endMs), [endMs]);
  return (
    <main className="mx-auto max-w-md px-4 py-10">
      <p data-testid="day-bar-reads" data-reads={reads} className="mb-4 text-sm">re-reads: {reads}</p>
      <CameraTimelineDensity entries={entries} reducedMotion />
    </main>
  );
}
