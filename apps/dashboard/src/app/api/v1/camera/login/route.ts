import "server-only";

import { NextResponse } from "next/server";
import { apiError } from "@/server/http/api-response";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { requestSubject } from "@/server/security/public-request";
import { consumePasswordAttempt, createPasswordSession, sessionCookie, verifyCameraPassword } from "@/server/services/device-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The one place a password is ever typed (PLAN_CAMERA.md §7.3: "信任的根只有
 * 一个：密码").
 *
 * Reached only when the user deliberately opens it on their own device.
 * Nothing ever redirects here, and no camera route ever answers with a prompt
 * to come here -- the elderly viewer's device must never be shown a password
 * field, because it cannot use one and nobody can reach it to try.
 *
 * There is no username. There is exactly one person who types this.
 */
export async function POST(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();

    // Rate limited before the password is even read, and keyed by the
    // caller's hashed egress: 5 per 10 minutes makes online guessing
    // pointless while staying far above what one person typing one password
    // will ever need.
    if (!consumePasswordAttempt(requestSubject(request))) {
      return apiError("rate_limited", "尝试过于频繁，请稍后再试。", id, 429);
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError("validation_error", "请求体必须是合法 JSON。", id, 400);
    }
    const password = typeof body === "object" && body !== null ? (body as Record<string, unknown>).password : undefined;
    if (typeof password !== "string" || password.length === 0) {
      return apiError("validation_error", "缺少密码。", id, 400);
    }

    if (!verifyCameraPassword(password)) {
      // Same answer for "wrong password" and "no password configured on this
      // deployment". The second is a deployment state the caller has no
      // business distinguishing, and telling them apart would say whether
      // this instance has a camera worth attacking.
      return apiError("unauthorized", "密码不正确。", id, 401);
    }

    const issued = createPasswordSession("用户设备");
    if (issued === null) {
      return apiError("internal_error", "凭证存储尚未配置。", id, 503);
    }

    const response = NextResponse.json(
      { ok: true },
      { headers: { "Cache-Control": "no-store", "X-Request-Id": id } },
    );
    response.headers.append("Set-Cookie", sessionCookie(issued.token, issued.expiresAt));
    return response;
  });
}
