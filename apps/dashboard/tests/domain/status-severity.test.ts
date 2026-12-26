import { describe, expect, it } from "vitest";
import { consecutiveFailureCount, describeFailureStreak, findComponentState, foldComponentSeverity } from "@/domain/presentation/status-severity";
import type { ObservabilitySummary } from "@/contracts/observability";

function summaryWith(
  component: ObservabilitySummary["components"][number]["component"],
  status: ObservabilitySummary["components"][number]["status"],
): ObservabilitySummary {
  return {
    schema_version: "1.0",
    generated_at: "2026-09-01T00:00:00.000Z",
    components: [{ component, status, observed_at: "2026-09-01T00:00:00.000Z", safe_error_code: status === "ok" ? null : "invalid_measurement" }],
    minute_buckets: [],
    refresh_sources: [],
  };
}

describe("folding a real observability component status into pill severity (PLAN_REFACTOR.MD 1.4(c)/4.2)", () => {
  it("upgrades an 'ok' severity to 'warning' on the exact real production case: refresh degraded/invalid_measurement", () => {
    expect(foldComponentSeverity("ok", "degraded")).toBe("warning");
  });

  it("upgrades to 'danger' when the real component is unavailable, even over an existing warning", () => {
    expect(foldComponentSeverity("warning", "unavailable")).toBe("danger");
  });

  it("never downgrades an existing danger just because a component merely reports degraded", () => {
    expect(foldComponentSeverity("danger", "degraded")).toBe("danger");
  });

  it("leaves severity untouched when the component reports ok, or its status is unknown/absent", () => {
    expect(foldComponentSeverity("ok", "ok")).toBe("ok");
    expect(foldComponentSeverity("ok", undefined)).toBe("ok");
  });

  it("finds the matching real component row by id and returns undefined otherwise", () => {
    const summary = summaryWith("refresh", "degraded");
    expect(findComponentState(summary, "refresh")).toMatchObject({ status: "degraded", safe_error_code: "invalid_measurement" });
    expect(findComponentState(summary, "sse")).toBeUndefined();
    expect(findComponentState(null, "refresh")).toBeUndefined();
    expect(findComponentState(summary, undefined)).toBeUndefined();
  });
});

describe("consecutive failure count derived from real /api/v1/observability/events history", () => {
  it("counts back from the newest event until the first success for that component, ignoring other components", () => {
    const events = [
      { component: "refresh" as const, outcome: "degraded" as const },
      { component: "ha_websocket" as const, outcome: "failure" as const },
      { component: "refresh" as const, outcome: "degraded" as const },
      { component: "refresh" as const, outcome: "success" as const },
      { component: "refresh" as const, outcome: "degraded" as const },
    ];
    expect(consecutiveFailureCount(events, "refresh")).toBe(2);
  });

  it("returns 0 when the most recent event for the component was a success", () => {
    expect(consecutiveFailureCount([{ component: "refresh" as const, outcome: "success" as const }], "refresh")).toBe(0);
  });

  it("returns 0 for a component with no events at all", () => {
    expect(consecutiveFailureCount([], "sse")).toBe(0);
  });
});

describe("describeFailureStreak (PLAN_UI_FIX_2 §9.3): '连续' only reads as idiomatic Chinese for 2+ occurrences", () => {
  it("shows nothing for zero failures", () => {
    expect(describeFailureStreak(0)).toBe("none");
  });

  it("uses the singular '上次未成功' wording for exactly one failure -- not '连续 1 次'", () => {
    expect(describeFailureStreak(1)).toBe("single");
  });

  it("uses the '连续 N 次未成功' streak wording starting at two failures, and stays 'streak' for larger N", () => {
    expect(describeFailureStreak(2)).toBe("streak");
    expect(describeFailureStreak(14)).toBe("streak");
  });
});
