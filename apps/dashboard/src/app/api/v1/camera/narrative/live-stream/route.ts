import "server-only";

import { NextResponse } from "next/server";
import { cameraNarrativeStreamIngestSchema } from "@/contracts/camera-narrative";
import { getServerEnvironment, readCameraNarrativeIngestToken } from "@/server/env";
import { apiError } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { requireIngestToken } from "@/server/http/ingest-auth";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { getNarrativeStreamHub, type NarrativeStreamHub, type NarrativeStreamListener } from "@/server/services/camera-narrative-stream";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Open panels are few (a household); the cap only stops a runaway client.
const MAX_LISTENERS = 16;
// Through Caddy and frp an idle stream must still say something now and then.
const KEEPALIVE_MS = 15_000;

const encoder = new TextEncoder();

function frame(event: Parameters<NarrativeStreamListener>[0]): Uint8Array {
  return encoder.encode(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
}

/** The panel's event stream with no access decision in it -- see serveCameraSnapshot. */
export function serveCameraNarrativeLiveStream(request: Request, id: string, hub: NarrativeStreamHub = getNarrativeStreamHub()): Response {
  if (hub.listenerCount >= MAX_LISTENERS) return apiError("rate_limited", "打开的实时面板太多了。", id, 429);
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
      send(frame({ event: "snapshot", data: hub.snapshot() }));
      unsubscribe = hub.subscribe((event) => send(frame(event)));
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
    return serveCameraNarrativeLiveStream(request, id);
  });
}

export async function POST(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const authFailure = requireIngestToken(request, readCameraNarrativeIngestToken(getServerEnvironment()), id);
    if (authFailure) return authFailure;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError("validation_error", "请求体必须是合法 JSON。", id, 400);
    }
    const parsed = cameraNarrativeStreamIngestSchema.safeParse(body);
    if (!parsed.success) return apiError("validation_error", "实时描述格式无效。", id, 400);
    getNarrativeStreamHub().ingest(parsed.data);
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store", "X-Request-Id": id } });
  });
}
