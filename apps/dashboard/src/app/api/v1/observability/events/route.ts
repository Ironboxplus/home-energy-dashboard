import { NextResponse } from "next/server";
import { withPublicRequestContext } from "@/server/http/route-context";
import { getObservabilityRepository } from "@/server/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return withPublicRequestContext(async () => {
    try { return NextResponse.json({ events: getObservabilityRepository().listEvents() }, { headers: { "Cache-Control": "no-store, no-transform" } }); }
    catch { return NextResponse.json({ events: [] }, { headers: { "Cache-Control": "no-store, no-transform" } }); }
  });
}
