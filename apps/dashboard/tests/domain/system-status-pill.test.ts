import { describe, expect, it } from "vitest";
import { chainStatusItems, pillTrigger } from "@/features/overview/components/system-status-pill";
import type { LiveDashboardState } from "@/features/realtime/live-reducer";
import type { DashboardSnapshot } from "@/contracts/dashboard";
import type { ObservabilityEvent, ObservabilitySummary } from "@/contracts/observability";

const OBSERVED_AT = "2026-09-02T00:00:00.000Z";

function live(overrides: Partial<LiveDashboardState> = {}): LiveDashboardState {
  return {
    snapshot: null,
    browser: "live",
    collector: "live",
    sourceStatus: { state_grid: "available", xiaomi_home: "available" },
    lastHeartbeatAt: OBSERVED_AT,
    lastMeasurement: null,
    releaseId: "release-a",
    ...overrides,
  };
}

function snapshot(): DashboardSnapshot {
  return {
    schema_version: "1.0",
    snapshot_version: "a".repeat(64),
    generated_at: OBSERVED_AT,
    summary: { grid_yesterday_kwh: "4", grid_month_kwh: "40", grid_latest_settled_month_charge_cny: null, solar_energy_today_kwh: "2", solar_energy_month_kwh: "20", solar_power_w: "120" },
    series: { grid_daily: [], solar_daily: [], grid_monthly: [] },
    freshness: {
      state_grid: { status: "ok", source_updated_at: OBSERVED_AT, collected_at: OBSERVED_AT, persisted_quality: "ok" },
      xiaomi_home: { status: "ok", source_updated_at: OBSERVED_AT, collected_at: OBSERVED_AT, persisted_quality: "ok" },
    },
    sync: { last_sync_run_id: "run-1", status: "succeeded", last_success_at: OBSERVED_AT },
    domains: [],
    realtime: { solar_power_samples: [] },
  };
}

// Every refresh_sources entry is always present, mirroring the real
// repository query (REFRESH_SOURCE_STATE_QUERY always reports both sources).
function observabilityWith(...sources: ObservabilitySummary["refresh_sources"]): ObservabilitySummary {
  const bySource = new Map(sources.map((entry) => [entry.source, entry]));
  return {
    schema_version: "1.0",
    generated_at: OBSERVED_AT,
    components: [],
    minute_buckets: [],
    refresh_sources: [
      bySource.get("state_grid") ?? { source: "state_grid", status: "ok", observed_at: OBSERVED_AT, safe_error_code: null },
      bySource.get("xiaomi_home") ?? { source: "xiaomi_home", status: "ok", observed_at: OBSERVED_AT, safe_error_code: null },
    ],
  };
}

