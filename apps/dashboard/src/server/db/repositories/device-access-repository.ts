import "server-only";

import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { ApprovedDevice, DeviceRegistration, HomeEgressObservation, RegistrationEndorsement } from "@/domain/device-authorization";
import type { SqliteDatabase } from "@/server/db/connection";

/**
 * Storage for PLAN_CAMERA.md §7.3's single credential.
 *
 * Reuses device_sessions from 0001_initial.sql -- the dashboard used to be
 * paired, and when it was deliberately made public-read the code was deleted
 * while the tables stayed. What is reused is the good part: 256-bit random
 * tokens stored only as HMAC-SHA256(secret, token), looked up by that hash
 * through a UNIQUE index.
 *
 * Two things from the old implementation are deliberately NOT reused:
 *
 *  - The pairing code. It has to be typed on the device being paired, which
 *    is the one thing the elderly viewer's device can never do.
 *  - Token rotation. The old authenticate() revoked the current token and
 *    minted a replacement in the same transaction, handing the new one back
 *    for the caller to Set-Cookie. If that response never reached the browser
 *    the old token was already dead and the new one had never landed --
 *    permanent loss of access. On a device nobody can physically touch, with
 *    the only person who could re-approve it in another city, that is
 *    unrecoverable. §7.3 also removed the reason rotation existed: with no
 *    automatic issuance path, every credential corresponds to a click the
 *    user made, so credentials can simply be long-lived.
 */

/**
 * Effectively permanent, which is what the user asked for ("（永久的）输入密码
 * 就可以看"). Not literally infinite because device_sessions.expires_at is NOT
 * NULL and a column that claims to hold an expiry should hold a real one; ten
 * years is past any horizon this deployment has, and revocation -- not
 * expiry -- is the intended way a credential ends.
 */
const CREDENTIAL_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;

export type AuthenticatedCredential = {
  readonly id: string;
  /** Null for a password session: the user's own device logs in, it never registers. */
  readonly deviceId: string | null;
  /**
   * 'direct' -- PLAN_CAMERA_MEDIA.md §4 S3, "直连即凭证" -- is a THIRD way a
   * credential comes to exist, alongside 'password' and 'approval'. It is
   * granted the moment a registration's egress endorsement is 'home-network',
   * with no human decision in between: grantDirectCredential below never
   * calls approveDevice, and no device_registrations row records anyone
   * having clicked anything for it. The value exists so that fact stays
   * readable back out of storage -- a row that says 'direct' is telling the
   * truth about how it was minted, the same way 'approval' does.
   */
  readonly issuedVia: "password" | "approval" | "direct";
  readonly createdAt: string;
  readonly expiresAt: string;
};

type CredentialRow = {
  id: string;
  device_id: string | null;
  issued_via: string;
  created_at: string;
  expires_at: string;
};

type RegistrationRow = {
  device_id: string;
  registered_at: string;
  user_agent_label: string;
  endorsement: string;
};

function asEndorsement(value: string): RegistrationEndorsement {
  return value === "home-network" || value === "elsewhere" ? value : "unknown";
}

type ApprovalRow = {
  device_id: string;
  approved_at: string | null;
  revoked_at: string | null;
};

