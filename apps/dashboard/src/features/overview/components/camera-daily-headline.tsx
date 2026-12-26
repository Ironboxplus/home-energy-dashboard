"use client";

import { useCameraDailyHeadline } from "@/features/camera/hooks/use-camera-daily-headline";

const EMPHASIS_CLASS = {
  normal: "text-[var(--foreground)] font-semibold",
  muted: "text-[var(--muted)]",
  // Same vocabulary camera-timeline.tsx's own EMPHASIS_CLASS uses for a
  // fault day -- a malfunction must look different from ordinary content on
  // the home card exactly as it does inside the dialog.
  alert: "text-[var(--warning-ink)] font-semibold",
} as const;

/**
 * PLAN_CAMERA.md §5.1's "卡片正文一句话" -- the sentence that was missing.
 * Before this, the day's narrative rendered ONLY inside the detail dialog
 * (features/camera/components/camera-timeline.tsx), gated on the dialog
 * being open; a viewer who never opened it never saw any of it. This is the
 * same sentence (presentDayNarrative's copy, the same fault-vs-quiet
 * distinction daily-narrative-status.ts already decided), shown directly on
 * the home card via its own independent read (use-camera-daily-headline.ts).
 *
 * Renders nothing at all -- not a placeholder -- while loading, while the
 * device is not yet approved, or on a read failure: an invented "读取中…"
 * line under a real snapshot photo would claim there is always something to
 * say, and the rule everywhere else in this codebase is the opposite (show
 * real data or show nothing, never a guessed value).
 */
export function CameraDailyHeadline({ refreshKey }: { refreshKey: string }) {
  const presentation = useCameraDailyHeadline(refreshKey);
  if (!presentation) return null;
  return (
    <div className="space-y-1">
      <p className="text-xs text-[var(--muted)]">昨天汇总</p>
      <p data-testid="camera-daily-headline" data-state={presentation.state} className={`whitespace-pre-line text-sm leading-snug ${EMPHASIS_CLASS[presentation.emphasis]}`}>
        {presentation.headline}
      </p>
    </div>
  );
}
