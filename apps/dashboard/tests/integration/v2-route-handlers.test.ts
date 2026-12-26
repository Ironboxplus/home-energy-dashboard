import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GET as eventsGet } from "@/app/api/v1/events/route";
import { GET as liveGet } from "@/app/api/v1/health/live/route";
import { GET as readyGet } from "@/app/api/v1/health/ready/route";
import { POST as browserEventsPost } from "@/app/api/v1/observability/browser-events/route";
import { GET as observabilitySummaryGet } from "@/app/api/v1/observability/summary/route";
import { POST as pairPost } from "@/app/api/v1/pair/route";
import { getDashboardRuntime, shutdownDashboardRuntime } from "@/server/runtime/dashboard-runtime";
import { getObservabilityRepository, shutdownObservabilityRepository } from "@/server/observability";
import { observabilitySummarySchema } from "@/contracts/observability";
import { foldComponentSeverity, findComponentState } from "@/domain/presentation/status-severity";

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };

afterEach(async () => {
  await shutdownDashboardRuntime();
  shutdownObservabilityRepository();
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

async function configureRealRouteStorage(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "home-energy-v2-route-"));
  temporaryDirectories.push(directory);
  process.env.DASHBOARD_DB_PATH = join(directory, "energy.db");
  process.env.DASHBOARD_OBSERVABILITY_DB_PATH = join(directory, "observability.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
  process.env.REALTIME_ENABLED = "0";
  process.env.DASHBOARD_RELEASE_ID = "route-handler-test";
  return process.env.DASHBOARD_PUBLIC_ORIGIN;
}

describe("v2 Next route handlers return actual HTTP bodies and a ReadableStream", () => {
  it("serves live/ready metadata and a no-buffer SSE opening frame through the actual handlers", async () => {
    const origin = await configureRealRouteStorage();
    const live = await liveGet();
    expect(live.status).toBe(200);
    expect(live.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    await expect(live.json()).resolves.toMatchObject({ status: "live" });
    const ready = await readyGet();
    expect(ready.status).toBe(200);
    await expect(ready.json()).resolves.toMatchObject({ status: "degraded" });

    const abort = new AbortController();
    const events = await eventsGet(new Request(`${origin}/api/v1/events`, { signal: abort.signal }));
    expect(events.headers.get("content-type")).toContain("text/event-stream");
    expect(events.headers.get("cache-control")).toContain("no-transform");
    expect(events.headers.get("x-accel-buffering")).toBe("no");
    const reader = events.body!.getReader();
    const opening = new TextDecoder().decode((await reader.read()).value);
    expect(opening).toContain("retry: 3000");
    expect(opening).toContain("event: hello");
    expect(opening).toContain("event: snapshot");
    expect(getDashboardRuntime().broker.activeConnections).toBe(1);
    abort.abort();
    expect(getDashboardRuntime().broker.activeConnections).toBe(0);
    await reader.cancel();
  });

  it("accepts only a bounded same-origin browser observation batch", async () => {
    const origin = await configureRealRouteStorage();
    const accepted = await browserEventsPost(new Request(`${origin}/api/v1/observability/browser-events`, {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ events: [{ event: "client_error", route: "dashboard", metric: "stream", value: 0 }] }),
    }));
    expect(accepted.status).toBe(202);
    await expect(accepted.json()).resolves.toEqual({ accepted: true });
    const rejected = await browserEventsPost(new Request(`${origin}/api/v1/observability/browser-events`, {
      method: "POST", headers: { origin: "https://unexpected.invalid", "content-type": "application/json" }, body: "{}",
    }));
    expect(rejected.status).toBe(403);
  });

  // PLAN_UI_FIX_2 §12.7: web_vital was removed as a producer entirely (it was
  // 97.5% of production's observability rows, every one of them collected
  // only to be discarded server-side -- the reason a quiet "refresh" failure
  // could get evicted from the events list within minutes) -- both
  // client-telemetry.tsx and the "web_vital"/latency-metric schema variants
  // are gone, so every event that reaches this route is already a real
  // failure. Each stored row carries the metric/failure_kind the status panel
  // needs to explain a failed 手机到看板 chain.
  it("stores every real browser failure, with a translatable metric/failure_kind", async () => {
    const origin = await configureRealRouteStorage();
    const response = await browserEventsPost(new Request(`${origin}/api/v1/observability/browser-events`, {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        events: [
          { event: "client_error", route: "dashboard", metric: "stream", value: 0 },
          { event: "sse_watchdog", route: "dashboard", metric: "stream", value: 0 },
        ],
      }),
    }));
    expect(response.status).toBe(202);
    const events = getObservabilityRepository().listEvents().filter((event) => event.component === "observability");
    expect(events).toHaveLength(2);
    expect(events.every((event) => event.outcome === "degraded")).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ metric: null, failure_kind: null }));
    expect(events).toContainEqual(expect.objectContaining({ metric: "stream", failure_kind: "unavailable" }));
  });

  // §12.7 removed "web_vital" from the wire schema along with the producer
  // that sent it -- a batch still shaped like the old wire format must be
  // rejected, not silently accepted as some other event.
  it("rejects a batch using the removed web_vital event shape", async () => {
    const origin = await configureRealRouteStorage();
    const response = await browserEventsPost(new Request(`${origin}/api/v1/observability/browser-events`, {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ events: [{ event: "web_vital", route: "dashboard", metric: "LCP", value: 321 }] }),
    }));
    expect(response.status).toBe(400);
  });

  it("enforces a configured browser-telemetry write budget instead of the hardcoded 120/60s (PLAN_REFACTOR.MD C7)", async () => {
    const origin = await configureRealRouteStorage();
    // Real merged acceptance runs execute many Playwright specs against one
    // long-lived server process, which shares this route's in-memory write
    // budget across every spec and blows past a fixed 120/60s ceiling. This
    // proves the budget is actually read from the server environment (not
    // hardcoded) by configuring a tiny limit and a fresh window, then
    // observing the real 429 at exactly that configured boundary.
    process.env.BROWSER_TELEMETRY_WRITE_LIMIT = "2";
    process.env.BROWSER_TELEMETRY_WINDOW_SECONDS = "60";

    // Force a fresh window regardless of budget already consumed by earlier
    // tests in this file/worker (the budget window is real in-process state,
    // not per-test-isolated real SQLite) by advancing the clock well past any
    // prior window before making a single real request.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 10 * 60_000);
      const post = () => browserEventsPost(new Request(`${origin}/api/v1/observability/browser-events`, {
        method: "POST", headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ events: [{ event: "client_error", route: "dashboard", metric: "stream", value: 0 }] }),
      }));
      const first = await post();
      const second = await post();
      const third = await post();
      expect(first.status).toBe(202);
      expect(second.status).toBe(202);
      expect(third.status).toBe(429);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses one request id in both an API error body and its response header", async () => {
    await configureRealRouteStorage();
    const response = await pairPost();
    const payload = await response.json() as { error: { request_id: string } };
    expect(response.status).toBe(410);
    expect(payload.error.request_id).toBe(response.headers.get("x-request-id"));
  });

  // NOTE: POST /api/v1/refresh calls next/server's connection() to force
  // dynamic rendering, which throws "called outside a request scope" unless
  // Next's own server actually dispatched the request — the same reason no
  // other test in this suite invokes GET /api/v1/dashboard directly either.
  // The real 429-after-a-real-rate-limit-exhaustion path for this exact route
  // is exercised end-to-end (real Next server, real SQLite, real HTTP) by the
  // black-box Playwright suite (tests/e2e/dashboard.spec.ts), and the shared
  // rate-limiter primitive itself (consumePublicRefreshRateLimit) already has
  // real-SQLite gray-box coverage in tests/integration/server-boundaries.test.ts.

  it("a real degraded component recorded through recordEvent actually changes the computed pill severity (PLAN_REFACTOR.MD 4.2)", async () => {
    await configureRealRouteStorage();
    getObservabilityRepository().recordEvent({
      occurred_at: new Date().toISOString(),
      component: "refresh",
      event: "refresh.partial",
      outcome: "degraded",
      safe_error_code: "invalid_measurement",
      source: "state_grid",
      metric: "grid_energy_month_current",
      failure_kind: "invalid",
    });
    const response = await observabilitySummaryGet();
    expect(response.status).toBe(200);
    const summary = observabilitySummarySchema.parse(await response.json());
    const refreshComponent = findComponentState(summary, "refresh");
    expect(refreshComponent?.status).toBe("degraded");
    // The pill computed "ok" purely from freshness/live signals (as it does in
    // real production for the grid item today); folding the real component
    // status must upgrade it to "warning" instead of silently staying "ok".
    expect(foldComponentSeverity("ok", refreshComponent?.status)).toBe("warning");
  });
});
