import { describe, expect, it } from "vitest";
import {
  formatShanghaiTime,
  gridRefreshLabel,
  relativeAge,
  scheduledRefreshLabel,
  shanghaiClockLabel,
  shanghaiHourLabel,
  shanghaiShortDateTimeLabel,
} from "@/domain/presentation/time-presentation";

// The shared 上午/下午 vocabulary (PLAN_UI_FIX_3 §0.5). Every input below is a
// real UTC instant; the expectation is its Asia/Shanghai (UTC+8) reading, so
// these also pin that the formatter is genuinely timezone-converting rather
// than printing the runtime's local clock.
describe("shanghaiHourLabel", () => {
  it("names the meridiem and the 12-hour hour, with no date and no minutes", () => {
    expect(shanghaiHourLabel("2026-09-02T01:35:00.000Z")).toBe("上午9时");
    expect(shanghaiHourLabel("2026-09-02T06:05:00.000Z")).toBe("下午2时");
  });

  // Midnight and noon are the two readings a naive `hour % 12` gets wrong
  // (0时 would print as 上午0时, and `hour12: false` returns "24" on some ICU
  // builds) -- see the hourCycle: "h23" note in time-presentation.ts.
  it("prints midnight as 上午12时 and noon as 下午12时", () => {
    expect(shanghaiHourLabel("2026-09-01T16:00:00.000Z")).toBe("上午12时");
    expect(shanghaiHourLabel("2026-09-02T04:00:00.000Z")).toBe("下午12时");
  });

  it("rolls the date in Shanghai, not in UTC", () => {
    // 2026-09-01T20:00Z is already 2026-09-02 04:00 in Shanghai.
    expect(shanghaiHourLabel("2026-09-01T20:00:00.000Z")).toBe("上午4时");
  });
});

describe("shanghaiClockLabel", () => {
  it("keeps minutes, zero-padded, and drops the date", () => {
    expect(shanghaiClockLabel("2026-09-02T06:05:00.000Z")).toBe("下午2:05");
    expect(shanghaiClockLabel("2026-09-02T01:35:00.000Z")).toBe("上午9:35");
  });

  it("prints midnight and noon on the same 12-hour rule as the hour label", () => {
    expect(shanghaiClockLabel("2026-09-01T16:07:00.000Z")).toBe("上午12:07");
    expect(shanghaiClockLabel("2026-09-02T04:07:00.000Z")).toBe("下午12:07");
  });
});

describe("shanghaiShortDateTimeLabel", () => {
  it("identifies the Shanghai day alongside the clock reading", () => {
    expect(shanghaiShortDateTimeLabel("2026-09-02T06:35:00.000Z")).toBe("9月2日 下午2:35");
  });

  it("uses the Shanghai date across a UTC day boundary", () => {
    expect(shanghaiShortDateTimeLabel("2026-09-01T20:00:00.000Z")).toBe("9月2日 上午4:00");
  });
});

// These three predate PLAN_UI_FIX_3 and had no direct coverage anywhere in
// tests/ (verified: zero matches across the whole tree), which is what held
// this module's branch coverage under the 85% gate. Every arm below is a real
// branch in the implementation, driven by an injected `now` rather than the
// wall clock so the assertions are deterministic.
describe("relativeAge", () => {
  const now = new Date("2026-09-02T12:00:00.000Z");

  it("says 等待更新 when there is no timestamp at all, rather than inventing an age", () => {
    expect(relativeAge(null, now)).toBe("等待更新");
  });

  it("collapses anything under 45 seconds to 刚刚", () => {
    expect(relativeAge("2026-09-02T11:59:59.000Z", now)).toBe("刚刚");
    expect(relativeAge("2026-09-02T11:59:16.000Z", now)).toBe("刚刚");
  });

  // A source clock running ahead of ours must not produce a negative age and
  // render as "-1分钟前"; the implementation clamps at zero.
  it("clamps a future timestamp to 刚刚 instead of reporting a negative age", () => {
    expect(relativeAge("2026-09-02T12:05:00.000Z", now)).toBe("刚刚");
  });

  it("switches to minutes at 45 seconds and to hours at an hour", () => {
    expect(relativeAge("2026-09-02T11:59:14.000Z", now)).toBe("0分钟前");
    expect(relativeAge("2026-09-02T11:30:00.000Z", now)).toBe("30分钟前");
    expect(relativeAge("2026-09-02T11:00:00.000Z", now)).toBe("1小时前");
  });

  it("switches to days at 24 hours", () => {
    expect(relativeAge("2026-09-01T12:00:00.000Z", now)).toBe("1天前");
    expect(relativeAge("2026-08-28T12:00:00.000Z", now)).toBe("5天前");
  });
});

