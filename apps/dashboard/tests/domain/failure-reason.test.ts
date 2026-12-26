import { describe, expect, it } from "vitest";
import { describeFailureReason, latestFailureEvent } from "@/domain/presentation/failure-reason";
import type { ObservabilityEvent } from "@/contracts/observability";

function event(overrides: Partial<ObservabilityEvent> = {}): ObservabilityEvent {
  return {
    occurred_at: "2026-09-02T06:29:00.000Z",
    component: "refresh",
    event: "refresh.partial",
    outcome: "degraded",
    safe_error_code: null,
    source: null,
    metric: null,
    failure_kind: null,
    ...overrides,
  };
}

describe("describeFailureReason (PLAN_UI_FIX_2 §12.3): renders the structured triple as a Chinese sentence, never raw text", () => {
  it("joins source, metric label, and failure kind with middots -- the real §6.1 production shape", () => {
    const reason = describeFailureReason(event({ source: "state_grid", metric: "grid_energy_month_current", failure_kind: "unknown_upstream" }));
    expect(reason).toBe("国网 · 当月用电量 · 上游返回未知状态");
  });

  it("attributes a solar-daily-guard rejection to 逆变器, never 国网 (PLAN_UI_FIX_2 §9.1/§18)", () => {
    const reason = describeFailureReason(event({ source: "xiaomi_home", metric: "solar_daily_guard", failure_kind: "invalid" }));
    expect(reason).toBe("逆变器 · 日发电校验 · 数据异常");
  });

  it("falls back to the raw metric key for an unmapped metric rather than dropping it silently", () => {
    const reason = describeFailureReason(event({ source: "state_grid", metric: "some_future_metric", failure_kind: "invalid" }));
    expect(reason).toBe("国网 · some_future_metric · 数据异常");
  });

  it("falls back to safe_error_code when failure_kind is absent (e.g. an older-style component event)", () => {
    const reason = describeFailureReason(event({ component: "ha_websocket", source: null, metric: null, failure_kind: null, safe_error_code: "auth_invalid" }));
    expect(reason).toBe("授权失效");
  });

  it("describes a browser client error generically -- there is no metric or source for an uncaught JS exception", () => {
    const reason = describeFailureReason(event({ component: "observability", event: "browser.metric", source: null, metric: null, failure_kind: null, safe_error_code: null }));
    expect(reason).toBe("页面发生错误");
  });

  it("describes a browser sse_watchdog failure using its own 'stream' metric vocabulary", () => {
    const reason = describeFailureReason(event({ component: "observability", event: "browser.metric", source: null, metric: "stream", failure_kind: "unavailable" }));
    expect(reason).toBe("实时连接 · 无法连接");
  });

  it("never emits an empty string when nothing at all is known -- a non-browser event with no fields reads as 原因未知", () => {
    expect(describeFailureReason(event({ component: "database", event: "component.status" }))).toBe("原因未知");
  });
});

describe("latestFailureEvent: which event a chain's failure reason is read from", () => {
  it("returns the newest matching event when it is not a success", () => {
    const events: ObservabilityEvent[] = [
      event({ occurred_at: "3", component: "refresh", outcome: "degraded", source: "state_grid" }),
      event({ occurred_at: "2", component: "refresh", outcome: "degraded", source: "xiaomi_home" }),
      event({ occurred_at: "1", component: "refresh", outcome: "success", source: null }),
    ];
    expect(latestFailureEvent(events, "refresh")?.occurred_at).toBe("3");
  });

  it("narrows to one source when given, ignoring events from the other source", () => {
    const events: ObservabilityEvent[] = [
      event({ occurred_at: "2", component: "refresh", outcome: "degraded", source: "state_grid" }),
      event({ occurred_at: "1", component: "refresh", outcome: "degraded", source: "xiaomi_home" }),
    ];
    expect(latestFailureEvent(events, "refresh", "xiaomi_home")?.occurred_at).toBe("1");
  });

  it("returns null the moment the newest matching event is a success, even if older failures exist -- a recovered chain must go quiet", () => {
    const events: ObservabilityEvent[] = [
      event({ occurred_at: "2", component: "refresh", outcome: "success" }),
      event({ occurred_at: "1", component: "refresh", outcome: "degraded" }),
    ];
    expect(latestFailureEvent(events, "refresh")).toBeNull();
  });

  it("returns null when there is no matching event at all", () => {
    expect(latestFailureEvent([], "refresh")).toBeNull();
  });
});
