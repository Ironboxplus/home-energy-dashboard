"use client";

import { isCameraConnectionRoute, type CameraConnectionRoute } from "@/domain/camera/connection-route";

/**
 * The 连接线路 choice (domain/camera/connection-route.ts), remembered per
 * device. Shared by the live preview, which lets the viewer change it, and
 * the day session (day-session.tsx), which only follows it -- one reader, so
 * the two can never disagree about which way this device connects.
 */
export const ROUTE_STORAGE_KEY = "camera-connection-route";

export function readStoredConnectionRoute(): CameraConnectionRoute {
  if (typeof window === "undefined") return "auto";
  try {
    const stored = window.localStorage.getItem(ROUTE_STORAGE_KEY);
    return isCameraConnectionRoute(stored) ? stored : "auto";
  } catch {
    // Safari private browsing throws on access, not just on write.
    return "auto";
  }
}