describe("scheduledRefreshLabel", () => {
  const now = new Date("2026-09-02T12:00:00.000Z");

  it("treats a never-refreshed source as overdue rather than as freshly fine", () => {
    expect(scheduledRefreshLabel(null, 12, now)).toEqual({ label: "等待首次刷新", overdue: true });
  });

  it("reports the remaining wait while still inside the interval", () => {
    const result = scheduledRefreshLabel("2026-09-02T10:00:00.000Z", 12, now);
    expect(result.overdue).toBe(false);
    expect(result.label).toBe("2小时前刷新 · 下次约10小时");
  });

  // Right at the boundary the source is still not overdue, and the remaining
  // hours must never round down to "下次约0小时".
  it("is not overdue at exactly one interval, and never says 0 hours remaining", () => {
    const result = scheduledRefreshLabel("2026-09-02T00:00:00.000Z", 12, now);
    expect(result.overdue).toBe(false);
    expect(result.label).toContain("下次约1小时");
  });

  it("reports at least one overdue hour the moment it passes the interval", () => {
    const justOver = scheduledRefreshLabel("2026-09-01T23:59:00.000Z", 12, now);
    expect(justOver).toEqual({ label: "更新延迟1小时", overdue: true });
    const wellOver = scheduledRefreshLabel("2026-09-01T12:00:00.000Z", 12, now);
    expect(wellOver).toEqual({ label: "更新延迟12小时", overdue: true });
  });

  it("honours a non-default interval", () => {
    expect(scheduledRefreshLabel("2026-09-02T10:00:00.000Z", 1, now).overdue).toBe(true);
  });
});

describe("gridRefreshLabel", () => {
  // The 2026-09-28 case: daily/monthly last written 42.7h ago (国网 had not
  // published 9月26日), balance rewritten by an ordinary refresh 6.7h ago.
  const now = new Date("2026-09-28T03:14:00.000Z");
  const dailyWrittenAt = "2026-09-26T08:33:54.000Z";
  const balanceWrittenAt = "2026-09-27T20:34:18.000Z";

  it("measures refreshing by the newest write of any entity, so 国网 publishing late is not a delay", () => {
    expect(gridRefreshLabel([dailyWrittenAt, balanceWrittenAt], "2026-09-25", 12, now)).toEqual({
      label: "6小时前刷新 · 数据截至9月25日",
      refreshLabel: "6小时前刷新",
      overdue: false,
    });
  });

  it("does not care which order the timestamps come in", () => {
    expect(gridRefreshLabel([balanceWrittenAt, dailyWrittenAt], "2026-09-25", 12, now).overdue).toBe(false);
  });

  it("is overdue when nothing at all has been written for longer than the interval", () => {
    expect(gridRefreshLabel([dailyWrittenAt, null], "2026-09-25", 12, now)).toEqual({
      label: "更新延迟30小时 · 数据截至9月25日",
      refreshLabel: "更新延迟30小时",
      overdue: true,
    });
  });

  it("leaves 数据截至 off when there is no daily data yet, and waits for a first refresh when nothing was ever written", () => {
    expect(gridRefreshLabel([balanceWrittenAt], null, 12, now).label).toBe("6小时前刷新");
    expect(gridRefreshLabel([balanceWrittenAt], null, 12, now).refreshLabel).toBe("6小时前刷新");
    expect(gridRefreshLabel([null, null], null, 12, now)).toEqual({ label: "等待首次刷新", refreshLabel: "等待首次刷新", overdue: true });
  });
});

describe("formatShanghaiTime", () => {
  it("says 暂无 for a missing timestamp", () => {
    expect(formatShanghaiTime(null)).toBe("暂无");
  });

  // Asserted structurally rather than as one exact string: the separators zh-CN
  // uses vary across ICU builds, but the Shanghai calendar date and clock
  // reading must be present regardless.
  it("renders a real instant in Asia/Shanghai, not in the runtime's local zone", () => {
    const formatted = formatShanghaiTime("2026-09-02T06:35:07.000Z");
    expect(formatted).toContain("2026");
    expect(formatted).toContain("9");
    expect(formatted).toContain("2");
    expect(formatted).toMatch(/14[:：]35[:：]07/);
  });
});
