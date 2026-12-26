// PLAN_CAMERA.md §7.3: one credential, one check point, and exactly one root
// of trust -- the password. The elderly viewer's device never authenticates at
// all; the user approves it remotely from a session that did type the password.
//
// The constraint that shapes everything here is stronger than it first looks,
// and was missed once already: the user is away from home, so that device is
// untouchable by *anyone*. Every design of the form "seed a cookie on it once"
// is dead regardless of who would do the seeding.
//
// This module is the pure decision half of that scheme -- three questions:
//
//   1. evaluateRegistrationEndorsement -- how far did this device get on its
//                                         own, before anyone clicked anything
//   2. evaluatePendingApprovals        -- which registrations does the user see
//   3. evaluateDeviceAccess            -- may this request touch the endpoints
//
// It sits at domain/ top level rather than under domain/camera/ because the
// user has put opera behind the same door ("谁能看？走设备批准，因为这属于
// 大流量了"). Camera is a privacy concern and opera a bandwidth one, but §7.3
// wants a single check point covering both, precisely so no endpoint can be
// left uncovered the way §7.1's two parallel mechanisms allowed.
//
// The password itself is not here. Secret comparison must happen in the I/O
// layer using crypto.timingSafeEqual -- a hand-rolled JS loop is not reliably
// constant-time under JIT and string interning, and this module does not
// pretend to offer one. What lives here is policy: given a record already
// looked up by device id, does it count.

/**
 * One device registration, created silently when the viewer opens the
 * dashboard. Nothing is ever prompted.
 *
 * `userAgentLabel` holds only a coarse device/browser label ("平板 · Safari")
 * for the user to recognise. The raw UA deliberately does not come through:
 * this list is attacker-writable and is rendered to the user, so the
 * registering party must not get to choose what appears on that screen.
 */
export type DeviceRegistration = {
  readonly deviceId: string;
  readonly registeredAtMs: number;
  readonly userAgentLabel: string;
  /** What the egress comparison said when this registration was recorded. */
  readonly endorsement: RegistrationEndorsement;
};

/** An approved device. A non-null `revokedAtMs` means revoked, full stop. */
export type ApprovedDevice = {
  readonly deviceId: string;
  readonly approvedAtMs: number;
  readonly revokedAtMs: number | null;
};

export type DeviceAuthorizationConfig = {
  /**
   * How long a registration stays visible. §7.3: "列表只显示最近几分钟内的
   * 登记".
   *
   * 5 minutes matches the pace of the real flow -- the user asks someone to
   * open the page, then goes and clicks approve. Shorter expires on a
   * sentence that took a moment to explain; longer leaves unfamiliar entries
   * sitting on screen waiting to be clicked by mistake. Expiry only hides the
   * entry, it does not delete the registration: reopening the page refreshes
   * the timestamp and it returns.
   */
  readonly pendingWindowMs: number;
  /**
   * Hard ceiling on listed entries. This is flood protection, not pagination:
   * anything beyond it must be reported through `hiddenByCap`, never dropped
   * silently.
   */
  readonly maxListedPending: number;
  /**
   * Above this count the list is treated as suspicious. The normal flow
   * produces exactly one entry -- the user just asked one person to open one
   * page. Five or more means either other household devices are opening the
   * dashboard at the same time or someone is stuffing the list, and both
   * deserve a look before the user clicks anything.
   */
  readonly floodSuspicionThreshold: number;
};

export const DEFAULT_DEVICE_AUTHORIZATION_CONFIG: DeviceAuthorizationConfig = {
  pendingWindowMs: 5 * 60_000,
  maxListedPending: 20,
  floodSuspicionThreshold: 5,
};

// ---------------------------------------------------------------------------
// 1. Registration admission
// ---------------------------------------------------------------------------

/**
 * §7.3's egress comparison. This doc comment used to say the result "is an
 * **endorsement shown to the user**, not a gate" and that "the grant is the
 * click the user makes, and its force comes from the password" -- true when
 * written, false since PLAN_CAMERA_MEDIA.md §4 S3 ("直连即凭证") shipped.
 *
 * As of that change, a 'home-network' verdict from THIS function IS a grant,
 * for that one case: app/api/v1/camera/access/route.ts:118-123 calls
 * grantDirectCredential(deviceId) the moment registration sees 'home-network'
 * for the current request, with no click from the user at all --
 * server/services/device-access.ts:240-244 and server/db/repositories/
 * device-access-repository.ts:215-228 for how that credential is issued and
 * why it stays exactly as revocable as an approved one. 'elsewhere' and
 * 'unknown' are unchanged: still hints only, resolved by the user's own click
 * on the approval list -- there is no equivalent excuse for skipping the
 * click on those two, only 'home-network' accepts the CGNAT-sharing risk that
 * grantDirectCredential's own doc comment names.
 *
 * 2026-09-08 correction, and the reasoning matters more than the change. This
 * started out as a hard gate against a configured home IP. That is wrong twice
 * over:
 *
 *  - **Home broadband addresses are not static.** PPPoE redials, lease
 *    renewals and carrier changes all move them. A pinned value silently stops
 *    matching, at which point the elderly viewer's device is refused
 *    registration, sits on 等待授权 forever, and **never appears in the user's
 *    list at all** -- so the one person who could fix it cannot even see that
 *    anything is wrong, from another city. Every failure this design exists to
 *    prevent, caused by the defence.
 *  - Requiring configuration made the whole feature dead without it: no IP
 *    set meant no device could ever register.
 *
 * So an unknown endorsement is now just unknown. Flooding is contained by the
 * things that do not depend on a moving value: the few-minute window, the
 * deduplication, the cap that reports what it hid, the flood signal, and a
 * human looking at the list right after asking one person to open one page.
 */