function refreshEvent(overrides: Partial<ObservabilityEvent> = {}): ObservabilityEvent {
  return {
    occurred_at: OBSERVED_AT,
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

function findItem(items: ReturnType<typeof chainStatusItems>, id: string) {
  const item = items.find((entry) => entry.id === id);
  if (!item) throw new Error(`no chain item with id ${id}`);
  return item;
}

describe("chainStatusItems (PLAN_UI_FIX_2 §12.1, §12.6): exactly three chains, each 正常/失败/待定 plus a last-success time", () => {
  it("reports all three chains ok, with no reason, when everything is live and refresh_sources are both ok", () => {
    const items = chainStatusItems(live(), snapshot(), observabilityWith(), []);
    expect(items.map((item) => item.id)).toEqual(["browser", "ha", "refresh"]);
    for (const item of items) {
      expect(item.state).toBe("ok");
      expect(item.reason).toBeNull();
    }
  });

  it("手机到看板 fails when the browser's own SSE stream is offline, with a reason derived from the live client state (no server round trip)", () => {
    const items = chainStatusItems(live({ browser: "offline" }), snapshot(), observabilityWith(), []);
    const browser = findItem(items, "browser");
    expect(browser.state).toBe("down");
    expect(browser.reason).toBe("手机网络已断开");
  });

  it("Home Assistant 连接 fails when the collector is blocked on auth, naming the real cause without any stored event", () => {
    const items = chainStatusItems(live({ collector: "blocked" }), snapshot(), observabilityWith(), []);
    const ha = findItem(items, "ha");
    expect(ha.state).toBe("down");
    expect(ha.reason).toBe("授权失效，需要重新配置");
  });

  // §12.6: MEASURED DEFECT this pins the fix for -- before the first
  // heartbeat, live.collector is `null` (see live-reducer.ts's
  // initialLiveState), and this must render as "pending", never "down".
  // Reporting 失败 off this client-invented placeholder was the exact §6.2
  // mistake one layer up, and produced a real false "Home Assistant 连接
  // 失败" on every page load until the first heartbeat arrived (up to 15s).
  it("Home Assistant 连接 is pending -- not down, no reason -- before any heartbeat has been observed yet", () => {
    const items = chainStatusItems(live({ collector: null }), snapshot(), observabilityWith(), []);
    const ha = findItem(items, "ha");
    expect(ha.state).toBe("pending");
    expect(ha.reason).toBeNull();
  });

  // PLAN_UI_FIX_2 §9.1/§18: a refresh degradation must be attributed to
  // whichever source actually produced it, never blamed on 国网 just because
  // it is listed first -- now expressed as the 数据刷新 row's own reason text
  // rather than a separate per-device row.
  it("attributes a xiaomi_home-sourced refresh degradation to 逆变器 in the 数据刷新 reason, not 国网", () => {
    const observability = observabilityWith({ source: "xiaomi_home", status: "degraded", observed_at: OBSERVED_AT, safe_error_code: "invalid_measurement" });
    const events = [refreshEvent({ source: "xiaomi_home", metric: "solar_daily_guard", failure_kind: "invalid" })];
    const items = chainStatusItems(live(), snapshot(), observability, events);
    const refresh = findItem(items, "refresh");
    expect(refresh.state).toBe("down");
    expect(refresh.reason).toBe("逆变器 · 日发电校验 · 数据异常");
  });

  it("attributes a state_grid-sourced refresh degradation to 国网", () => {
    const observability = observabilityWith({ source: "state_grid", status: "unavailable", observed_at: OBSERVED_AT, safe_error_code: "upstream_unavailable" });
    const events = [refreshEvent({ source: "state_grid", metric: "grid_energy_month_current", failure_kind: "unknown_upstream" })];
    const items = chainStatusItems(live(), snapshot(), observability, events);
    const refresh = findItem(items, "refresh");
    expect(refresh.state).toBe("down");
    expect(refresh.reason).toBe("国网 · 当月用电量 · 上游返回未知状态");
    expect(refresh.lastSuccessAt).toBe(OBSERVED_AT);
  });

  it("uses the failed source's last collected time instead of a newer global success from the healthy source", () => {
    const value = snapshot();
    value.freshness.state_grid.collected_at = "2026-09-04T00:48:59.020Z";
    value.freshness.xiaomi_home.collected_at = "2026-09-04T03:03:59.020Z";
    value.sync.last_success_at = "2026-09-04T03:03:59.020Z";
    const observability = observabilityWith({ source: "state_grid", status: "degraded", observed_at: "2026-09-04T03:03:59.024Z", safe_error_code: "upstream_unavailable" });
    const events = [refreshEvent({ source: "state_grid", metric: "grid_energy_daily", failure_kind: "unavailable" })];

    const refresh = findItem(chainStatusItems(live(), value, observability, events), "refresh");

    expect(refresh.lastSuccessAt).toBe("2026-09-04T00:48:59.020Z");
    expect(refresh.reason).toBe("国网 · 日用电 · 无法连接");
  });

  it("falls back to a generic 刷新失败 reason when the summary already reports a degraded source but the events list has not loaded yet", () => {
    const observability = observabilityWith({ source: "state_grid", status: "degraded", observed_at: OBSERVED_AT, safe_error_code: "invalid_measurement" });
    const items = chainStatusItems(live(), snapshot(), observability, []);
    expect(findItem(items, "refresh").reason).toBe("刷新失败");
  });

  it("treats a missing observability summary (not yet loaded) as both refresh_sources ok -- quiet, not a false failure", () => {
    const items = chainStatusItems(live(), snapshot(), null, []);
    expect(findItem(items, "refresh").state).toBe("ok");
  });

  // First-screen defect: initialLiveState starts at browser "connecting", which
  // used to be called "down" and rendered a red 1项异常 until the stream opened.
  it("手机到看板 is pending -- not down, no reason -- while the stream is making its first connection", () => {
    const browser = findItem(chainStatusItems(live({ browser: "connecting" }), snapshot(), observabilityWith(), []), "browser");
    expect(browser.state).toBe("pending");
    expect(browser.reason).toBeNull();
  });

  it("手机到看板 is down while reconnecting after a drop, with the network-interrupted reason", () => {
    const browser = findItem(chainStatusItems(live({ browser: "reconnecting" }), snapshot(), observabilityWith(), []), "browser");
    expect(browser.state).toBe("down");
    expect(browser.reason).toBe("网络中断，正在重连");
  });
});

describe("pillTrigger: header button states", () => {
  const items = (overrides: Partial<LiveDashboardState>) => chainStatusItems(live(overrides), snapshot(), observabilityWith(), []);

  it("shows 连接中 (neutral, not counted as 异常) on the first connect", () => {
    expect(pillTrigger(items({ browser: "connecting" })).kind).toBe("pending");
    expect(pillTrigger(items({ browser: "connecting" })).label).toBe("连接中");
    expect(pillTrigger(items({ collector: null })).kind).toBe("pending");
  });

  it("shows 运行正常 when everything is live", () => {
    expect(pillTrigger(items({}))).toMatchObject({ kind: "ok", label: "运行正常" });
  });

  it("counts reconnecting and offline as 异常", () => {
    expect(pillTrigger(items({ browser: "reconnecting" }))).toMatchObject({ kind: "down", label: "1项异常" });
    expect(pillTrigger(items({ browser: "offline" }))).toMatchObject({ kind: "down", label: "1项异常" });
  });

  it("a down chain wins over a pending one", () => {
    expect(pillTrigger(items({ browser: "offline", collector: null }))).toMatchObject({ kind: "down", label: "1项异常" });
  });
});
