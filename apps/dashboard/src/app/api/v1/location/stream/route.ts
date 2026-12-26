import "server-only";

import { apiError } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { getDashboardRuntime } from "@/server/runtime/dashboard-runtime";
import { getCampusLocationSnapshot } from "@/server/services/campus-location";
import { hasPasswordSession, resolveDeviceAccess } from "@/server/services/device-access";
import { getLocationStreamHub, type LocationStreamEvent, type LocationStreamHub } from "@/server/services/location-stream";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_LISTENERS = 16;
const KEEPALIVE_MS = 15_000;
const encoder = new TextEncoder();

function frame(event: LocationStreamEvent): Uint8Array {
  return encoder.encode(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
}

export async function serveLocationStream(
  request: Request,
  id: string,
  hub: LocationStreamHub = getLocationStreamHub(),
): Promise<Response> {
  if (hub.listenerCount >= MAX_LISTENERS) {
    return apiError("rate_limited", "打开的实时位置页面太多了。", id, 429);
  }
  const canManageSharing = hasPasswordSession(request);
  const initial = await getCampusLocationSnapshot({ canManageSharing });

  let closed = false;
  let unsubscribe = () => {};
  let keepalive: ReturnType<typeof setInterval> | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const close = () => {
    if (closed) return;
    closed = true;
    unsubscribe();
    if (keepalive) {
      clearInterval(keepalive);
      keepalive = undefined;
    }
    if (streamController) {
      try {
        streamController.close();
      } catch {
        // already closed by client
      }
      streamController = null;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (request.signal.aborted) {
        close();
        return;
      }
      const send = (bytes: Uint8Array) => {
        if (closed) return;
        try {
          controller.enqueue(bytes);
        } catch {
          close();
        }
      };
      const stillAllowed = () => {
        if (closed) return false;
        if (!resolveDeviceAccess(request).allow) {
          close();
          return false;
        }
        return true;
      };
      send(encoder.encode("retry: 3000\n\n"));
      send(frame({ event: "snapshot", data: initial }));
      unsubscribe = hub.subscribe((ev) => {
        if (!stillAllowed()) return;
        send(
          frame({
            event: ev.event,
            data: { ...ev.data, can_manage_sharing: canManageSharing },
          }),
        );
      });
      keepalive = setInterval(() => {
        if (!stillAllowed()) return;
        send(encoder.encode(": keepalive\n\n"));
      }, KEEPALIVE_MS);
      request.signal.addEventListener("abort", close, { once: true });
    },
    cancel() {
      close();
    },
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
    try {
      getDashboardRuntime().start();
    } catch {
      // Realtime collector may be disabled in test environments.
    }
    return serveLocationStream(request, id);
  });
}
