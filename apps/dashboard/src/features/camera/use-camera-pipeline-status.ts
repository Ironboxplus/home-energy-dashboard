"use client";

import * as React from "react";
import { z } from "zod";
import { cameraNarrativeLiveStatusSchema, type CameraNarrativeLiveStatus } from "@/contracts/camera-narrative";
import { cameraDetectionMarkListSchema, cameraDetectionStatusReadSchema, type CameraDetectionMark, type CameraDetectionStatusRead } from "@/contracts/camera-detections";
import { readCameraJson } from "@/features/camera/camera-read";

const CAMERA_OBJECT_ID = 2;
const POLL_MS = 10_000;
/** Same rule the timeline's own heartbeat poll has: one failed read keeps what was shown, a streak says offline. */
const FAILURE_STREAK_FOR_OFFLINE = 3;

const liveStatusReadSchema = z.object({ status: cameraNarrativeLiveStatusSchema.nullable(), online: z.boolean() });
const detectionReadSchema = z.object({ marks: cameraDetectionMarkListSchema });

export interface CameraPipelineStatus {
  /** Qwen's heartbeat; `null` until the first read. */
  readonly qwen: { readonly status: CameraNarrativeLiveStatus | null; readonly online: boolean };
  /** YOLO's heartbeat as the server judged it; `null` until the first read. */
  readonly detection: CameraDetectionStatusRead | null;
  /** Today's marks, read only while `withMarks`; `null` before that read lands. */
  readonly todayMarks: readonly CameraDetectionMark[] | null;
}

/**
 * What the two background workers (Qwen on `.11`, the YOLO marker) are doing,
 * for the status pill's dots and its sheet. Owned by the badge, not by the
 * timeline, so it does not depend on which day is on screen. Polls every 10 s
 * while the tab is visible and `enabled` (camera access granted); today's marks
 * are only read while the sheet that lists them is open (`withMarks`).
 */
export function useCameraPipelineStatus(enabled: boolean, withMarks: boolean): CameraPipelineStatus {
  const [qwen, setQwen] = React.useState<CameraPipelineStatus["qwen"]>({ status: null, online: false });
  const [detection, setDetection] = React.useState<CameraDetectionStatusRead | null>(null);
  const [todayMarks, setTodayMarks] = React.useState<readonly CameraDetectionMark[] | null>(null);

  React.useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let qwenFailures = 0;
    let detectionFailures = 0;
    const poll = async () => {
      if (document.visibilityState !== "visible") return;
      const [live, detectionRead] = await Promise.all([
        readCameraJson(`/api/v1/camera/narrative/live-status?object_id=${CAMERA_OBJECT_ID}`, (payload) => liveStatusReadSchema.parse(payload)),
        readCameraJson(`/api/v1/camera/detections/status?object_id=${CAMERA_OBJECT_ID}`, (payload) => cameraDetectionStatusReadSchema.parse(payload)),
      ]);
      if (cancelled) return;
      if (live.status === "ok" && live.data) {
        qwenFailures = 0;
        setQwen({ status: live.data.status, online: live.data.online });
      } else {
        qwenFailures += 1;
        if (qwenFailures >= FAILURE_STREAK_FOR_OFFLINE) setQwen((previous) => ({ status: previous.status, online: false }));
      }
      if (detectionRead.status === "ok" && detectionRead.data) {
        detectionFailures = 0;
        setDetection(detectionRead.data);
      } else {
        detectionFailures += 1;
        if (detectionFailures >= FAILURE_STREAK_FOR_OFFLINE) setDetection((previous) => ({ status: previous?.status ?? null, online: false }));
      }
    };
    void poll();
    const timer = window.setInterval(poll, POLL_MS);
    const onVisibility = () => { if (document.visibilityState === "visible") void poll(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled]);

  React.useEffect(() => {
    if (!enabled || !withMarks) return;
    let cancelled = false;
    const read = async () => {
      if (document.visibilityState !== "visible") return;
      const now = new Date();
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const query = `object_id=${CAMERA_OBJECT_ID}&start=${encodeURIComponent(todayStart.toISOString())}&end=${encodeURIComponent(now.toISOString())}`;
      const marks = await readCameraJson(`/api/v1/camera/detections?${query}`, (payload) => detectionReadSchema.parse(payload).marks);
      if (!cancelled && marks.status === "ok" && marks.data) setTodayMarks(marks.data);
    };
    void read();
    const timer = window.setInterval(read, POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [enabled, withMarks]);

  return { qwen, detection, todayMarks };
}