export type RegistrationEndorsement =
  /** Egress matched the home address we currently believe in. */
  | "home-network"
  /** Egress definitely did not match it. */
  | "elsewhere"
  /**
   * No current home address to compare against, or no client address to
   * compare. Deliberately not a refusal -- see the type's own doc comment.
   */
  | "unknown";

/**
 * What home's egress address looked like the last time anything at home was
 * seen coming in over the public internet.
 *
 * A **fingerprint**, not an address: equality is the only question ever asked
 * of it, so the plaintext is never needed and is never stored. Both sides are
 * fingerprinted with the same keyed hash by the I/O layer.
 */
export type HomeEgressObservation = {
  readonly fingerprint: string;
  readonly observedAtMs: number;
};

/**
 * How long an observation may be used to endorse a registration.
 *
 * The window exists because of one specific way this can mislead: the carrier
 * moves home to a new address, hands the old one to a different customer, and
 * that customer opens the dashboard -- at which point the screen would tell
 * the user "这台设备来自家里的网络" about a stranger. Vouching for the wrong
 * device is worse than saying nothing, so the observation has to expire.
 *
 * Twelve hours, and the reasoning is a trade rather than a derivation. The
 * observer is the narrative ingest job at home, which runs nightly plus
 * whenever there is activity, so a tight window (an hour, say) would leave the
 * endorsement permanently "unknown" and the feature dead. Twelve hours keeps
 * it alive across a normal day while requiring an address change *and* a
 * reassignment *and* a registration from the new holder, all inside the same
 * window, before it can mislead. And even then it misleads only a hint: the
 * grant is the user's click, and this never becomes one.
 */
export const HOME_EGRESS_OBSERVATION_MAX_AGE_MS = 12 * 60 * 60_000;

/**
 * Whether an address is worth recording as home's public egress.
 *
 * This guards a failure mode worse than having no observation at all. The
 * observer is whatever at home talks to this server, and in production that
 * traffic goes out to the public origin -- but the same job pointed at the
 * overlay (a local test, a reconfiguration) would arrive from `10.10.10.11` or
 * a Tailscale `100.x` address. Recording that would make *every* browser
 * mismatch, so the elderly viewer's device -- sitting in the living room --
 * would be labelled 「这台设备不在家里的网络」 while the user, in another
 * city, decides whether to trust it. Silence is fine; a confident wrong answer
 * is not.
 *
 * So: only addresses that could actually be a public egress are recorded.
 * Anything private, loopback, link-local, carrier-grade-NAT (which covers
 * Tailscale's 100.64/10) or otherwise not globally routable is ignored.
 *
 * Documentation ranges (192.0.2/24, 198.51.100/24, 203.0.113/24) are
 * deliberately *accepted*: they are syntactically public, they never occur in
 * reality, and rejecting them would leave no way to write a realistic positive
 * test without hard-coding somebody's real address.
 */
export function isObservableHomeEgress(address: string | null): boolean {
  if (address === null || address === "") return false;

  const mappedIpv4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mappedIpv4) return isObservableHomeEgress(mappedIpv4[1]!);

  if (address.includes(":")) {
    const lowered = address.toLowerCase();
    if (lowered === "::" || lowered === "::1") return false;
    // fc00::/7 unique-local, fe80::/10 link-local, ff00::/8 multicast.
    if (/^f[cd]/.test(lowered)) return false;
    if (/^fe[89ab]/.test(lowered)) return false;
    if (/^ff/.test(lowered)) return false;
    return true;
  }

  const octets = address.split(".");
  if (octets.length !== 4) return false;
  const parsed = octets.map((octet) => (/^\d{1,3}$/.test(octet) ? Number(octet) : Number.NaN));
  if (parsed.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
  const [first, second] = parsed as [number, number, number, number];

  if (first === 0 || first === 127) return false; // this-network, loopback
  if (first === 10) return false; // private
  if (first === 172 && second >= 16 && second <= 31) return false; // private
  if (first === 192 && second === 168) return false; // private
  if (first === 100 && second >= 64 && second <= 127) return false; // CGNAT, and Tailscale
  if (first === 169 && second === 254) return false; // link-local
  if (first === 198 && (second === 18 || second === 19)) return false; // benchmarking
  if (first >= 224) return false; // multicast, reserved, broadcast
  return true;
}

