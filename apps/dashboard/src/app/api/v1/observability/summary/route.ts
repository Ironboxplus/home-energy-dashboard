import { NextResponse } from "next/server";
import { withPublicRequestContext } from "@/server/http/route-context";
import { getObservabilityRepository } from "@/server/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return withPublicRequestContext(async () => {
    try {
      return NextResponse.json(getObservabilityRepository().summary(), { headers: { "Cache-Control": "no-store, no-transform" } });
    } catch {
      return NextResponse.json({ schema_version: "1.0", generated_at: new Date().toISOString(), components: [{ component: "observability", status: "unavailable", observed_at: new Date().toISOString(), safe_error_code: "storage_unavailable" }], minute_buckets: [] }, { headers: { "Cache-Control": "no-store, no-transform" } });
    }
  });
}
