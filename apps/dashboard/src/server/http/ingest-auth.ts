import "server-only";

import { timingSafeEqual } from "node:crypto";
import { apiError } from "@/server/http/api-response";

function equal(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

/**
 * Guards the camera narrative ingest routes -- the one inbound
 * machine-to-machine write in this app (the VLM batch job on `.11` pushing
 * results here). `expectedToken` is null when
 * CAMERA_NARRATIVE_INGEST_TOKEN_FILE isn't configured, which is a
 * deployment-not-finished state and gets the same 503 an unconfigured
 * upstream gets elsewhere in this app, not a 403 that would suggest the
 * caller did something wrong.
 */
export function requireIngestToken(request: Request, expectedToken: string | null, requestId: string): Response | null {
  if (!expectedToken) return apiError("internal_error", "写入尚未配置。", requestId, 503);
  const header = request.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (!presented || !equal(presented, expectedToken)) return apiError("forbidden", "鉴权失败。", requestId, 403);
  return null;
}
