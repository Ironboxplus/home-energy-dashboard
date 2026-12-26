"use client";

import * as React from "react";
import { cameraDetectionMarkSchema, cameraDetectionStreamSnapshotSchema, type CameraDetectionMark } from "@/contracts/camera-detections";
import { freshToastMarks } from "@/domain/camera/detection-marks";

/**
 * The new-mark feed (PLAN_CAM_YOLO.md §5.5), open only while `enabled` (the
 * camera view is on screen with permission) so a closed view holds no
 * connection. Marks are de-duplicated by `start` for the life of this hook, so
 * the snapshot a reconnect sends again never raises the same toast twice.
 * `onMarks` gets only the ones not seen before, oldest first.
 */
export function useDetectionStream(enabled: boolean, onMarks: (marks: CameraDetectionMark[]) => void): void {
  const handler = React.useRef(onMarks);
  handler.current = onMarks;
  const seen = React.useRef<Set<string>>(new Set());

  React.useEffect(() => {
    if (!enabled) return;
    const source = new EventSource("/api/v1/camera/detections/stream");
    const deliver = (incoming: CameraDetectionMark[]) => {
      const next = freshToastMarks(seen.current, incoming);
      seen.current = next.seen;
      if (next.marks.length > 0) handler.current(next.marks);
    };
    source.addEventListener("snapshot", (event) => {
      try {
        const parsed = cameraDetectionStreamSnapshotSchema.safeParse(JSON.parse((event as MessageEvent<string>).data));
        if (parsed.success) deliver(parsed.data.marks);
      } catch {
        // a damaged frame is skipped; the next one carries the state anyway
      }
    });
    source.addEventListener("mark", (event) => {
      try {
        const parsed = cameraDetectionMarkSchema.safeParse(JSON.parse((event as MessageEvent<string>).data));
        if (parsed.success) deliver([parsed.data]);
      } catch {
        // see above
      }
    });
    return () => source.close();
  }, [enabled]);
}