export class DeviceAccessRepository {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly secret: string,
  ) {}

  /**
   * Silent self-registration. Upserts rather than inserts: a device that
   * reloads the page must refresh its row, not add another, or one reload
   * lets a single device fill the user's approval list.
   *
   * Callers must have computed evaluateRegistrationEndorsement first -- this
   * method does no filtering of its own and is not the security boundary.
   */
  register(deviceId: string, userAgentLabel: string, endorsement: RegistrationEndorsement, now: Date): void {
    this.database
      .prepare(
        `INSERT INTO device_registrations (device_id, registered_at, user_agent_label, endorsement) VALUES (?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET registered_at = excluded.registered_at,
           user_agent_label = excluded.user_agent_label, endorsement = excluded.endorsement`,
      )
      .run(deviceId, now.toISOString(), userAgentLabel, endorsement);
  }

  /**
   * Every registration, newest first. Windowing, deduplication, the flood
   * signal and the previously-revoked flag all belong to
   * evaluatePendingApprovals -- this returns raw rows so that policy stays in
   * one testable place instead of being half in SQL.
   */
  listRegistrations(): DeviceRegistration[] {
    const rows = this.database
      .prepare("SELECT device_id, registered_at, user_agent_label, endorsement FROM device_registrations ORDER BY registered_at DESC")
      .all() as RegistrationRow[];
    return rows.map((row) => ({
      deviceId: row.device_id,
      registeredAtMs: Date.parse(row.registered_at),
      userAgentLabel: row.user_agent_label,
      endorsement: asEndorsement(row.endorsement),
    }));
  }

  /**
   * Every credential ever issued against a device id, including revoked ones.
   * Revoked rows are required, not incidental: evaluatePendingApprovals uses
   * them to mark a re-registering device as previously revoked so the user
   * cannot hand access back without noticing.
   */
  listDeviceApprovals(): ApprovedDevice[] {
    const rows = this.database
      .prepare("SELECT device_id, approved_at, revoked_at FROM device_registrations WHERE approved_at IS NOT NULL ORDER BY approved_at DESC")
      .all() as ApprovalRow[];
    return rows.map((row) => ({
      deviceId: row.device_id,
      approvedAtMs: Date.parse(row.approved_at!),
      revokedAtMs: row.revoked_at === null ? null : Date.parse(row.revoked_at),
    }));
  }

  /**
   * Approve a registered device and mint its credential. The returned token
   * is the only time the caller sees it -- storage keeps a hash.
   *
   * Refuses a device with no registration row: the approval list is built
   * from registrations, so a request naming anything else did not come from
   * that list.
   */
  approveDevice(deviceId: string, now: Date): boolean {
    // Records the decision only -- no credential is minted here. The user
    // clicks this in their own browser, and no response to that click can put
    // a cookie on the elderly viewer's device; that device exchanges its own
    // id for a credential on its next request (issueCredentialForApprovedDevice).
    //
    // Clears revoked_at: re-approving a device the user revoked by mistake has
    // to actually work, and by this point they have seen it flagged as
    // previously revoked and decided anyway.
    const result = this.database
      .prepare("UPDATE device_registrations SET approved_at = ?, revoked_at = NULL WHERE device_id = ?")
      .run(now.toISOString(), deviceId);
    return result.changes === 1;
  }

  /**
   * Exchanges an approved device's own id for its credential, once.
   *
   * Returns null when the device is not approved, is revoked, or already
   * holds a live credential -- so a device that keeps polling does not
   * accumulate credentials, and an unapproved one gets nothing no matter how
   * often it asks.
   */
  issueCredentialForApprovedDevice(deviceId: string, now: Date): { id: string; token: string; expiresAt: string } | null {
    const row = this.database
      .prepare("SELECT approved_at, revoked_at FROM device_registrations WHERE device_id = ?")
      .get(deviceId) as { approved_at: string | null; revoked_at: string | null } | undefined;
    if (!row || row.approved_at === null || row.revoked_at !== null) return null;
    const live = this.database
      .prepare("SELECT 1 AS present FROM device_sessions WHERE device_id = ? AND revoked_at IS NULL AND expires_at > ?")
      .get(deviceId, now.toISOString());
    if (live !== undefined) return null;
    return this.issue(deviceId, "approval", `设备 ${deviceId.slice(0, 8)}`, now);
  }

  /**
   * PLAN_CAMERA_MEDIA.md §4 S3, "直连即凭证": grants a credential the moment
   * a registration's egress endorsement is 'home-network', with no approval
   * click in between. The user's own words were "直连和输入密码都可以获得凭
   * 证" -- only the password path existed, and a remote-approval step nobody
   * asked for sat in front of the other one.
   *
   * Reuses approved_at/revoked_at exactly the way approveDevice does, rather
   * than inventing a parallel notion of "standing": that is what keeps this
   * device listed in listApprovedDevices() and revocable through the
   * existing revokeDevice() path with no changes to either. That matters
   * because of the risk this whole path accepts knowingly -- home broadband
   * usually sits behind CGNAT, so another customer on the same carrier can
   * share the observed egress address and be endorsed 'home-network' too.
   * The user is not being asked to trust that it will never happen; they are
   * being left with the same revoke button they already have, pointed at a
   * device they can now actually see. What is skipped is only the click:
   * nobody decided anything, so issuedVia records 'direct' rather than
   * 'approval' -- see AuthenticatedCredential's doc comment.
   *
   * Refuses a previously revoked registration outright, rather than treating
   * a fresh 'home-network' endorsement as grounds to undo that. Re-approving
   * a revoked device is still possible through the ordinary approve action;
   * it must never happen silently just because the device asked again from
   * an address that currently looks like home.
   *
   * Idempotent like issueCredentialForApprovedDevice: a device polling
   * repeatedly from home must not accumulate credentials.
   */
  grantDirectCredential(deviceId: string, now: Date): { id: string; token: string; expiresAt: string } | null {
    const registration = this.database
      .prepare("SELECT approved_at, revoked_at FROM device_registrations WHERE device_id = ?")
      .get(deviceId) as { approved_at: string | null; revoked_at: string | null } | undefined;
    if (!registration || registration.revoked_at !== null) return null;
    const live = this.database
      .prepare("SELECT 1 AS present FROM device_sessions WHERE device_id = ? AND revoked_at IS NULL AND expires_at > ?")
      .get(deviceId, now.toISOString());
    if (live !== undefined) return null;
    if (registration.approved_at === null) {
      this.database.prepare("UPDATE device_registrations SET approved_at = ? WHERE device_id = ?").run(now.toISOString(), deviceId);
    }
    return this.issue(deviceId, "direct", `设备 ${deviceId.slice(0, 8)}`, now);
  }

  /** Mint the user's own credential after a successful password check. */
  createPasswordSession(deviceLabel: string, now: Date): { id: string; token: string; expiresAt: string } {
    return this.issue(null, "password", deviceLabel, now);
  }

  private issue(
    deviceId: string | null,
    issuedVia: "password" | "approval" | "direct",
    deviceLabel: string,
    now: Date,
  ): { id: string; token: string; expiresAt: string } {
    // 256 bits from the OS CSPRNG. Because lookup is by HMAC of this value
    // through a UNIQUE index, there is no low-entropy comparison anywhere in
    // the authenticate path and therefore nothing to time.
    const token = randomBytes(32).toString("base64url");
    const id = randomUUID();
    const expiresAt = new Date(now.getTime() + CREDENTIAL_TTL_MS).toISOString();
    this.database
      .prepare(
        `INSERT INTO device_sessions (id, token_hash, device_label, created_at, expires_at, last_seen_at, issued_via, device_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, this.hash(token), deviceLabel, now.toISOString(), expiresAt, now.toISOString(), issuedVia, deviceId);
    return { id, token, expiresAt };
  }

  /**
   * No rotation, by design -- see this file's header. A credential either
   * authenticates or it does not; nothing about the presented token changes
   * as a side effect of presenting it.
   */
  authenticate(token: string, now: Date): AuthenticatedCredential | null {
    const row = this.database
      .prepare(
        `SELECT id, device_id, issued_via, created_at, expires_at FROM device_sessions
         WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
      )
      .get(this.hash(token), now.toISOString()) as CredentialRow | undefined;
    if (!row) return null;
    this.database.prepare("UPDATE device_sessions SET last_seen_at = ? WHERE id = ?").run(now.toISOString(), row.id);
    return {
      id: row.id,
      deviceId: row.device_id,
      issuedVia: row.issued_via === "approval" ? "approval" : row.issued_via === "direct" ? "direct" : "password",
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  /**
   * The device's most recent credential record, revoked or not.
   *
   * For choosing a denial *reason* only. It must never be passed as
   * evaluateDeviceAccess's `approval`, which requires a record proven by a
   * presented credential -- a device id is an identifier, not a secret, and
   * admitting on one would make the credential ornamental.
   */
  findApprovalForDevice(deviceId: string): ApprovedDevice | null {
    const row = this.database
      .prepare("SELECT device_id, approved_at, revoked_at FROM device_registrations WHERE device_id = ? AND approved_at IS NOT NULL")
      .get(deviceId) as ApprovalRow | undefined;
    if (!row) return null;
    return {
      deviceId: row.device_id,
      approvedAtMs: Date.parse(row.approved_at!),
      revokedAtMs: row.revoked_at === null ? null : Date.parse(row.revoked_at),
    };
  }

  hasRegistration(deviceId: string): boolean {
    const row = this.database.prepare("SELECT 1 AS present FROM device_registrations WHERE device_id = ?").get(deviceId);
    return row !== undefined;
  }

  /** Revocation bites on presence, not on a future timestamp -- see evaluateDeviceAccess. */
  revoke(sessionId: string, now: Date): void {
    this.database
      .prepare("UPDATE device_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(now.toISOString(), sessionId);
  }

  /**
   * Revokes a device: the standing decision AND every live credential it
   * holds, in one transaction. Both are required -- clearing only the
   * decision would leave a working token behind, and clearing only the tokens
   * would let the device re-exchange its id for a fresh one immediately.
   */
  revokeDevice(deviceId: string, now: Date): boolean {
    const revoke = this.database.transaction(() => {
      const result = this.database
        .prepare("UPDATE device_registrations SET revoked_at = ? WHERE device_id = ? AND approved_at IS NOT NULL")
        .run(now.toISOString(), deviceId);
      this.database
        .prepare("UPDATE device_sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL")
        .run(now.toISOString(), deviceId);
      return result.changes === 1;
    });
    return revoke();
  }

  consumeRateLimit(scope: string, subject: string, now: Date, maximumAttempts: number, windowMs: number): boolean {
    const subjectHash = this.hash(subject);
    const consume = this.database.transaction(() => {
      const previous = this.database
        .prepare("SELECT window_started_at, attempts FROM rate_limits WHERE scope = ? AND subject_hash = ?")
        .get(scope, subjectHash) as { window_started_at: string; attempts: number } | undefined;
      const outsideWindow = !previous || now.getTime() - Date.parse(previous.window_started_at) >= windowMs;
      const attempts = outsideWindow ? 0 : previous.attempts;
      if (attempts >= maximumAttempts) return false;
      this.database
        .prepare(
          `INSERT INTO rate_limits (scope, subject_hash, window_started_at, attempts) VALUES (?, ?, ?, ?)
           ON CONFLICT(scope, subject_hash) DO UPDATE SET window_started_at = excluded.window_started_at, attempts = excluded.attempts`,
        )
        .run(scope, subjectHash, outsideWindow ? now.toISOString() : previous!.window_started_at, attempts + 1);
      return true;
    });
    return consume();
  }

  /**
   * Records where home currently appears to be, from a request that is already
   * authenticated as coming from home (the narrative ingest job on `.11`).
   *
   * Callers must have passed isObservableHomeEgress first: recording an
   * overlay or private address here would make every real browser mismatch,
   * and the endorsement would confidently mislabel the elderly viewer's device
   * as being somewhere else.
   */
  recordHomeEgressObservation(address: string, now: Date): void {
    this.database
      .prepare(
        `INSERT INTO home_egress_observations (id, egress_fingerprint, observed_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET egress_fingerprint = excluded.egress_fingerprint, observed_at = excluded.observed_at`,
      )
      .run(this.hash(address), now.toISOString());
  }

  readHomeEgressObservation(): HomeEgressObservation | null {
    const row = this.database
      .prepare("SELECT egress_fingerprint, observed_at FROM home_egress_observations WHERE id = 1")
      .get() as { egress_fingerprint: string; observed_at: string } | undefined;
    if (!row) return null;
    const observedAtMs = Date.parse(row.observed_at);
    if (!Number.isFinite(observedAtMs)) return null;
    return { fingerprint: row.egress_fingerprint, observedAtMs };
  }

  /** Same keyed hash the stored observation uses, so the two are comparable. */
  fingerprintEgress(address: string): string {
    return this.hash(address);
  }

  private hash(value: string): string {
    return createHmac("sha256", this.secret).update(value).digest("hex");
  }
}
