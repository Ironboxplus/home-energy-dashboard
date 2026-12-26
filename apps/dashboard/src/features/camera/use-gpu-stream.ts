"use client";

import * as React from "react";
import { cameraGpuSampleSchema, type CameraGpuSample } from "@/contracts/camera-gpu";

/**
 * The home computer's graphics-card load, pushed by the server over SSE; open
 * only while `enabled` (the encoded picture is on screen and the tab is
 * visible) so nothing is held open otherwise. `null` means there is no reading
 * -- not connected yet, the card is not reported, or the stream is down -- and
 * the caller shows nothing for it.
 */
export function useGpuStream(enabled: boolean): CameraGpuSample | null {
  const [sample, setSample] = React.useState<CameraGpuSample | null>(null);

  React.useEffect(() => {
    if (!enabled) return;
    const source = new EventSource("/api/v1/camera/gpu/stream");
    source.addEventListener("gpu", (event) => {
      try {
        const parsed = cameraGpuSampleSchema.safeParse(JSON.parse((event as MessageEvent<string>).data));
        if (parsed.success) setSample(parsed.data);
      } catch {
        // a damaged frame is skipped; the next one is a fresh reading
      }
    });
    source.addEventListener("unavailable", () => setSample(null));
    // A refusal (not signed in, not configured) closes the source for good; a drop retries by itself.
    source.addEventListener("error", () => setSample(null));
    return () => {
      source.close();
      setSample(null);
    };
  }, [enabled]);

  return enabled ? sample : null;
}

/** Whether this tab is on screen; the stream is closed while it is not. */
export function useTabVisible(): boolean {
  const [visible, setVisible] = React.useState(true);
  React.useEffect(() => {
    const update = () => setVisible(document.visibilityState !== "hidden");
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}
