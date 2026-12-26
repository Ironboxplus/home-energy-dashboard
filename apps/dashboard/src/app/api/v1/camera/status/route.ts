import "server-only";
import { NextResponse } from "next/server";
import { getServerEnvironment } from "@/server/env";
import { requireCameraAccess } from "@/server/http/camera-access";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { fetchCameraBackendVideoStatus } from "@/server/services/camera-backend-video-status";
import type { CameraStatus } from "@/contracts/camera-status";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Authorization precedes the shared probe to avoid concurrent DVR logins.
let cached: CameraStatus | null = null;
let pending: Promise<CameraStatus> | null = null;
export function resetCameraStatusCacheForTests(): void {
  cached = null;
  pending = null;
}
async function readStatus(): Promise<CameraStatus> {
  if (cached && Date.now() - Date.parse(cached.checkedAt) < 5_000) return cached;
  if (pending) return pending;
  pending = (async () => {
    const device = await fetchCameraBackendVideoStatus(getServerEnvironment(), 3_000);
    cached = { device, checkedAt: new Date().toISOString() };
    return cached;
  })();
  try { return await pending; } finally { pending = null; }
}

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    return NextResponse.json(await readStatus(), { headers: { "Cache-Control": "no-store", "X-Request-Id": id } });
  });
}
