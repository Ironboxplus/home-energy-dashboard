import "server-only";

import { timingSafeEqual } from "node:crypto";
import {
  evaluateDeviceAccess,
  evaluatePendingApprovals,
  evaluateRegistrationEndorsement,
  isObservableHomeEgress,
  type ApprovedDevice,
  type DeviceAccessDecision,
  type PendingApprovalsView,
  type RegistrationEndorsement,
} from "@/domain/device-authorization";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { DeviceAccessRepository } from "@/server/db/repositories/device-access-repository";
import { getServerEnvironment, readCameraPassword, readDashboardSessionSecret } from "@/server/env";

/**
 * PLAN_CAMERA.md §7.3's issuance and check point, joined to real storage.
 *
 * Everything policy-shaped lives in domain/device-authorization.ts and is
 * unit-tested there; this file only supplies that policy with real records
 * and applies the result. The one judgement made here rather than there is
 * what to do when the credential store is unconfigured -- see
 * withRepository.
 */

/** Set on the viewer's device at registration. An identifier, never a secret. */
export const DEVICE_ID_COOKIE = "home_device_id";
/** The credential itself. HttpOnly; the page never reads it. */
export const SESSION_COOKIE = "home_camera_session";

export function readRequestCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    return value === "" ? null : value;
  }
  return null;
}

/** Builds the Set-Cookie value carrying a freshly issued credential. */
export function sessionCookie(token: string, expiresAt: string): string {
  const secure = new URL(getServerEnvironment().DASHBOARD_PUBLIC_ORIGIN).protocol === "https:";
  // HttpOnly: the page never needs to read this, and not reading it is what
  // keeps a script injected into the page from walking off with it.
  // SameSite=Lax, not None: nothing cross-site ever needs this credential.
  return [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    secure ? "Secure" : "",
    `Expires=${new Date(expiresAt).toUTCString()}`,
  ]
    .filter(Boolean)
    .join("; ");
}

/**
 * Runs `operation` against the credential store, or returns `unconfigured`
 * when no session secret is set.
 *
 * Callers must treat `unconfigured` as refuse-everyone. That is the whole
 * reason this returns a discriminated result instead of throwing or
 * defaulting: on 2026-09-08 all four camera reads were open to the internet
 * and three of them merely *looked* closed because an environment variable
 * was missing. A missing variable is not an access control, and the fix must
 * not reintroduce the same shape by treating "no secret" as "no checking".
 */
function withRepository<T>(operation: (repository: DeviceAccessRepository, now: Date) => T): { ok: true; value: T } | { ok: false } {
  const environment = getServerEnvironment();
  const secret = readDashboardSessionSecret(environment);
  if (!secret) return { ok: false };
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    return { ok: true, value: operation(new DeviceAccessRepository(database, secret), new Date()) };
  } finally {
    database.close();
  }
}

/** The single check point in front of every camera and opera read. */
export function resolveDeviceAccess(request: Request): DeviceAccessDecision {
  const deviceId = readRequestCookie(request, DEVICE_ID_COOKIE);
  const token = readRequestCookie(request, SESSION_COOKIE);

  const result = withRepository((repository, now) => {
    const credential = token ? repository.authenticate(token, now) : null;

    // Only a credential the request actually presented can produce an
    // unrevoked approval -- domain/device-authorization.ts states this as an
    // invariant the caller must uphold, and this is where it is upheld.
    // 'direct' (PLAN_CAMERA_MEDIA.md §4 S3) counts exactly like 'approval'
    // here: both mean "this device may access", and evaluateDeviceAccess has
    // no reason to treat a direct home-network grant any differently from a
    // human's click once the credential exists. What differs is only how it
    // came to exist, which is what issuedVia itself already records.
    let approval: ApprovedDevice | null =
      credential !== null &&
      (credential.issuedVia === "approval" || credential.issuedVia === "direct") &&
      credential.deviceId !== null &&
      credential.deviceId === deviceId
        ? { deviceId: credential.deviceId, approvedAtMs: Date.parse(credential.createdAt), revokedAtMs: null }
        : null;

    // A revoked record may come from a plain lookup: it can only ever deny,
    // and without it a revoked device would be told "等待授权" and wait for
    // an approval that already happened and was taken away.
    if (approval === null && deviceId !== null) {
      const latest = repository.findApprovalForDevice(deviceId);
      if (latest !== null && latest.revokedAtMs !== null) approval = latest;
    }

    return evaluateDeviceAccess({
      hasPasswordSession: credential !== null && credential.issuedVia === "password",
      deviceId,
      approval,
      hasPendingRegistration: deviceId !== null && repository.hasRegistration(deviceId),
    });
  });

  if (!result.ok) {
    return deviceId === null ? { allow: false, reason: "no-device-identity" } : { allow: false, reason: "unknown-device" };
  }
  return result.value;
}

