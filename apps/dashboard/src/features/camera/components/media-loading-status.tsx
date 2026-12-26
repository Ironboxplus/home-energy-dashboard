"use client";

import * as React from "react";
import { Loader2 } from "lucide-react";
import { formatWaited } from "@/domain/camera/media-loading-status";

/**
 * The inside of a loading overlay for live preview and recording playback:
 * the headline each surface already had (kept verbatim -- e2e locates those
 * exact sentences), the step currently running (domain/camera/
 * media-loading-status.ts), and a seconds-waited counter.
 *
 * The spinner and the ticking counter are the point, not decoration: a page
 * that has not changed for ten seconds is indistinguishable from a frozen one,
 * which is what the user reported. `motion-safe:` keeps the spinner still for
 * a reduced-motion viewer; the counter still ticks, since it is information,
 * not animation.
 *
 * `startedAt` is a Date.now() reading owned by the caller and reset whenever
 * a genuinely new attempt starts, so the counter measures the attempt the
 * viewer is actually waiting on.
 */
export function MediaLoadingStatus({ headline, detail, startedAt, testId }: { headline: string; detail: string | null; startedAt: number; testId?: string }) {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  const waited = formatWaited(now - startedAt);

  return (
    <div className="flex max-w-md flex-col items-center gap-2 text-center" role="status" aria-live="polite" data-testid={testId}>
      <p className="flex items-center gap-2 text-base font-semibold text-white">
        <Loader2 className="size-4 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
        {headline}
      </p>
      {detail ? <p className="text-sm text-slate-200" data-testid={testId ? `${testId}-detail` : undefined}>{detail}</p> : null}
      {waited ? <p className="text-xs tabular-nums text-slate-300">{waited}</p> : null}
    </div>
  );
}
