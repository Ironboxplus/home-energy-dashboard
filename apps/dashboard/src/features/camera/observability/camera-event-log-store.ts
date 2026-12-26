import type { CameraEventLogRow } from "@/domain/camera/camera-event-log";

// Agent DVR's raw per-segment tags, handed from the timeline (which already
// reads them for the loaded days) to the observability panel behind the
// detail view's badge (user, 2026-09-27: "将设备信息和查看原始录像标记移动到
// 那个媒体链路信息页面中"). The same publish/subscribe singleton shape as
// camera-observability-store.ts, for the same reason: the panel is not inside
// the timeline's tree, and this must not become a second fetch.

export interface CameraEventLogDay {
  readonly dateKey: string;
  readonly label: string;
  readonly eventLog: readonly CameraEventLogRow[];
}

let days: readonly CameraEventLogDay[] = [];
const listeners = new Set<() => void>();

export function publishCameraEventLog(next: readonly CameraEventLogDay[]): void {
  if (next === days) return;
  days = next;
  for (const listener of listeners) listener();
}

export function subscribeCameraEventLog(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getCameraEventLogSnapshot(): readonly CameraEventLogDay[] {
  return days;
}
