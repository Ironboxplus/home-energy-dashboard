"use client";
import * as React from "react";
import { cameraStatusSchema, type CameraStatus } from "@/contracts/camera-status";
import { presentCameraStatus, type CameraStatusPresentation } from "@/domain/camera/camera-status";
import { useCameraAccessVersion } from "@/features/camera/camera-access-signal";
import { useTabVisible } from "@/features/camera/use-gpu-stream";

type Reading = { status: CameraStatus | null; access: "checking" | "ok" | "unauthorized" | "unavailable"; at: number };
export function useCameraStatus() {
  const visible = useTabVisible();
  const accessVersion = useCameraAccessVersion();
  const [reading, setReading] = React.useState<Reading>({ status: null, access: "checking", at: 0 });
  const [history, setHistory] = React.useState<{ at: number; state: CameraStatusPresentation }[]>([]);
  const previous = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!visible) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController;
    async function poll() {
      controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), 8_000);
      let next: Reading;
      try {
        const response = await fetch("/api/v1/camera/status", { cache: "no-store", signal: controller.signal });
        const status = response.ok ? cameraStatusSchema.parse(await response.json()) : null;
        const access = response.ok ? "ok" : response.status === 401 || response.status === 403 ? "unauthorized" : "unavailable";
        next = { status, access, at: Date.now() };
      } catch { next = { status: null, access: "unavailable", at: Date.now() }; }
      finally { clearTimeout(deadline); }
      if (stopped) return;
      setReading(next);
      const state = presentCameraStatus(next.status, next.access, next.at);
      if (state.key !== previous.current) {
        if (state.key !== "unauthorized") setHistory((items) => [{ at: next.at, state }, ...items].slice(0, 8));
        previous.current = state.key;
      }
      timer = setTimeout(poll, 10_000);
    }
    void poll();
    return () => { stopped = true; clearTimeout(timer); controller?.abort(); };
  }, [visible, accessVersion]);
  return { status: reading.status, presentation: presentCameraStatus(reading.status, reading.access, Date.now()), history };
}
