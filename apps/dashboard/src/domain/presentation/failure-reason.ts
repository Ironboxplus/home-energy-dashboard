import type { ObservabilityEvent, ObservableSource } from "@/contracts/observability";
import type { ObservabilityFailureKind } from "@/domain/refresh-outcome";

// Pure translation from the structured, safe-to-publish triple an event
// carries (source / metric / failure_kind) into the Chinese sentence the
// status panel shows when a chain has failed (PLAN_UI_FIX_2 §12.3). The
// route this data comes from has no authentication (assertSameOrigin only),
// so everything here is drawn from our own closed vocabulary -- never an
// entity id, household value, or the raw zod/exception message that
// produced the failure.

export const FAILURE_SOURCE_LABEL: Record<ObservableSource, string> = {
  state_grid: "国网",
  xiaomi_home: "逆变器",
};

// Every metric key any refresh.partial event can currently carry (see the
// outcomeFor() list in refresh-energy-data.ts), plus solar_daily_guard (the
// synthetic entry mergeSolarGuardOutcome folds in) and "stream" (the one
// metric value a browser sse_watchdog event carries, from
// browser-observability.ts's own BrowserMetric union). An unmapped metric
// falls back to its raw key -- still safe, since metric is always drawn from
// this same fixed, our-own vocabulary, never free text.
export const FAILURE_METRIC_LABEL: Record<string, string> = {
  grid_energy_daily: "日用电",
  grid_energy_monthly: "月用电汇总",
  grid_energy_month_current: "当月用电量",
  grid_energy_year_current: "年度用电",
  grid_charge_year_current: "年度电费",
  grid_balance: "账户余额",
  grid_tou_daily: "峰谷用电",
  solar_energy_daily: "日发电量",
  solar_energy_daily_history: "历史日发电量",
  solar_energy_today: "今日发电",
  solar_energy_month: "本月发电",
  solar_energy_monthly: "月发电汇总",
  solar_power_now: "实时功率",
  solar_power_watchdog: "功率上报",
  inverter_temperature: "逆变器温度",
  solar_daily_guard: "日发电校验",
  stream: "实时连接",
};

export const FAILURE_KIND_LABEL: Record<ObservabilityFailureKind, string> = {
  unknown_upstream: "上游返回未知状态",
  invalid: "数据异常",
  unavailable: "无法连接",
  empty: "暂无数据",
};

// Fallback for events that predate failure_kind or come from a component
// that only ever carries the older, coarser safe_error_code (e.g.
// ha_websocket auth failures) -- kept intentionally small since failure_kind
// is now the primary vocabulary (PLAN_UI_FIX_2 §12.4).
const SAFE_ERROR_CODE_LABEL: Partial<Record<NonNullable<ObservabilityEvent["safe_error_code"]>, string>> = {
  upstream_unavailable: "上游无响应",
  invalid_measurement: "数据异常",
  auth_invalid: "授权失效",
  refresh_failed: "刷新失败",
  storage_unavailable: "存储不可用",
};

/**
 * Renders the one-line "why" a failed chain shows (PLAN_UI_FIX_2 §12.3):
 * "{来源} · {指标} · {原因}", degrading gracefully as fields are absent. A
 * browser-reported client error carries none of the three (there is no
 * specific metric or upstream source for an uncaught JS exception), so that
 * case gets its own generic sentence instead of an empty string.
 */
export function describeFailureReason(event: Pick<ObservabilityEvent, "event" | "source" | "metric" | "failure_kind" | "safe_error_code">): string {
  const parts: string[] = [];
  if (event.source) parts.push(FAILURE_SOURCE_LABEL[event.source]);
  if (event.metric) parts.push(FAILURE_METRIC_LABEL[event.metric] ?? event.metric);
  const cause = event.failure_kind ? FAILURE_KIND_LABEL[event.failure_kind] : event.safe_error_code ? (SAFE_ERROR_CODE_LABEL[event.safe_error_code] ?? null) : null;
  if (cause) parts.push(cause);
  if (parts.length > 0) return parts.join(" · ");
  return event.event === "browser.metric" ? "页面发生错误" : "原因未知";
}

/**
 * Finds the event this chain's failure reason should be read from: the
 * newest event matching `component` (optionally narrowed to one `source`),
 * walking newest-first exactly like consecutiveFailureCount. Returns null
 * both when there is no matching event at all and when the newest matching
 * event was itself a success -- in both cases there is nothing to report,
 * which is what lets a row stay quiet the moment it recovers.
 */
export function latestFailureEvent(
  events: readonly ObservabilityEvent[],
  component: ObservabilityEvent["component"],
  source?: ObservabilityEvent["source"],
): ObservabilityEvent | null {
  for (const event of events) {
    if (event.component !== component) continue;
    if (source !== undefined && event.source !== source) continue;
    return event.outcome === "success" ? null : event;
  }
  return null;
}
