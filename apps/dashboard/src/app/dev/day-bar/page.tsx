import { notFound } from "next/navigation";
import { DayBarHarness } from "./day-bar-client";

// Read per request, like the other dev pages: the production image is the same
// build, and there this page must not exist.
export const dynamic = "force-dynamic";

/**
 * Hosts the real 全天 density bar (CameraTimelineDensity) on a fixed day so a
 * browser test can hold its thumb mid-day while the entries are re-read, the
 * way the open day is every 10 s. Only in a process started with
 * DASHBOARD_DAY_BAR_HARNESS=1.
 */
export default function DayBarPage() {
  if (process.env.DASHBOARD_DAY_BAR_HARNESS !== "1") notFound();
  return <DayBarHarness />;
}
