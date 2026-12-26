import { describe, expect, it } from "vitest";
import { refreshButtonLabel, reduceRefreshButton, type RefreshButtonState } from "@/domain/presentation/refresh-button-state";

describe("manual refresh button state machine (PLAN_REFACTOR.MD 4.4 / C5)", () => {
  it("goes idle -> loading on press", () => {
    const state = reduceRefreshButton({ status: "idle" }, { type: "press" });
    expect(state).toEqual({ status: "loading" });
  });

  it("ignores a second press while already loading", () => {
    const loading: RefreshButtonState = { status: "loading" };
    expect(reduceRefreshButton(loading, { type: "press" })).toBe(loading);
  });

  it("goes loading -> success with the real records_written count", () => {
    const state = reduceRefreshButton({ status: "loading" }, { type: "success", recordsWritten: 49 });
    expect(state).toEqual({ status: "success", recordsWritten: 49 });
  });

  it("goes loading -> rate_limited on a real 429", () => {
    expect(reduceRefreshButton({ status: "loading" }, { type: "rate_limited" })).toEqual({ status: "rate_limited" });
  });

  it("goes loading -> unavailable on a real 503", () => {
    expect(reduceRefreshButton({ status: "loading" }, { type: "unavailable" })).toEqual({ status: "unavailable" });
  });

  it("goes loading -> error on any other failure and resets back to idle", () => {
    expect(reduceRefreshButton({ status: "loading" }, { type: "error" })).toEqual({ status: "error" });
    expect(reduceRefreshButton({ status: "error" }, { type: "reset" })).toEqual({ status: "idle" });
  });

  it("labels every state with the exact copy specified for this package", () => {
    expect(refreshButtonLabel({ status: "idle" })).toBe("手动刷新数据");
    expect(refreshButtonLabel({ status: "loading" })).toBe("正在刷新…");
    expect(refreshButtonLabel({ status: "success", recordsWritten: 49 })).toBe("已更新，写入 49 条");
    expect(refreshButtonLabel({ status: "rate_limited" })).toBe("刚刚已刷新，请稍后再试");
    expect(refreshButtonLabel({ status: "unavailable" })).toBe("上游暂未响应，仍显示最近数据");
    expect(refreshButtonLabel({ status: "error" })).toBe("刷新未成功，请稍后再试");
  });
});
