import { NextResponse } from "next/server";
import { browserEventBatchSchema } from "@/contracts/observability";
import { withPublicRequestContext } from "@/server/http/route-context";
import { assertSameOrigin } from "@/server/security/public-request";
import { getObservabilityRepository } from "@/server/observability";
import { getServerEnvironment } from "@/server/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const browserWriteWindow = { startedAt: 0, writes: 0 };

// The limit/window are read from the server environment on every call (see
// BROWSER_TELEMETRY_WRITE_LIMIT/BROWSER_TELEMETRY_WINDOW_SECONDS in
// src/server/env.ts) instead of being hardcoded, so a merged acceptance run
// that shares one server process across many spec files/agent packages can
// raise the ceiling without weakening the 120/60s production default.
function consumeBrowserWriteBudget(now = Date.now()): boolean {
  const environment = getServerEnvironment();
  const windowMs = environment.BROWSER_TELEMETRY_WINDOW_SECONDS * 1_000;
  if (now - browserWriteWindow.startedAt >= windowMs) {
    browserWriteWindow.startedAt = now;
    browserWriteWindow.writes = 0;
  }
  if (browserWriteWindow.writes >= environment.BROWSER_TELEMETRY_WRITE_LIMIT) return false;
  browserWriteWindow.writes += 1;
  return true;
}

export async function POST(request: Request) {
  return withPublicRequestContext(async () => {
    try { assertSameOrigin(request); } catch { return NextResponse.json({ accepted: false }, { status: 403, headers: { "Cache-Control": "no-store" } }); }
    if (getServerEnvironment().CLIENT_TELEMETRY_ENABLED !== "1") return NextResponse.json({ accepted: false }, { status: 503, headers: { "Cache-Control": "no-store" } });
    const body = await request.text();
    if (new TextEncoder().encode(body).byteLength > 16 * 1024) return NextResponse.json({ accepted: false }, { status: 413, headers: { "Cache-Control": "no-store" } });
    try {
      const parsed = browserEventBatchSchema.parse(JSON.parse(body));
      if (!consumeBrowserWriteBudget()) return NextResponse.json({ accepted: false }, { status: 429, headers: { "Cache-Control": "no-store" } });
      const repository = getObservabilityRepository();
      const now = new Date().toISOString();
      // PLAN_UI_FIX_2 §12.1/§12.2/§12.7: web_vital (a successful sample
      // carried no information the panel could use, and was 97.5% of
      // production's observability rows -- the reason a quiet "refresh"
      // failure could get evicted from the events list within minutes) was
      // removed at the producer (client-telemetry.tsx no longer exists), so
      // every event reaching this route is already a real failure (a
      // client-side error/rejection, or an SSE watchdog timeout).
      for (const event of parsed.events) {
        repository.recordEvent({
          occurred_at: now,
          component: "observability",
          event: "browser.metric",
          outcome: "degraded",
          safe_error_code: null,
          source: null,
          // sse_watchdog's own metric vocabulary is "stream" (browser-
          // observability.ts); client_error is a generic window error/
          // unhandledrejection with no specific metric to name.
          metric: event.event === "sse_watchdog" ? "stream" : null,
          failure_kind: event.event === "sse_watchdog" ? "unavailable" : null,
        });
      }
      return NextResponse.json({ accepted: true }, { status: 202, headers: { "Cache-Control": "no-store" } });
    } catch {
      return NextResponse.json({ accepted: false }, { status: 400, headers: { "Cache-Control": "no-store" } });
    }
  });
}
