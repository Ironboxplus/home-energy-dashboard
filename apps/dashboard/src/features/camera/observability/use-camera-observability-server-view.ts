"use client";

import * as React from "react";
import { cameraObservabilityResponseSchema, type CameraObservabilityResponse } from "@/contracts/camera-observability";

/**
 * The client half of PLAN_REF.MD §7.6 ②'s side-by-side comparison: polls
 * GET /api/v1/camera/observability -- server/services/camera-go2rtc-ice.ts's
 * own decision plus its live go2rtc probe -- while the panel is open, so the
 * "两路应当一致" comparison has a second, independently-sourced reading to
 * compare the client's own webrtc-stats.ts series against.
 *
 * Only polls when `active` (the panel is actually open) and a real
 * `sessionId` exists -- there is nothing to ask the server about before this
 * viewing session's first WHEP negotiation has even started (see
 * camera-observability-store.ts's UNSTARTED_SESSION_KEY).
 */

export type CameraObservabilityServerViewState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly data: CameraObservabilityResponse }
  | { readonly status: "error" };

const POLL_INTERVAL_MS = 5_000;

export function useCameraObservabilityServerView(sessionId: string | null, active: boolean): CameraObservabilityServerViewState {
  const [state, setState] = React.useState<CameraObservabilityServerViewState>({ status: "idle" });

  React.useEffect(() => {
    if (!active || !sessionId) {
      setState({ status: "idle" });
      return;
    }
    let cancelled = false;

    const poll = async () => {
      setState((previous) => (previous.status === "loaded" ? previous : { status: "loading" }));
      try {
        const response = await fetch(`/api/v1/camera/observability?sessionId=${encodeURIComponent(sessionId)}`, { cache: "no-store" });
        if (!response.ok) {
          if (!cancelled) setState({ status: "error" });
          return;
        }
        const body = cameraObservabilityResponseSchema.parse(await response.json());
        if (!cancelled) setState({ status: "loaded", data: body });
      } catch {
        if (!cancelled) setState({ status: "error" });
      }
    };

    void poll();
    const timer = window.setInterval(() => void poll(), POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [sessionId, active]);

  return state;
}
