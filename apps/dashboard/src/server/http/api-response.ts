import "server-only";

import { NextResponse } from "next/server";
import { apiErrorSchema, type ApiErrorCode } from "@/contracts/dashboard";

export const FAMILY_DATA_CACHE_CONTROL = "private, no-cache, max-age=0, must-revalidate";

export function apiError(code: ApiErrorCode, message: string, requestId: string, status: number): NextResponse {
  return NextResponse.json(apiErrorSchema.parse({ error: { code, message, request_id: requestId } }), {
    status,
    headers: { "Cache-Control": FAMILY_DATA_CACHE_CONTROL, "X-Request-Id": requestId },
  });
}

export function etagFor(version: string): string {
  return `"${version}"`;
}
