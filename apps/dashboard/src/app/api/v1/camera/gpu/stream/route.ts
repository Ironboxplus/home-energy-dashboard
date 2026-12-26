import "server-only";

import { getServerEnvironment } from "@/server/env";
import { requireCameraAccess } from "@/server/http/camera-access";
import { apiError } from "@/server/http/api-response";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { getGpuStreamHub, type GpuStreamEvent, type GpuStreamHub } from "@/server/services/camera-gpu-stream";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// A household has a few camera pages open; the cap only stops a runaway client.
const MAX_LISTENERS = 16;
// Through Caddy and frp an idle stream must still say something now and then.
const KEEPALIVE_MS = 15_000;

const encoder = new TextEncoder();

function frame(event: GpuStreamEvent): Uint8Array {
  if (event.kind === "unavailable") return encoder.encode("event: unavailable\ndata: {}\n\n");
  return encoder.encode(`event: gpu\ndata: ${JSON.stringify(event.sample)}\n\n`);
}

/**
 * The graphics-card readings for the playback chip, with no access decision in
 * it -- see serveCameraSnapshot. Every browser shares the hub's one upstream
 * fetch to go2rtc. `gpu` carries a reading; `unavailable` says there is none
 * right now (go2rtc down, or no NVIDIA card there) and the page hides the chip.
 */
export function serveCameraGpuStream(request: Request, id: string, hub: GpuStreamHub = getGpuStreamHub()): Response {
  if (hub.listenerCount >= MAX_LISTENERS) return apiError("rate_limited", "打开的摄像头页面太多了。", id, 429);
  let unsubscribe = () => {};
  let keepalive: ReturnType<typeof setInterval> | undefined;
  const close = () => {
    unsubscribe();
    if (keepalive) clearInterval(keepalive);
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (bytes: Uint8Array) => {
        try {
          controller.enqueue(bytes);
        } catch {
          close();
        }
      };
      send(encoder.encode("retry: 3000\n\n"));
      let lastKind: GpuStreamEvent["kind"] | null = null;
      unsubscribe = hub.subscribe((event) => {
        // `unavailable` is one message per outage, not one per failed retry
        if (event.kind === "unavailable" && lastKind === "unavailable") return;
        lastKind = event.kind;
        send(frame(event));
      });
      keepalive = setInterval(() => send(encoder.encode(": keepalive\n\n")), KEEPALIVE_MS);
      request.signal.addEventListener("abort", () => {
        close();
        try {
          controller.close();
        } catch {
          // already closed by the client going away
        }
      }, { once: true });
    },
    cancel: close,
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
      "X-Request-Id": id,
    },
  });
}

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    // The readings come from the same go2rtc as live; without it there is nothing to relay.
    if (!getServerEnvironment().CAMERA_SIGNAL_RUNG0_URL) return Response.json({ error: "显卡读数尚未启用。" }, { status: 404, headers: { "Cache-Control": "no-store", "X-Request-Id": id } });
    return serveCameraGpuStream(request, id);
  });
}
