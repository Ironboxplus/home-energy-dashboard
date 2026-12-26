"use client";

import * as React from "react";
import { AnimatePresence, motion } from "motion/react";
import { CircleCheck, RefreshCw, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { reduceRefreshButton, refreshButtonLabel, type RefreshButtonState } from "@/domain/presentation/refresh-button-state";
import { AnimatedNumber } from "@/components/motion/animated-number";
import { MOTION_EASE } from "@/components/motion/transitions";

const RESET_AFTER_MS = 6_000;

type RefreshApiPayload = { sync_run_id: string; records_written: number };

/**
 * Renders the same copy as `refreshButtonLabel()` but swaps the literal
 * record count for the shared `<AnimatedNumber>` primitive so the written
 * count counts up rather than snapping in — used identically for both the
 * button's own label and the notice line below it, so the two never drift.
 */
function renderStatusContent(state: RefreshButtonState): React.ReactNode {
  if (state.status === "success") return <>已更新，写入 <AnimatedNumber value={state.recordsWritten} /> 条</>;
  return refreshButtonLabel(state);
}

/**
 * Manual refresh button for the bottom of the system status Sheet (PLAN_REFACTOR.MD
 * 4.4 / C5). Placed here rather than the home screen so an elderly user cannot
 * repeatedly tap it from the main view. The backend (POST /api/v1/refresh) is
 * already complete — same-origin check, real rate limiting, {sync_run_id,
 * records_written}, 429 and 503 paths — this wires the first real caller to it.
 */
export function RefreshButton() {
  const [state, setState] = React.useState<RefreshButtonState>({ status: "idle" });
  const resetTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearResetTimer = React.useCallback(() => {
    if (resetTimer.current) {
      clearTimeout(resetTimer.current);
      resetTimer.current = null;
    }
  }, []);

  const scheduleReset = React.useCallback(() => {
    clearResetTimer();
    resetTimer.current = setTimeout(() => setState((previous) => (previous.status === "loading" ? previous : { status: "idle" })), RESET_AFTER_MS);
  }, [clearResetTimer]);

  React.useEffect(() => clearResetTimer, [clearResetTimer]);

  const press = React.useCallback(async () => {
    setState((previous) => reduceRefreshButton(previous, { type: "press" }));
    clearResetTimer();
    try {
      const response = await fetch("/api/v1/refresh", { method: "POST" });
      if (response.status === 200) {
        const payload = await response.json() as RefreshApiPayload;
        setState((previous) => reduceRefreshButton(previous, { type: "success", recordsWritten: payload.records_written }));
      } else if (response.status === 429) {
        setState((previous) => reduceRefreshButton(previous, { type: "rate_limited" }));
      } else if (response.status === 503) {
        setState((previous) => reduceRefreshButton(previous, { type: "unavailable" }));
      } else {
        setState((previous) => reduceRefreshButton(previous, { type: "error" }));
      }
    } catch {
      setState((previous) => reduceRefreshButton(previous, { type: "error" }));
    } finally {
      scheduleReset();
    }
  }, [clearResetTimer, scheduleReset]);

  const loading = state.status === "loading";
  const isNotice = state.status !== "idle" && state.status !== "loading";
  const noticeTone = state.status === "success" ? "text-[var(--success-ink)]" : "text-[var(--warning-ink)]";

  return (
    <div className="mt-4">
      <Button
        type="button"
        variant="outline"
        size="default"
        className="w-full gap-2.5"
        onClick={() => void press()}
        disabled={loading}
        aria-live="polite"
        data-testid="refresh-button"
      >
        <AnimatePresence mode="wait" initial={false}>
          {state.status === "success" ? (
            <motion.span key="success" initial={{ opacity: 0, scale: 0.85 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.85 }} transition={{ duration: 0.18, ease: MOTION_EASE }}>
              <CircleCheck className="size-5 text-[var(--success-ink)]" aria-hidden="true" />
            </motion.span>
          ) : state.status === "rate_limited" || state.status === "unavailable" || state.status === "error" ? (
            <motion.span key="warning" initial={{ opacity: 0, scale: 0.85 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.85 }} transition={{ duration: 0.18, ease: MOTION_EASE }}>
              <TriangleAlert className="size-5 text-[var(--warning-ink)]" aria-hidden="true" />
            </motion.span>
          ) : (
            <motion.span key="idle" initial={{ opacity: 0, scale: 0.85 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.85 }} transition={{ duration: 0.18, ease: MOTION_EASE }}>
              <RefreshCw className={loading ? "size-5 animate-spin motion-reduce:animate-none" : "size-5"} aria-hidden="true" />
            </motion.span>
          )}
        </AnimatePresence>
        <span className="min-h-6">{state.status === "idle" ? "手动刷新数据" : loading ? "正在刷新…" : renderStatusContent(state)}</span>
      </Button>
      <div className="mt-2 min-h-6 text-center text-sm" role="status">
        <AnimatePresence mode="wait">
          {isNotice ? (
            <motion.p key={state.status} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.16, ease: MOTION_EASE }} className={noticeTone}>
              {renderStatusContent(state)}
            </motion.p>
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  );
}
