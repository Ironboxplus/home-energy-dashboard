import type { CameraDetectionStatus } from "@/contracts/camera-detections";

export type DetectionBadgeState = "offline" | "paused" | "backlog" | "running" | "idle";

export interface DetectionBadgePresentation {
  readonly state: DetectionBadgeState;
  /** The pill text, e.g. "YOLO · 补录到 10月8日 15:00". */
  readonly label: string;
  /** One or two words for the collapsed pill: 运行 / 暂停 / 补录 / 跟上 / 离线. */
  readonly short: string;
  /** A longer sentence for the title / aria-label. */
  readonly detail: string;
  /** "今天 3 个标记", or null when today's marks are not on screen to be counted. */
  readonly marksText: string | null;
}

/** "10月8日 15:00" in the viewer's own clock, like every other time on this page. */
export function formatBacklogInstant(instant: string): string {
  const date = new Date(instant);
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${date.getMonth() + 1}月${date.getDate()}日 ${hours}:${minutes}`;
}

/**
 * What the YOLO badge says (PLAN_CAM_YOLO.md follow-up). `online` is the
 * server's verdict on the heartbeat's age; a payload is never judged by its own
 * clock. `todayMarks` is how many of today's marks the page already holds.
 */
export function presentDetectionStatus(input: {
  readonly status: CameraDetectionStatus | null;
  readonly online: boolean;
  readonly todayMarks: number | null;
}): DetectionBadgePresentation {
  const { status, online, todayMarks } = input;
  const marksText = todayMarks === null ? null : `今天 ${todayMarks.toLocaleString("zh-CN")} 个标记`;
  if (!online || status === null) {
    return { state: "offline", label: "YOLO · 离线", short: "离线", detail: "人形标记程序没有连上，新的标记暂时不会出现", marksText };
  }
  if (status.state === "paused") {
    const reason = status.paused_reason ?? "稍后继续";
    return { state: "paused", label: `YOLO · 已暂停（${reason}）`, short: "暂停", detail: `人形标记已暂停：${reason}，稍后自动继续`, marksText };
  }
  const remaining = status.backlog.remaining;
  if (status.state === "running" && status.mode === "backlog") {
    const reached = status.backlog.oldest_instant;
    const label = reached ? `YOLO · 补录到 ${formatBacklogInstant(reached)}` : "YOLO · 补录中";
    const speed = status.realtime_x === null ? "" : `，速度约 ${status.realtime_x.toLocaleString("zh-CN", { maximumFractionDigits: 1 })} 倍`;
    return { state: "backlog", label, short: "补录", detail: `正在补查以前的录像${reached ? `，已查到 ${formatBacklogInstant(reached)}` : ""}，还剩 ${remaining.toLocaleString("zh-CN")} 段${speed}`, marksText };
  }
  if (status.state === "running") {
    return { state: "running", label: "YOLO · 运行中", short: "运行", detail: "正在查看新录下的画面", marksText };
  }
  return { state: "idle", label: "YOLO · 已跟上", short: "跟上", detail: "新的录像都查过了", marksText };
}