export function evaluateRegistrationEndorsement(input: {
  /**
   * Fingerprint of the client's egress address, or null when the I/O layer
   * could not resolve one.
   */
  readonly clientEgressFingerprint: string | null;
  /**
   * Home's egress **as observed**, never a value pinned in configuration. Null
   * whenever nothing has been observed yet, which is a normal state and not an
   * error -- see this module's note on why a configured address was wrong.
   */
  readonly homeEgress: HomeEgressObservation | null;
  readonly nowMs: number;
  readonly maxObservationAgeMs?: number;
}): RegistrationEndorsement {
  const { clientEgressFingerprint, homeEgress, nowMs } = input;
  const maxAge = input.maxObservationAgeMs ?? HOME_EGRESS_OBSERVATION_MAX_AGE_MS;
  if (homeEgress === null || homeEgress.fingerprint === "") return "unknown";
  if (clientEgressFingerprint === null || clientEgressFingerprint === "") return "unknown";
  // An observation timestamped in the future is treated as unusable rather
  // than as infinitely fresh: it means a clock disagreement somewhere, and the
  // safe reading of a value we cannot place in time is that we do not know.
  if (homeEgress.observedAtMs > nowMs) return "unknown";
  if (nowMs - homeEgress.observedAtMs > maxAge) return "unknown";
  return clientEgressFingerprint === homeEgress.fingerprint ? "home-network" : "elsewhere";
}

// ---------------------------------------------------------------------------
// 2. The pending list
// ---------------------------------------------------------------------------

export type PendingApprovalEntry = {
  readonly deviceId: string;
  readonly registeredAtMs: number;
  readonly userAgentLabel: string;
  /**
   * This device was approved before, the user revoked it, and it has now
   * registered again.
   *
   * Revocation is not a permanent ban -- an accidental revoke has to be
   * undoable -- but a revoked device reappearing as a pristine new entry lets
   * the user hand back access they just took away without ever noticing. It
   * still appears; it must appear carrying this flag.
   */
  readonly previouslyRevoked: boolean;
  /**
   * Shown next to the entry so the user can weigh it. "unknown" is displayed
   * as unknown, never quietly rendered as either of the other two -- a device
   * we cannot place must not look like one we vouched for.
   */
  readonly endorsement: RegistrationEndorsement;
};

export type PendingApprovalsView = {
  /** Newest first. */
  readonly entries: readonly PendingApprovalEntry[];
  /** Entries suppressed by `maxListedPending`. Never a silent truncation. */
  readonly hiddenByCap: number;
  /** Over `floodSuspicionThreshold`: the UI should tell the user to look twice. */
  readonly floodSuspected: boolean;
};

/**
 * An unauthenticated visitor never reaches this data -- callers invoke it only
 * inside an authenticated session (§7.3: "批准入口只对已认证会话可见"). This
 * function does not re-check that; it assumes the caller has. Folding the two
 * together would scatter "who may see the list" into list-ordering code, which
 * is exactly the shape §7.1's two-mechanism design failed at.
 */
export function evaluatePendingApprovals(
  registrations: readonly DeviceRegistration[],
  approved: readonly ApprovedDevice[],
  nowMs: number,
  config: DeviceAuthorizationConfig = DEFAULT_DEVICE_AUTHORIZATION_CONFIG,
): PendingApprovalsView {
  const activeDevices = new Set<string>();
  const revokedDevices = new Set<string>();
  for (const device of approved) {
    if (device.revokedAtMs === null) activeDevices.add(device.deviceId);
    else revokedDevices.add(device.deviceId);
  }

  // A device that reloads the page registers again. Keep only its newest
  // record: otherwise one reload lets a single device fill several rows and
  // push the entry that actually needs approving off the screen.
  const newestByDevice = new Map<string, DeviceRegistration>();
  for (const registration of registrations) {
    if (nowMs - registration.registeredAtMs > config.pendingWindowMs) continue;
    if (registration.registeredAtMs > nowMs) continue;
    if (activeDevices.has(registration.deviceId)) continue;
    const existing = newestByDevice.get(registration.deviceId);
    if (existing === undefined || registration.registeredAtMs > existing.registeredAtMs) {
      newestByDevice.set(registration.deviceId, registration);
    }
  }

  const ordered = [...newestByDevice.values()].sort((left, right) => right.registeredAtMs - left.registeredAtMs);
  const entries = ordered.slice(0, config.maxListedPending).map((registration) => ({
    deviceId: registration.deviceId,
    registeredAtMs: registration.registeredAtMs,
    userAgentLabel: registration.userAgentLabel,
    previouslyRevoked: revokedDevices.has(registration.deviceId),
    endorsement: registration.endorsement,
  }));

  return {
    entries,
    hiddenByCap: Math.max(0, ordered.length - entries.length),
    // Judged on the real deduplicated total, not on the truncated entries:
    // otherwise a list long enough to hit the cap would stop reporting itself
    // as suspicious exactly when it is most suspicious.
    floodSuspected: ordered.length > config.floodSuspicionThreshold,
  };
}

