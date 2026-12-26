import "server-only";

import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { cameraAccessResponseSchema } from "@/contracts/camera-access";
import { getServerEnvironment } from "@/server/env";
import { apiError } from "@/server/http/api-response";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { getCameraIceConfig, issueCameraIceServers } from "@/server/services/camera-ice";
import {
  DEVICE_ID_COOKIE,
  SESSION_COOKIE,
  endorseRegistration,
  exchangeApprovalForCredential,
  grantDirectCredential,
  hasPasswordSession,
  readRequestCookie,
  registerDevice,
  resolveDeviceAccess,
  sessionCookie,
} from "@/server/services/device-access";
import { clientEgressIp } from "@/server/security/public-request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * PLAN_CAMERA.md §7.2: "应该在开启摄像头预览之前主动探测是否『本地能直接过
 * 认证』，不要把 WebRTC 的协商和我们的这种认证耦合在一起".
 *
 * This is that probe, and it is also §7.3's silent registration. One request,
 * because they are the same moment: the viewer opens the page, the device
 * either already has standing or quietly asks for it, and the answer arrives
 * before any WebRTC negotiation is attempted.
 *
 * What this replaces: the old flow discovered its own authorization state by
 * failing to negotiate, waited out CONNECT_TIMEOUT_MS = 8_000, then displayed
 * a guess -- "请确认在家中 Wi-Fi 下查看" -- that sent a viewer who was sitting
 * at home to go check their router while the real fault was elsewhere. Three
 * different failures were collapsed into one wrong sentence.
 *
 * NOTHING here is ever prompted. The elderly viewer's device cannot be asked
 * to type anything, and the user is away from home and cannot touch it
 * either, so the only workable shape is: register silently, show "等待授权",
 * and let the user approve it remotely from a session that typed the
 * password.
 */

/**
 * A deliberately coarse label for the approval list. The raw User-Agent never
 * reaches storage: this list is attacker-writable and is rendered to the
 * user, so the registering party must not choose what appears on that screen.
 * Everything here is a fixed string picked by us; the header only selects.
 */
function coarseDeviceLabel(userAgent: string | null): string {
  if (!userAgent) return "未知设备";
  const lower = userAgent.toLowerCase();
  const platform = lower.includes("ipad")
    ? "平板"
    : lower.includes("iphone") || lower.includes("android")
      ? "手机"
      : lower.includes("windows") || lower.includes("macintosh") || lower.includes("linux")
        ? "电脑"
        : "未知设备";
  const browser = lower.includes("edg/")
    ? "Edge"
    : lower.includes("chrome/")
      ? "Chrome"
      : lower.includes("firefox/")
        ? "Firefox"
        : lower.includes("safari/")
          ? "Safari"
          : "浏览器";
  return `${platform} · ${browser}`;
}