/** True only for a session that typed the password -- gates the approval UI. */
export function hasPasswordSession(request: Request): boolean {
  const token = readRequestCookie(request, SESSION_COOKIE);
  if (!token) return false;
  const result = withRepository((repository, now) => repository.authenticate(token, now));
  return result.ok && result.value !== null && result.value.issuedVia === "password";
}

/**
 * Records where home currently appears from, using a request already
 * authenticated as coming from home.
 *
 * The observer is the narrative ingest job on `.11`, which posts to the public
 * origin (`deploy/camera-vlm/README.md`: `-DashboardBaseUrl` is the real
 * production origin, and the container binds `127.0.0.1:3010` so that origin
 * is the only way in). The address the reverse proxy sees on those requests is
 * therefore home's current public egress -- no new endpoint, no new secret,
 * and nothing configured that can go stale without anyone noticing.
 *
 * Silently ignores anything that is not plausibly a public egress. That is not
 * defensive padding: the same job pointed at the overlay would arrive as
 * `10.10.10.11`, every browser would then mismatch, and the approval screen
 * would confidently tell the user that the device in their parent's living
 * room is not on the home network. Saying nothing is fine; being confidently
 * wrong on that screen is not.
 *
 * Never fails a caller. This runs on the tail of an ingest write whose real
 * job is to store narrative; losing an observation costs an endorsement, and
 * an endorsement is a hint.
 */
export function observeHomeEgress(clientEgressIp: string | null): void {
  if (!isObservableHomeEgress(clientEgressIp)) return;
  try {
    withRepository((repository, now) => repository.recordHomeEgressObservation(clientEgressIp!, now));
  } catch {
    // Swallowed on purpose, and this is the one place in this file where that
    // is right: the caller is an ingest write whose actual job is to store
    // narrative from the VLM batch. Failing that write because a hint could
    // not be updated would trade a day of narrative for an endorsement.
  }
}

/**
 * The endorsement shown beside a registration, never a gate. "unknown" when
 * nothing has been observed recently -- displayed as nothing at all, because a
 * device we cannot place must not look like one we vouched for.
 */
export function endorseRegistration(clientEgressIp: string | null): RegistrationEndorsement {
  const result = withRepository((repository, now) =>
    evaluateRegistrationEndorsement({
      clientEgressFingerprint: clientEgressIp === null ? null : repository.fingerprintEgress(clientEgressIp),
      homeEgress: repository.readHomeEgressObservation(),
      nowMs: now.getTime(),
    }),
  );
  return result.ok ? result.value : "unknown";
}

export function registerDevice(deviceId: string, userAgentLabel: string, endorsement: RegistrationEndorsement): boolean {
  return withRepository((repository, now) => repository.register(deviceId, userAgentLabel, endorsement, now)).ok;
}

export function listPendingApprovals(): PendingApprovalsView | null {
  const result = withRepository((repository, now) =>
    evaluatePendingApprovals(repository.listRegistrations(), repository.listDeviceApprovals(), now.getTime()),
  );
  return result.ok ? result.value : null;
}

export function listApprovedDevices(): ApprovedDevice[] | null {
  const result = withRepository((repository) => repository.listDeviceApprovals().filter((device) => device.revokedAtMs === null));
  return result.ok ? result.value : null;
}