// ---------------------------------------------------------------------------
// 3. The check point
// ---------------------------------------------------------------------------

/**
 * §7.2's three-case table gives 401 its own row because the message it maps to
 * is "等待授权" -- *not* an instruction to go check the Wi-Fi. Every reason
 * here has to resolve to one definite sentence; collapsing them into a boolean
 * is how camera-live-preview.tsx:303 ended up guessing.
 *
 * No deny branch means "prompt for a password". The elderly device is never
 * asked to type anything under any of them; the password appears only when the
 * user deliberately opens the login route on their own device.
 *
 * Every one of them is a 401, never a 403: 403 means "authenticated but not
 * permitted", while each denial here turns into an allow the moment the user
 * clicks approve -- an authentication state, not an authorization one. The
 * 502/503 row of §7.2's table is decided by upstream reachability and never
 * reaches this module.
 */
export type DeviceAccessDecision =
  | { readonly allow: true; readonly via: "password-session" | "approved-device" }
  /** Registered, not yet approved. UI: "等待授权". */
  | { readonly allow: false; readonly reason: "awaiting-approval" }
  /** The user revoked this device. UI: "这台设备的授权已被撤销". */
  | { readonly allow: false; readonly reason: "revoked" }
  /** Carries a device id the server does not know. Re-registering fixes it. */
  | { readonly allow: false; readonly reason: "unknown-device" }
  /** No device id at all. The client should register first. */
  | { readonly allow: false; readonly reason: "no-device-identity" };

export function evaluateDeviceAccess(input: {
  /** Whether this request carries a valid password session. */
  readonly hasPasswordSession: boolean;
  /** Device id from the cookie, or null. */
  readonly deviceId: string | null;
  /**
   * The device's approval record, subject to one invariant the caller must
   * uphold: **an unrevoked record here must have been proven by a credential
   * presented with this request**, never merely looked up by device id.
   *
   * That distinction is the difference between working and wide open. A
   * device id is an identifier, not a secret: it is handed to anyone who
   * loads the page and it is shown in the user's approval list. If an
   * unrevoked record could be produced by looking the id up, knowing an id
   * would be enough to get in and the credential would be ornamental.
   *
   * A *revoked* record may be supplied from a plain lookup, because it can
   * only ever produce a denial -- it exists here so the viewer can be told
   * "已被撤销" instead of the misleading "等待授权".
   */
  readonly approval: ApprovedDevice | null;
  /** Whether a pending (unapproved) registration exists for that device id. */
  readonly hasPendingRegistration: boolean;
}): DeviceAccessDecision {
  // The password is the only root. The user's own device comes through here
  // and never has to approve itself first.
  if (input.hasPasswordSession) return { allow: true, via: "password-session" };

  if (input.deviceId === null || input.deviceId === "") {
    return { allow: false, reason: "no-device-identity" };
  }
  if (input.approval === null) {
    // Distinguishing these two is the whole point of the split: a device that
    // is sitting in the user's approval list is told "等待授权" and waits,
    // while one the server has no record of at all needs to register again
    // before waiting would mean anything.
    return input.hasPendingRegistration
      ? { allow: false, reason: "awaiting-approval" }
      : { allow: false, reason: "unknown-device" };
  }
  if (input.approval.deviceId !== input.deviceId) {
    // The caller looked up the wrong record. Refuse rather than admit on the
    // strength of a record belonging to some other device id.
    return { allow: false, reason: "unknown-device" };
  }

  // Revocation and approval are deliberately asymmetric in time.
  //
  // Revocation takes effect on presence alone, never compared against now: it
  // has to bite immediately, and a revocation record that is "not yet in
  // effect" because of clock skew is a trap.
  //
  // Approval does not check whether approvedAtMs is in the future. Ruling a
  // freshly issued approval "not yet valid" over skew would lock the elderly
  // device out while the user is away from home -- the exact situation this
  // whole design exists to prevent. Both sides lean toward the outcome the
  // user would want, which is why they lean opposite ways.
  if (input.approval.revokedAtMs !== null) {
    return { allow: false, reason: "revoked" };
  }
  return { allow: true, via: "approved-device" };
}
