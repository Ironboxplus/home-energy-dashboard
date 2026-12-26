import { describe, expect, it } from "vitest";
import type { CameraNarrativeLiveStatus } from "@/contracts/camera-narrative";
import { detectionTone, presentQwenStatus } from "@/domain/camera/qwen-status-presentation";

function status(extra: Partial<CameraNarrativeLiveStatus> = {}): CameraNarrativeLiveStatus {
  return { object_id: 2, updated_at: "2026-10-31T02:00:00.000Z", server: "ready", paused: null, current: null, queued: [], backlog: 0, ...extra };
}
const current = { visit_start: new Date(2026, 9, 31, 9, 5).toISOString(), visit_end: new Date(2026, 9, 31, 9, 12).toISOString(), started_at: "2026-10-31T02:00:00.000Z" };

describe("presentQwenStatus", () => {
  it("says 未连接 without a heartbeat or when the server calls it stale", () => {
    expect(presentQwenStatus(null, false)).toMatchObject({ state: "offline", tone: "off", label: "Qwen · 未连接", backlog: null, speed: null });
    expect(presentQwenStatus(status({ backlog: 4 }), false)).toMatchObject({ state: "offline", label: "Qwen · 未连接" });
    expect(presentQwenStatus(null, true).state).toBe("offline");
  });

  it("says 启动中 while the server is not ready", () => {
    expect(presentQwenStatus(status({ server: "starting" }), true)).toMatchObject({ state: "starting", tone: "warn", label: "Qwen · 启动中" });
  });

  it("names why it is held back, with the queue", () => {
    expect(presentQwenStatus(status({ paused: "encoding", backlog: 41 }), true)).toMatchObject({ state: "paused", tone: "warn", label: "Qwen · 视频占用 · 待 41", detail: "正在播放视频，描述稍后继续" });
    expect(presentQwenStatus(status({ paused: "memory" }), true)).toMatchObject({ label: "Qwen · 内存不足", detail: "等待设备资源，描述稍后继续" });
    expect(presentQwenStatus(status({ paused: "vram", backlog: 3 }), true).label).toBe("Qwen · 显存不足 · 待 3");
  });

  it("says 生成中 and which recording, in the viewer's clock", () => {
    const shown = presentQwenStatus(status({ current, backlog: 42 }), true);
    expect(shown).toMatchObject({ state: "working", tone: "working", label: "Qwen · 生成中 · 待 42", backlog: "42" });
    expect(shown.detail).toBe("正在描述 09:05 – 09:12，待处理 42 段录像");
  });

  it("is 已跟上 with nothing queued and 待 N otherwise", () => {
    expect(presentQwenStatus(status(), true)).toMatchObject({ state: "waiting", tone: "ok", label: "Qwen · 已跟上" });
    expect(presentQwenStatus(status({ backlog: 8861 }), true)).toMatchObject({ state: "waiting", label: "Qwen · 待 8,861" });
  });

  it("reports the speed with its backend, only while the heartbeat is trusted", () => {
    const speed = { backend: "cloud" as const, realtime_x: 162.34 };
    expect(presentQwenStatus(status({ speed }), true).speed).toEqual({ backend: "cloud", factor: "162.3", detail: "云端，近 15 分钟每秒处理 162.3 秒录像" });
    expect(presentQwenStatus(status({ speed }), false).speed).toBeNull();
    expect(presentQwenStatus(status({ speed }), true).detail).toContain("；云端，近 15 分钟");
  });
});

describe("detectionTone", () => {
  it("reads the same four tones as Qwen", () => {
    expect(detectionTone("running")).toBe("working");
    expect(detectionTone("backlog")).toBe("working");
    expect(detectionTone("idle")).toBe("ok");
    expect(detectionTone("paused")).toBe("warn");
    expect(detectionTone("offline")).toBe("off");
  });
});