/** Records the user's decision. Mints nothing -- see the repository method. */
export function approveDevice(deviceId: string): boolean {
  const result = withRepository((repository, now) => repository.approveDevice(deviceId, now));
  return result.ok && result.value;
}

export function revokeDevice(deviceId: string): boolean {
  const result = withRepository((repository, now) => repository.revokeDevice(deviceId, now));
  return result.ok && result.value;
}

/**
 * The approved device collecting its own credential, on its own next
 * request. Null when it is not approved, is revoked, or already holds a live
 * one -- so polling is free and unapproved polling stays worthless.
 */
export function exchangeApprovalForCredential(deviceId: string): { token: string; expiresAt: string } | null {
  const result = withRepository((repository, now) => repository.issueCredentialForApprovedDevice(deviceId, now));
  if (!result.ok || result.value === null) return null;
  return { token: result.value.token, expiresAt: result.value.expiresAt };
}

/**
 * PLAN_CAMERA_MEDIA.md §4 S3, "直连即凭证": a registration whose egress
 * matches home's observed one right now is granted on the spot -- see
 * DeviceAccessRepository.grantDirectCredential for the storage-level
 * reasoning, including the CGNAT risk this accepts knowingly and why
 * revocation still works unchanged. Callers must only reach this when
 * evaluateRegistrationEndorsement returned 'home-network' for THIS request;
 * 'elsewhere' and 'unknown' fall back to the existing approval flow.
 */
export function grantDirectCredential(deviceId: string): { token: string; expiresAt: string } | null {
  const result = withRepository((repository, now) => repository.grantDirectCredential(deviceId, now));
  if (!result.ok || result.value === null) return null;
  return { token: result.value.token, expiresAt: result.value.expiresAt };
}

/**
 * Checks the one root credential.
 *
 * timingSafeEqual, unlike the session-token path: this value is human-chosen
 * and therefore low-entropy enough that a comparison's duration would leak
 * its prefix. The length check before it is unavoidable (timingSafeEqual
 * throws on unequal lengths) and leaks only the length.
 */
export function verifyCameraPassword(presented: string): boolean {
  const expected = readCameraPassword(getServerEnvironment());
  if (!expected) return false;
  const presentedBytes = Buffer.from(presented, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (presentedBytes.length !== expectedBytes.length) return false;
  return timingSafeEqual(presentedBytes, expectedBytes);
}

export function createPasswordSession(deviceLabel: string): { token: string; expiresAt: string } | null {
  const result = withRepository((repository, now) => repository.createPasswordSession(deviceLabel, now));
  return result.ok ? { token: result.value.token, expiresAt: result.value.expiresAt } : null;
}

/**
 * Rate limits for password attempts. Two buckets, and the second one is not
 * redundant.
 *
 * Per-subject (5 per 10 minutes) is keyed by the caller's hashed egress
 * address, which an attacker with a proxy pool simply rotates -- each new
 * address is a fresh bucket, so on its own this bounds nothing. The password
 * is human-chosen and may well be short; a six-digit one is a million
 * candidates, which is an afternoon's work at unbounded rates.
 *
 * So a global bucket caps total guessing regardless of where it comes from.
 * 30 per hour leaves an attacker needing decades for a six-digit space while
 * being far more than one person typing one password will ever use.
 *
 * The trade-off is real and taken deliberately: an attacker who burns the
 * global bucket locks the legitimate user out for the rest of that hour. That
 * is a temporary, self-healing denial of service, weighed against a permanent
 * compromise of the one root credential -- and the user's own device, once it
 * holds a credential, is unaffected either way because it never logs in again.
 */
export function consumePasswordAttempt(subject: string): boolean {
  const result = withRepository((repository, now) => {
    if (!repository.consumeRateLimit("camera_password_global", "all", now, 30, 60 * 60_000)) return false;
    return repository.consumeRateLimit("camera_password", subject, now, 5, 10 * 60_000);
  });
  return result.ok && result.value;
}
