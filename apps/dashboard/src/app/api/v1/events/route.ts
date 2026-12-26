import { NextResponse } from "next/server";
import { EventBrokerCapacityError } from "@/server/events/event-broker";
import { withPublicRequestContext } from "@/server/http/route-context";
import { getDashboardRuntime } from "@/server/runtime/dashboard-runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    try {
      const runtime = getDashboardRuntime();
      runtime.start();
      const stream = await runtime.broker.open(request.headers.get("last-event-id"), request.signal);
      return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-store, no-transform", "X-Accel-Buffering": "no", Connection: "keep-alive" } });
    } catch (error) {
      if (error instanceof EventBrokerCapacityError) return NextResponse.json({ error: { code: "rate_limited" } }, { status: 429, headers: { "Cache-Control": "no-store" } });
      return NextResponse.json({ error: { code: "internal_error" } }, { status: 503, headers: { "Cache-Control": "no-store" } });
    }
  });
}
