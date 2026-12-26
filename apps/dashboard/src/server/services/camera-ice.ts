import "server-only";

import { randomUUID } from "node:crypto";
import type { OperaIceServer } from "@/contracts/ice-servers";
import { getServerEnvironment } from "@/server/env";
import { issueTurnIceServer } from "@/server/opera/turn-rest";

/**
 * TURN credential issuance for the camera media path (PLAN_CAMERA_MEDIA.md §4
 * S1). This deliberately does not reinvent anything: it reuses opera's
 * Coturn REST secret (OPERA_TURN_SECRET_FILE) and use-auth-secret HMAC
 * machinery wholesale, because §2.6 established it is the same shared
 * server -- "这台是 PeachObj 的...密钥与 opera 共用一份". The only thing
 * parameterized in turn-rest.ts for this was the username's business prefix
 * ("cam" instead of "opera"), so shared Coturn logs can tell the two
 * workloads apart.
 *
 * TURN only matters to media, never to whether a caller may see anything:
 * every caller of issueCameraIceServers has already cleared
 * requireCameraAccess / resolveDeviceAccess. What this module gates on top of
 * that is purely "is a relay configured and working right now" -- and it
 * fails toward an empty list, not toward blocking the caller, because a
 * viewer at home never needs a relay at all (ICE picks the host candidate
 * pair) and must not be denied a look at their own house because a TURN
 * secret file went missing.
 */

export type CameraIceConfig = {
  readonly turnUrls: string[];
  readonly turnSecretFile: string;
  readonly turnTtlSeconds: number;
};

const turnUrlPattern = /^turn:/i;
const turnsUrlPattern = /^turns:/i;

/**
 * Reads and validates CAMERA_TURN_URLS eagerly, the same way lab-config.ts
 * validates OPERA_TURN_URLS. A `turns:` entry is a deployment mistake, not a
 * "TURN unavailable" state -- the verified Tencent Coturn deployment is
 * `no-tls no-dtls` (§2.6), so `turns:` can never actually work there -- and
 * must fail loud here rather than quietly issuing fewer servers later.
 */
export function getCameraIceConfig(input: NodeJS.ProcessEnv = process.env): CameraIceConfig {
  const environment = getServerEnvironment(input);
  const turnUrls = environment.CAMERA_TURN_URLS.split(",")
    .map((url) => url.trim())
    .filter((url) => url.length > 0);
  for (const url of turnUrls) {
    if (turnsUrlPattern.test(url) || !turnUrlPattern.test(url)) {
      throw new Error("CAMERA_TURN_URLS must contain only explicit turn: UDP/TCP URLs");
    }
  }
  return { turnUrls, turnSecretFile: environment.OPERA_TURN_SECRET_FILE, turnTtlSeconds: environment.OPERA_TURN_TTL_SECONDS };
}

/**
 * Issues the camera's TURN ICE server list for one session, or an empty one.
 *
 * Empty, never thrown, whenever no URLs are configured or the shared secret
 * file cannot be read: TURN only matters to a viewer who is off the home
 * network, and a signing failure here must not be able to take down access
 * for everyone at home too. A misconfigured `turns:` URL is different -- that
 * is caught earlier, eagerly, in getCameraIceConfig, because it is an
 * operator mistake rather than a runtime absence and deserves to fail loud.
 */
export function issueCameraIceServers(config: CameraIceConfig, sessionId: string = randomUUID()): OperaIceServer[] {
  if (config.turnUrls.length === 0) return [];
  try {
    return [
      issueTurnIceServer({
        urls: config.turnUrls,
        secretFile: config.turnSecretFile,
        ttlSeconds: config.turnTtlSeconds,
        sessionId,
        usernamePrefix: "cam",
      }),
    ];
  } catch {
    return [];
  }
}

/**
 * Derives STUN URLs from CAMERA_TURN_URLS for the go2rtc-side hole-punch-
 * first request (PLAN_GO2RTC.md §7.2 row 2, camera-go2rtc-ice.ts's
 * buildAllPolicyIceServers). Not a new env var: the verified production
 * deployment (ENV.md §5.5) is one Tencent Coturn box answering both roles at
 * `203.0.113.10:61000`, so a second, independently-configured STUN address
 * would just be a second place the same fact could drift out of sync.
 *
 * A `turn:` URL's `?transport=udp|tcp` query means nothing to a STUN Binding
 * request (STUN itself has no transport-negotiation query param -- go2rtc's
 * own ICE agent picks UDP unless the scheme says otherwise), so it is
 * stripped, and the two transport variants of the same host:port collapse to
 * one STUN entry rather than being sent as two identical-looking URLs.
 *
 * Pure and total: given no turn: URLs configured, returns []. This is fine
 * (not an error) -- unlike getCameraIceConfig's `turns:` rejection, a camera
 * with no TURN configured at all simply gets no STUN entry either, and the
 * hole-punch-first request falls back to whatever host candidates ICE can
 * gather on its own.
 */
export function deriveCameraStunUrls(config: Pick<CameraIceConfig, "turnUrls">): string[] {
  const seen = new Set<string>();
  const stunUrls: string[] = [];
  for (const turnUrl of config.turnUrls) {
    const withoutQuery = turnUrl.replace(/\?.*$/, "");
    const stunUrl = withoutQuery.replace(turnUrlPattern, "stun:");
    if (seen.has(stunUrl)) continue;
    seen.add(stunUrl);
    stunUrls.push(stunUrl);
  }
  return stunUrls;
}
