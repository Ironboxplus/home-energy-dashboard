import "server-only";

import type { ObservabilityEvent } from "@/contracts/observability";
import { getObservabilityRepository } from "@/server/observability";

type Component = ObservabilityEvent["component"];
type Outcome = ObservabilityEvent["outcome"];

/**
 * The one shared recordDuration timing helper (PLAN_REFACTOR.MD 1.4/4.1).
 * Before this package, only the "api" HTTP wrapper ever called
 * ObservabilityRepository.recordDuration — ha_websocket, sse and refresh
 * never did, so their minute_buckets were permanently empty. Every real
 * caller (the API request wrapper, the HA WebSocket collector, the SSE
 * broker, and refresh execution) now goes through this single helper instead
 * of a hand-rolled try/catch per call site, so there is exactly one place
 * that turns a real duration into a bucket and exactly one place a
 * diagnostics-storage failure is swallowed instead of breaking the real
 * caller it is instrumenting.
 */
export function recordObservedDuration(input: { component: Component; outcome: Outcome; durationMs: number; occurredAt?: string }): void {
  try {
    getObservabilityRepository().recordDuration({
      occurredAt: input.occurredAt ?? new Date().toISOString(),
      component: input.component,
      outcome: input.outcome,
      durationMs: input.durationMs,
    });
  } catch {
    // The separate diagnostics store must never affect the real caller.
  }
}

/** Convenience form for the common "measure from a start timestamp" shape. */
export function recordObservedDurationSince(component: Component, outcome: Outcome, startedAt: number): void {
  recordObservedDuration({ component, outcome, durationMs: Date.now() - startedAt });
}
