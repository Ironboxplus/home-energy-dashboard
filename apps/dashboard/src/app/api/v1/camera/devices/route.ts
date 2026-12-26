import "server-only";

import { NextResponse } from "next/server";
import { apiError } from "@/server/http/api-response";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { assertSameOrigin } from "@/server/security/public-request";
import { approveDevice, hasPasswordSession, listApprovedDevices, listPendingApprovals, revokeDevice } from "@/server/services/device-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The approval surface (PLAN_CAMERA.md §7.3).
 *
 * Visible ONLY to a session that typed the password -- deliberately not to an
 * approved device. If an approved device could see this list, any approved
 * device could approve the next one, and the password would stop being the
 * root of trust: the chain would have a second origin.
 *
 * §7.3 also requires the revocation entry point ("必须留吊销入口"), so listing
 * and revoking live here together rather than being split across a surface
 * the user has to go find.
 */

function requirePasswordSession(request: Request, id: string): Response | null {
  if (hasPasswordSession(request)) return null;
  // 401, not 403: this becomes an allow the moment the user logs in.
  return apiError("unauthorized", "需要先输入密码。", id, 401);
}

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requirePasswordSession(request, id);
    if (denied) return denied;

    const pending = listPendingApprovals();
    const approved = listApprovedDevices();
    if (pending === null || approved === null) {
      return apiError("internal_error", "凭证存储尚未配置。", id, 503);
    }

    return NextResponse.json(
      {
        pending: pending.entries.map((entry) => ({
          device_id: entry.deviceId,
          registered_at: new Date(entry.registeredAtMs).toISOString(),
          label: entry.userAgentLabel,
          previously_revoked: entry.previouslyRevoked,
          // Shown as-is, including "unknown". A device we cannot place must
          // not be rendered as one we vouched for.
          endorsement: entry.endorsement,
        })),
        // Never silently truncated: a capped list that reported itself as
        // complete would read as "this is everything" when it is not.
        hidden_by_cap: pending.hiddenByCap,
        // The normal flow produces exactly one entry -- the user just asked
        // one person to open one page. More than a handful means either other
        // household devices are opening the dashboard right now or someone is
        // stuffing the list, and the UI should say so before a click.
        flood_suspected: pending.floodSuspected,
        approved: approved.map((device) => ({
          device_id: device.deviceId,
          approved_at: new Date(device.approvedAtMs).toISOString(),
        })),
      },
      { headers: { "Cache-Control": "no-store", "X-Request-Id": id } },
    );
  });
}

export async function POST(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    try {
      assertSameOrigin(request);
    } catch {
      return apiError("forbidden", "请求来源不被允许。", id, 403);
    }
    const denied = requirePasswordSession(request, id);
    if (denied) return denied;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError("validation_error", "请求体必须是合法 JSON。", id, 400);
    }
    const fields = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    const deviceId = fields.device_id;
    const action = fields.action;
    if (typeof deviceId !== "string" || deviceId.length === 0 || (action !== "approve" && action !== "revoke")) {
      return apiError("validation_error", "需要 device_id 与 action（approve 或 revoke）。", id, 400);
    }

    const changed = action === "approve" ? approveDevice(deviceId) : revokeDevice(deviceId);
    if (!changed) {
      // Approve refuses a device that never registered, revoke refuses one
      // that was never approved. Both mean the request did not come from the
      // list this page renders.
      return apiError("validation_error", "该设备不在可操作的列表中。", id, 404);
    }
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store", "X-Request-Id": id } });
  });
}
