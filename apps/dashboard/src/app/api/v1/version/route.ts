import { NextResponse } from "next/server";
import { FAMILY_DATA_CACHE_CONTROL } from "@/server/http/api-response";
export const runtime = "nodejs";
export async function GET() { return NextResponse.json({ web_version: "0.1.0-rc.2", api_schema_version: "1.0" }, { headers: { "Cache-Control": FAMILY_DATA_CACHE_CONTROL } }); }
