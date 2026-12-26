export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    const { startDashboardRuntime } = await import("@/server/runtime/dashboard-runtime");
    startDashboardRuntime();
    const { startWeatherRuntime } = await import("@/server/runtime/weather-runtime");
    startWeatherRuntime();
  }
}

export async function onRequestError() {
  const { logSafe } = await import("@/server/observability/logger");
  logSafe({ event: "next.request_error", component: "api", outcome: "failure", safe_error_code: "refresh_failed" });
}
