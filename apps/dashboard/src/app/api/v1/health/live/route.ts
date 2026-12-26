import { NextResponse } from "next/server";
import { liveHealth } from "@/server/health/readiness";
import { withPublicRequestContext } from "@/server/http/route-context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return withPublicRequestContext(async () => NextResponse.json(liveHealth(), { headers: { "Cache-Control": "no-store, no-transform" } }));
}
