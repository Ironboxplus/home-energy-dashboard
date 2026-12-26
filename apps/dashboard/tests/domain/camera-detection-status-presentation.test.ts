import { describe, expect, it } from "vitest";
import type { CameraDetectionStatus } from "@/contracts/camera-detections";
import { formatBacklogInstant, presentDetectionStatus } from "@/domain/camera/detection-status-presentation";

function status(extra: Partial<CameraDetectionStatus> = {}): CameraDetectionStatus {
  return {
    object_id: 2, updated_at: "2026-10-09T14:00:00.000Z", state: "running", paused_reason: null, mode: "head",
    backlog: { oldest_instant: null, remaining: 0 }, fps: 2, realtime_x: 3, ...extra,
  };
}

describe("presentDetectionStatus", () => {
  it("says 离线 without a heartbeat or when the server calls it stale, whatever the payload claims", () => {
    expect(presentDetectionStatus({ status: null, online: false, todayMarks: null })).toMatchObject({ state: "offline", label: "YOLO · 离线", short: "离线" });
    expect(presentDetectionStatus({ status: status(), online: false, todayMarks: 2 })).toMatchObject({ state: "offline", label: "YOLO · 离线", marksText: "今天 2 个标记" });
    expect(presentDetectionStatus({ status: null, online: true, todayMarks: null }).state).toBe("offline");
  });

  it("says 运行中 at the live head", () => {
    expect(presentDetectionStatus({ status: status(), online: true, todayMarks: 0 })).toMatchObject({ state: "running", label: "YOLO · 运行中", short: "运行", marksText: "今天 0 个标记" });
  });

  it("names the pause reason", () => {
    const shown = presentDetectionStatus({ status: status({ state: "paused", paused_reason: "直播优先" }), online: true, todayMarks: 4 });
    expect(shown).toMatchObject({ state: "paused", label: "YOLO · 已暂停（直播优先）", short: "暂停", marksText: "今天 4 个标记" });
  });

  it("shows how far the catch-up has got, in the viewer's clock", () => {
    const reached = new Date(2026, 9, 8, 15, 0).toISOString();
    const shown = presentDetectionStatus({ status: status({ mode: "backlog", backlog: { oldest_instant: reached, remaining: 900 } }), online: true, todayMarks: 1 });
    expect(shown.state).toBe("backlog");
    expect(shown.short).toBe("补录");
    expect(shown.label).toBe("YOLO · 补录到 10月8日 15:00");
    expect(shown.detail).toContain("还剩 900 段");
    expect(formatBacklogInstant(new Date(2026, 0, 2, 3, 4).toISOString())).toBe("1月2日 03:04");
  });

  it("does not invent a date before the first backlog segment is done", () => {
    expect(presentDetectionStatus({ status: status({ mode: "backlog", backlog: { oldest_instant: null, remaining: 900 } }), online: true, todayMarks: null }).label).toBe("YOLO · 补录中");
  });

  it("says 已跟上 when idle, and has no count when today's marks are not on screen", () => {
    const shown = presentDetectionStatus({ status: status({ state: "idle" }), online: true, todayMarks: null });
    expect(shown).toMatchObject({ state: "idle", label: "YOLO · 已跟上", short: "跟上", marksText: null });
  });

  it("a pause wins over a backlog mode", () => {
    expect(presentDetectionStatus({ status: status({ state: "paused", paused_reason: "直播优先", mode: "backlog" }), online: true, todayMarks: 0 }).state).toBe("paused");
  });

  it("only the backlog sentence speaks of remaining segments; the others never say 0 left", () => {
    for (const shown of [
      presentDetectionStatus({ status: status(), online: true, todayMarks: 0 }),
      presentDetectionStatus({ status: status({ state: "idle" }), online: true, todayMarks: 0 }),
      presentDetectionStatus({ status: status({ state: "paused", paused_reason: "直播优先" }), online: true, todayMarks: 0 }),
      presentDetectionStatus({ status: null, online: false, todayMarks: 0 }),
    ]) {
      expect(shown.detail).not.toMatch(/还剩|还要查|\d+ 段/);
    }
  });
});
