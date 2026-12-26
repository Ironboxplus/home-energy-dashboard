export type RefreshButtonState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "success"; recordsWritten: number }
  | { status: "rate_limited" }
  | { status: "unavailable" }
  | { status: "error" };

export type RefreshButtonEvent =
  | { type: "press" }
  | { type: "success"; recordsWritten: number }
  | { type: "rate_limited" }
  | { type: "unavailable" }
  | { type: "error" }
  | { type: "reset" };

/**
 * Pure state machine for the manual refresh button (PLAN_REFACTOR.MD 4.4/C5).
 * The backend (`POST /api/v1/refresh`) is complete — same-origin check, real
 * rate limiting, `{sync_run_id, records_written}` on success, 429 and 503
 * failure paths — but nothing in the frontend called it. This machine is
 * deliberately free of fetch/DOM so it can be unit tested without a network.
 */
export function reduceRefreshButton(state: RefreshButtonState, event: RefreshButtonEvent): RefreshButtonState {
  if (event.type === "press") return state.status === "loading" ? state : { status: "loading" };
  if (event.type === "reset") return { status: "idle" };
  if (state.status !== "loading") return state;
  switch (event.type) {
    case "success": return { status: "success", recordsWritten: event.recordsWritten };
    case "rate_limited": return { status: "rate_limited" };
    case "unavailable": return { status: "unavailable" };
    case "error": return { status: "error" };
  }
}

export function refreshButtonLabel(state: RefreshButtonState): string {
  switch (state.status) {
    case "idle": return "手动刷新数据";
    case "loading": return "正在刷新…";
    case "success": return `已更新，写入 ${state.recordsWritten} 条`;
    case "rate_limited": return "刚刚已刷新，请稍后再试";
    case "unavailable": return "上游暂未响应，仍显示最近数据";
    case "error": return "刷新未成功，请稍后再试";
  }
}
