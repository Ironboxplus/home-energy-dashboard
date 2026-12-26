import type { CameraDetectionMark } from "@/contracts/camera-detections";

// "Show me that moment / that day" asked from outside the timeline's tree: the
// status sheet behind the detail view's badge lists YOLO marks and Qwen
// requests, and tapping one must move the timeline, which is not its
// descendant. The same publish/subscribe shape as camera-event-log-store.ts,
// but a request rather than a state: it is delivered to whoever is listening
// now and is not kept for a timeline that mounts later.

export type CameraJumpRequest =
  | { readonly kind: "mark"; readonly mark: CameraDetectionMark }
  | { readonly kind: "day"; readonly date: Date };

const listeners = new Set<(request: CameraJumpRequest) => void>();

export function requestCameraJump(request: CameraJumpRequest): void {
  for (const listener of listeners) listener(request);
}

export function subscribeCameraJumps(listener: (request: CameraJumpRequest) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
