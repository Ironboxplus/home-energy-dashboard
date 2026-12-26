import type { ObservabilityEvent, ObservabilitySummary } from "@/contracts/observability";

export type Severity = "ok" | "warning" | "danger";

export function severityRank(value: Severity): number {
  return value === "danger" ? 2 : value === "warning" ? 1 : 0;
}

function maxSeverity(left: Severity, right: Severity): Severity {
  return severityRank(right) > severityRank(left) ? right : left;
}

/**
 * Folds a real observability component status into a severity that was
 * computed only from freshness/live-connection signals. Production has
 * reported `refresh: degraded / invalid_measurement` while the status pill
 * still read "运行正常" because statusItems() never consulted
 * observability.components at all (PLAN_REFACTOR.MD 1.4(c)/4.2). This only
 * ever upgrades toward the real signal, never downgrades an existing
 * danger/warning that came from a stronger source.
 */
export function foldComponentSeverity(
  severity: Severity,
  componentStatus: ObservabilitySummary["components"][number]["status"] | undefined,
): Severity {
  if (componentStatus === "unavailable") return maxSeverity(severity, "danger");
  if (componentStatus === "degraded") return maxSeverity(severity, "warning");
  return severity;
}

export function findComponentState(
  observability: ObservabilitySummary | null | undefined,
  component: ObservabilitySummary["components"][number]["component"] | undefined,
): ObservabilitySummary["components"][number] | undefined {
  if (!component || !observability) return undefined;
  return observability.components.find((entry) => entry.component === component);
}

/**
 * The source-attributed analog of findComponentState (PLAN_UI_FIX_2 §9.1):
 * looks up the most recent refresh.partial state for one upstream source
 * (state_grid / xiaomi_home) rather than the blended "refresh" component
 * aggregate, so a Xiaomi-side solar-guard rejection folds into the inverter
 * row's severity and never the grid row's.
 */
export function findSourceState(
  observability: ObservabilitySummary | null | undefined,
  source: ObservabilitySummary["refresh_sources"][number]["source"] | undefined,
): ObservabilitySummary["refresh_sources"][number] | undefined {
  if (!source || !observability) return undefined;
  return observability.refresh_sources.find((entry) => entry.source === source);
}

/**
 * Counts how many of the most recent events for `component` (optionally
 * further narrowed to one `source`) are non-success, walking back from the
 * newest event until the first matching success or the list ends. `events`
 * must already be ordered most-recent-first, exactly as GET
 * /api/v1/observability/events returns them.
 *
 * `source` is optional on the event shape (rather than Pick'd straight off
 * ObservabilityEvent, where it is required-but-nullable) so callers with
 * component-only event data — e.g. events that can never carry a source,
 * and this file's own pre-§9.1 tests — do not need to thread a `source:
 * null` through every fixture.
 */
export function consecutiveFailureCount(
  events: readonly { component: ObservabilityEvent["component"]; outcome: ObservabilityEvent["outcome"]; source?: ObservabilityEvent["source"] }[],
  component: ObservabilityEvent["component"],
  source?: ObservabilityEvent["source"],
): number {
  let count = 0;
  for (const event of events) {
    if (event.component !== component) continue;
    if (source !== undefined && event.source !== source) continue;
    if (event.outcome === "success") break;
    count += 1;
  }
  return count;
}

/**
 * Which failure-streak wording a status row should show (PLAN_UI_FIX_2
 * §9.3): "连续" (consecutive) is only idiomatic Chinese for two or more
 * occurrences -- "连续 1 次未成功" reads as broken to a native speaker, since
 * a single failure is not yet a streak. A pure decision, kept separate from
 * the JSX that renders it (which also needs the animated-number component
 * for "streak"), so the N=1-vs-N>=2 boundary is unit-testable on its own.
 */
export type FailureStreakWording = "none" | "single" | "streak";
export function describeFailureStreak(failures: number): FailureStreakWording {
  if (failures <= 0) return "none";
  return failures === 1 ? "single" : "streak";
}