export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const environment = getServerEnvironment();

    let deviceId = readRequestCookie(request, DEVICE_ID_COOKIE);
    let issuedDeviceId: string | null = null;

    // Registration is attempted only for a device that has no identity yet.
    // A device that already has one re-registers on its own schedule (below)
    // so that its row's timestamp stays inside the approval list's window
    // while the user is actually looking for it.
    const endorsement = endorseRegistration(clientEgressIp(request));
    if (deviceId === null) {
      issuedDeviceId = randomUUID();
      deviceId = issuedDeviceId;
      registerDevice(issuedDeviceId, coarseDeviceLabel(request.headers.get("user-agent")), endorsement);
    } else {
      // Refresh the existing row so it stays visible in the pending window.
      // Harmless for an already-approved device: evaluatePendingApprovals
      // filters those out by approval, not by registration.
      registerDevice(deviceId, coarseDeviceLabel(request.headers.get("user-agent")), endorsement);
    }

    // This is where a device actually receives its credential. Two paths:
    //
    // PLAN_CAMERA_MEDIA.md §4 S3 -- an endorsement of 'home-network' means
    // THIS request's egress matches home's currently observed one, so the
    // device is granted on the spot, with no approval click at all. The CGNAT
    // risk that accepts (another customer on the same carrier could share
    // that address) is why grantDirectCredential still leaves the device
    // revocable exactly like an approved one -- see its own doc comment.
    //
    // Otherwise, the original §7.3 flow: the user's click could only ever
    // record a decision -- no response to a click in THEIR browser can put a
    // cookie on the elderly viewer's device -- so an already-approved device
    // collects its credential here, on its own next poll, with no
    // interaction of any kind. grantDirectCredential also falls through to
    // this for a device it declined to grant (already holds a live
    // credential, or was previously revoked), which is a no-op in both cases.
    const issuedCredential =
      deviceId === null
        ? null
        : endorsement === "home-network"
          ? (grantDirectCredential(deviceId) ?? exchangeApprovalForCredential(deviceId))
          : exchangeApprovalForCredential(deviceId);

    let effective = request;
    if (issuedDeviceId !== null) {
      // Re-read through a request carrying the id we just minted, so a
      // first-ever visit reports the same state its next request will see
      // rather than a stale "no-device-identity".
      effective = new Request(request.url, { headers: mergeCookie(effective.headers, DEVICE_ID_COOKIE, issuedDeviceId) });
    }
    if (issuedCredential !== null) {
      effective = new Request(request.url, { headers: mergeCookie(effective.headers, SESSION_COOKIE, issuedCredential.token) });
    }
    const decision = resolveDeviceAccess(effective);

    // PLAN_CAMERA_MEDIA.md §4 S2: ice_servers rides this same probe, gated by
    // the exact decision above and by nothing else -- there is no second
    // check to add or forget. It exists ONLY on the allowed branch (see
    // contracts/camera-access.ts): a caller that has not cleared
    // resolveDeviceAccess must not learn a TURN relay address exists, even an
    // empty list would say more than a missing key does.
    const body = cameraAccessResponseSchema.parse(
      decision.allow
        ? {
            state: "allowed",
            can_approve_devices: hasPasswordSession(request),
            ice_servers: issueCameraIceServers(getCameraIceConfig()),
            ...(issuedCredential !== null ? { issued_session: true } : {}),
          }
        : {
            // The §7.2 table's three cases collapse to two here on purpose:
            // 502/503 is about upstream reachability and is answered by the
            // media routes themselves, not by an authorization probe.
            state: decision.reason === "revoked" ? "revoked" : "awaiting-approval",
            can_approve_devices: hasPasswordSession(request),
          },
    );

    const response = decision.allow
      ? NextResponse.json(body, { headers: { "Cache-Control": "no-store", "X-Request-Id": id } })
      : NextResponse.json(body, { status: 401, headers: { "Cache-Control": "no-store", "X-Request-Id": id } });

    if (issuedDeviceId !== null) {
      const secure = new URL(environment.DASHBOARD_PUBLIC_ORIGIN).protocol === "https:";
      // Not HttpOnly: this is an identifier, not a credential, and the page
      // has a legitimate reason to show it (the user matches it against the
      // approval list). Nothing is granted by holding it.
      response.headers.append(
        "Set-Cookie",
        [`${DEVICE_ID_COOKIE}=${issuedDeviceId}`, "Path=/", "SameSite=Lax", secure ? "Secure" : "", "Max-Age=31536000"]
          .filter(Boolean)
          .join("; "),
      );
    }
    if (issuedCredential !== null) {
      response.headers.append("Set-Cookie", sessionCookie(issuedCredential.token, issuedCredential.expiresAt));
    }
    return response;
  });
}

function mergeCookie(headers: Headers, name: string, value: string): Headers {
  const merged = new Headers(headers);
  const existing = merged.get("cookie");
  merged.set("cookie", existing ? `${existing}; ${name}=${value}` : `${name}=${value}`);
  return merged;
}

export async function POST() {
  return withPublicRequestContext(async () =>
    apiError("validation_error", "该端点只支持 GET。", requireCurrentRequestId(), 405),
  );
}
