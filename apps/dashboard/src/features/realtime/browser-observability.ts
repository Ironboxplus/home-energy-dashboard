"use client";

type BrowserRoute = "dashboard" | "details" | "status";
// web_vital was removed (PLAN_UI_FIX_2 §12.7): the app no longer shows
// latency, so every sample was collected only to be discarded server-side.
type BrowserEvent = "client_error" | "sse_watchdog";
type BrowserMetric = "stream";

function routeForPathname(pathname: string): BrowserRoute {
  if (pathname.startsWith("/details")) return "details";
  if (pathname.startsWith("/status")) return "status";
  return "dashboard";
}

export function reportBrowserObservation(event: BrowserEvent, metric: BrowserMetric, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 60_000) return;
  void fetch("/api/v1/observability/browser-events", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ events: [{ event, route: routeForPathname(window.location.pathname), metric, value }] }),
    keepalive: true,
  }).catch(() => undefined);
}
