import "server-only";

import { requireCameraAccess } from "@/server/http/camera-access";
import { apiError } from "@/server/http/api-response";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { freshWindowMs, listCameraDetectionMarks } from "@/server/services/camera-detections";
import { getDetectionStreamHub, type DetectionStreamHub } from "@/server/services/camera-detection-stream";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Open camera pages are few (a household); the cap only stops a runaway client.
const MAX_LISTENERS = 16;
// Through Caddy and frp an idle stream must still say something now and then.
const KEEPALIVE_MS = 15_000;
const OBJECT_ID = 2;

const encoder = new TextEncoder();

function frame(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * The toast feed with no access decision in it -- see serveCameraSnapshot.
 * `snapshot` first (marks that started in the last ten minutes), then one
 * `mark` event per new fresh mark. The page de-duplicates by `start`, so a
 * reconnect's snapshot never raises the same toast twice.
 */
export function serveCameraDetectionStream(request: Request, id: string, hub: DetectionStreamHub = getDetectionStreamHub(), nowMs: () => number = Date.now): Response {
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
      // Subscribe before reading the snapshot so a mark written in between is not lost (the page de-duplicates).
      unsubscribe = hub.subscribe((mark) => send(frame("mark", mark)));
      const now = nowMs();
      let recent: ReturnType<typeof listCameraDetectionMarks> = [];
      try {
        const windowMs = freshWindowMs();
        const since = now - windowMs;
        recent = listCameraDetectionMarks(OBJECT_ID, new Date(since).toISOString(), new Date(now + windowMs).toISOString())
          .filter((mark) => Date.parse(mark.start) >= since);
      } catch {
        // an unreadable store gives an empty snapshot; live marks still flow
      }
      send(frame("snapshot", { marks: recent }));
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
    return serveCameraDetectionStream(request, id);
  });
}
