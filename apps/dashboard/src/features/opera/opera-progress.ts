"use client";

/**
 * Tells Jellyfin (through `.88`) how far a performance got, so 继续观看 picks
 * up where the viewer stopped -- on this device or another one.
 *
 * `beacon` is for pagehide, where an ordinary fetch may be cut off: the
 * browser queues a beacon and sends it after the page is gone.
 */
export type OperaProgressEvent = "start" | "progress" | "stop";

const PROGRESS_URL = "/api/v1/opera/progress";

export function reportOperaProgress(itemId: string, positionSeconds: number, event: OperaProgressEvent, paused: boolean, beacon = false): void {
  if (!Number.isFinite(positionSeconds)) return;
  const body = JSON.stringify({ itemId, positionSeconds: Math.max(0, positionSeconds), event, paused });
  if (beacon && typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
    navigator.sendBeacon(PROGRESS_URL, new Blob([body], { type: "application/json" }));
    return;
  }
  void fetch(PROGRESS_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => undefined);
}

/** How often a playing performance reports its position. */
export const PROGRESS_INTERVAL_MS = 10_000;
