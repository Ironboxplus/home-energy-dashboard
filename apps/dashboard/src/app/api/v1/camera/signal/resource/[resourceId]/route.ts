import "server-only";

import { NextResponse } from "next/server";
import { getServerEnvironment } from "@/server/env";
import { apiError } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { cameraWhepResources } from "@/server/services/camera-whep-resources";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The browser's handle on one WHEP resource that signal/route.ts opened on
 * its behalf (PLAN_CAM_ICE_TRICKLE): PATCH trickles ICE candidates to it,
 * DELETE releases it. Both go through the same requireCameraAccess gate as
 * the POST that created it, and both only work for the X-Camera-Session-ID that
 * created it -- camera-whep-resources.ts keeps the real `.11` URL and never
 * hands it out.
 *
 * Only ordinary trickle is relayed. An ICE restart (a fragment carrying new
 * credentials, If-Match: *) is refused here: nothing in the dashboard issues
 * one, and relaying it would let a browser renegotiate a live media session
 * through a path nobody has tested.
 */

const CAMERA_SESSION_ID_HEADER = "X-Camera-Session-ID";
const TRICKLE_CONTENT_TYPE = "application/trickle-ice-sdpfrag";
/** A trickle fragment is a few candidate lines; anything larger is not one. */
const MAX_FRAGMENT_BYTES = 16 * 1024;

type Context = { params: Promise<{ resourceId: string }> };

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    const { resourceId } = await context.params;
    return serveResourcePatch(request, resourceId, id);
  });
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const { resourceId } = await context.params;
    const denied = requireCameraAccess(request, id);
    if (denied) {
      // Teardown-only exception: if a device's session was just revoked or
      // expired while its live preview was still open, refusing its own
      // pagehide DELETE would leave its go2rtc consumer running as a 45s
      // zombie. Only permit teardown when the caller presents BOTH the exact
      // unguessable resourceId AND the matching X-Camera-Session-ID that
      // created it; any unknown or mismatched pair still gets the original 401
      // so unauthenticated callers gain no resource-existence oracle.
      const owned = cameraWhepResources.lookup(resourceId, request.headers.get(CAMERA_SESSION_ID_HEADER));
      if (!owned) return denied;
    }
    return serveResourceDelete(request, resourceId, id);
  });
}

export async function serveResourcePatch(request: Request, resourceId: string, id: string): Promise<Response> {
  const resource = cameraWhepResources.lookup(resourceId, request.headers.get(CAMERA_SESSION_ID_HEADER));
  if (!resource) return apiError("validation_error", "这个连接已经结束了。", id, 404);

  const contentType = request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== TRICKLE_CONTENT_TYPE) {
    return apiError("validation_error", `Content-Type 必须是 ${TRICKLE_CONTENT_TYPE}。`, id, 415);
  }
  const ifMatch = request.headers.get("If-Match")?.trim();
  if (ifMatch === "*") {
    return apiError("validation_error", "不支持重启 ICE。", id, 412);
  }
  if (ifMatch && resource.etag && ifMatch !== resource.etag) {
    return apiError("validation_error", "ICE 会话版本已过期。", id, 412);
  }
  const fragment = await request.text();
  if (fragment.length === 0 || Buffer.byteLength(fragment, "utf8") > MAX_FRAGMENT_BYTES) {
    return apiError("validation_error", "候选片段为空或过大。", id, 400);
  }

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(resource.upstreamUrl, {
      method: "PATCH",
      headers: resource.etag ? { "Content-Type": TRICKLE_CONTENT_TYPE, "If-Match": resource.etag } : { "Content-Type": TRICKLE_CONTENT_TYPE },
      body: fragment,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(getServerEnvironment().CAMERA_SIGNAL_TIMEOUT_MS)]),
      cache: "no-store",
    });
  } catch {
    return apiError("upstream_unavailable", "摄像头暂时不可用。", id, 502);
  }
  if (upstreamResponse.status === 404) {
    await upstreamResponse.body?.cancel().catch(() => undefined);
    cameraWhepResources.forget(resourceId);
    return apiError("validation_error", "这个连接已经结束了。", id, 404);
  }
  if (upstreamResponse.status !== 204 && upstreamResponse.status !== 200) {
    await upstreamResponse.body?.cancel().catch(() => undefined);
    // Never the upstream body: it can name `.11`.
    return apiError("upstream_unavailable", "摄像头拒绝了这批候选地址。", id, 502);
  }
  await upstreamResponse.body?.cancel().catch(() => undefined);
  const etag = upstreamResponse.headers.get("ETag");
  cameraWhepResources.updateEtag(resourceId, etag);
  const headers: Record<string, string> = { "Cache-Control": "no-store", "X-Request-Id": id };
  if (etag) headers.ETag = etag;
  return new NextResponse(null, { status: 204, headers });
}

export async function serveResourceDelete(request: Request, resourceId: string, id: string): Promise<Response> {
  const resource = cameraWhepResources.lookup(resourceId, request.headers.get(CAMERA_SESSION_ID_HEADER));
  // Idempotent, like go2rtc's own DELETE: an already-forgotten resource is
  // already released as far as this viewer is concerned.
  if (!resource) return new NextResponse(null, { status: 204, headers: { "X-Request-Id": id } });
  cameraWhepResources.forget(resourceId);
  try {
    const headers: Record<string, string> = {};
    if (resource.etag) headers["If-Match"] = resource.etag;
    const deleteTimeoutMs = Math.min(5_000, getServerEnvironment().CAMERA_SIGNAL_TIMEOUT_MS);
    // Deliberately bounded by AbortSignal.timeout only (NOT request.signal):
    // a closing tab or older WebView (Chrome 74) may drop its TCP connection
    // before reading our 204, and aborting the upstream DELETE after forgetting
    // resourceId would leave go2rtc holding a 45s zombie consumer.
    const upstreamResponse = await fetch(resource.upstreamUrl, {
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(deleteTimeoutMs),
      cache: "no-store",
    });
    await upstreamResponse.body?.cancel().catch(() => undefined);
  } catch {
    // go2rtc also releases the session on its own once ICE goes away.
  }
  return new NextResponse(null, { status: 204, headers: { "X-Request-Id": id } });
}
