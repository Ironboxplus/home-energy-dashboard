import type { CameraNarrativeLiveStatus } from "@/contracts/camera-narrative";
import type { DetectionBadgeState } from "@/domain/camera/detection-status-presentation";

/**
 * How a background worker looks in the camera status pill's dot and in its
 * panel: working (something is happening now), ok (caught up / waiting),
 * warn (held back: paused or starting) and off (not heard from). One word per
 * meaning for both Qwen and YOLO, so the two dots read the same way.
 */
export type PipelineTone = "working" | "ok" | "warn" | "off";

export type QwenBadgeState = "offline" | "starting" | "paused" | "working" | "waiting";

export interface QwenBadgePresentation {
  readonly state: QwenBadgeState;
  readonly tone: PipelineTone;
  /** "Qwen · 生成中 · 待 3", the panel's heading. */
  readonly label: string;
  /** One sentence for the title / aria-label. */
  readonly detail: string;
  /** The queue length as text, null when the heartbeat is not trusted. */
  readonly backlog: string | null;
  readonly speed: { readonly backend: "cloud" | "local"; readonly factor: string; readonly detail: string } | null;
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

/** "HH:mm" for a moment, "HH:mm – HH:mm" for a span (and "次日" when it crosses midnight), as the timeline writes visits. */
function spanClock(startMs: number, endMs: number): string {
  const start = clock(startMs);
  const end = clock(endMs);
  if (new Date(startMs).toDateString() !== new Date(endMs).toDateString()) return `${start} – 次日 ${end}`;
  return start === end ? start : `${start} – ${end}`;
}

/**
 * What the Qwen narrator is doing, from its heartbeat. `online` is the server's
 * verdict on the heartbeat's age; a payload is never judged by its own clock.
 */
export function presentQwenStatus(status: CameraNarrativeLiveStatus | null, online: boolean): QwenBadgePresentation {
  const connected = online && status !== null;
  const backlog = connected ? status.backlog.toLocaleString("zh-CN") : null;
  const working = connected && status.server === "ready" && status.paused === null && status.current !== null;
  const pauseLabel = status?.paused === "encoding" ? "视频占用" : status?.paused === "memory" ? "内存不足" : "显存不足";
  const label = !connected ? "Qwen · 未连接"
    : status.server !== "ready" ? "Qwen · 启动中"
    : status.paused !== null ? `Qwen · ${pauseLabel}${status.backlog > 0 ? ` · 待 ${backlog}` : ""}`
    : working ? `Qwen · 生成中${status.backlog > 0 ? ` · 待 ${backlog}` : ""}`
    : status.backlog > 0 ? `Qwen · 待 ${backlog}` : "Qwen · 已跟上";
  const state: QwenBadgeState = !connected ? "offline" : working ? "working" : status.paused ? "paused" : status.server !== "ready" ? "starting" : "waiting";
  const tone: PipelineTone = state === "working" ? "working" : state === "waiting" ? "ok" : state === "offline" ? "off" : "warn";
  const speed = connected ? status.speed ?? null : null;
  const factor = speed ? speed.realtime_x.toLocaleString("zh-CN", { maximumFractionDigits: 1 }) : null;
  const speedDetail = speed && factor ? `${speed.backend === "cloud" ? "云端" : "本机显卡"}，近 15 分钟每秒处理 ${factor} 秒录像` : null;
  const stateDetail = working && status.current
    ? `正在描述 ${spanClock(new Date(status.current.visit_start).getTime(), new Date(status.current.visit_end).getTime())}，待处理 ${backlog} 段录像`
    : connected && status.paused ? (status.paused === "encoding" ? "正在播放视频，描述稍后继续" : "等待设备资源，描述稍后继续") : label;
  return {
    state,
    tone,
    label,
    detail: speedDetail ? `${stateDetail}；${speedDetail}` : stateDetail,
    backlog,
    speed: speed && factor && speedDetail ? { backend: speed.backend, factor, detail: speedDetail } : null,
  };
}

/** The same four tones for the YOLO marker. */
export function detectionTone(state: DetectionBadgeState): PipelineTone {
  return state === "running" || state === "backlog" ? "working" : state === "idle" ? "ok" : state === "paused" ? "warn" : "off";
}
