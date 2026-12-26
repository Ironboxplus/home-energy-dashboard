import { describe, expect, it } from "vitest";
import {
  DEFAULT_DEVICE_AUTHORIZATION_CONFIG,
  evaluateDeviceAccess,
  evaluatePendingApprovals,
  evaluateRegistrationEndorsement,
  HOME_EGRESS_OBSERVATION_MAX_AGE_MS,
  isObservableHomeEgress,
  type ApprovedDevice,
  type DeviceRegistration,
} from "@/domain/device-authorization";

// PLAN_CAMERA.md §7.3. The pending list is the one surface in this design that
// an outsider can write to, so most of what follows is about what happens when
// it is fed hostile or malformed input -- and about the two clock-skew cases,
// where getting the direction wrong locks an elderly viewer out of their own
// screen while the only person who could fix it is in another city.

const NOW = 1_760_000_000_000;
const WINDOW = DEFAULT_DEVICE_AUTHORIZATION_CONFIG.pendingWindowMs;

function registration(deviceId: string, registeredAtMs: number, userAgentLabel = "平板 · Safari"): DeviceRegistration {
  return { deviceId, registeredAtMs, userAgentLabel, endorsement: "unknown" };
}

function approved(deviceId: string, revokedAtMs: number | null = null): ApprovedDevice {
  return { deviceId, approvedAtMs: NOW - 86_400_000, revokedAtMs };
}

const HOME_FINGERPRINT = "a".repeat(64);
const OTHER_FINGERPRINT = "b".repeat(64);

function observedAt(observedAtMs: number) {
  return { fingerprint: HOME_FINGERPRINT, observedAtMs };
}

describe("evaluateRegistrationEndorsement", () => {
  it("endorses a registration whose egress matches the address home is currently observed at", () => {
    const endorsement = evaluateRegistrationEndorsement({
      clientEgressFingerprint: HOME_FINGERPRINT,
      homeEgress: observedAt(NOW - 60_000),
      nowMs: NOW,
    });
    expect(endorsement).toBe("home-network");
  });

  it("marks a registration from a different egress as coming from elsewhere", () => {
    const endorsement = evaluateRegistrationEndorsement({
      clientEgressFingerprint: OTHER_FINGERPRINT,
      homeEgress: observedAt(NOW - 60_000),
      nowMs: NOW,
    });
    expect(endorsement).toBe("elsewhere");
  });

  it("says unknown -- not elsewhere -- when home's current address is not known", () => {
    // This is the ordinary case, not an error. Home broadband addresses move,
    // and the previous design pinned one in configuration: when it drifted,
    // the elderly viewer's device was refused registration, sat on 等待授权
    // forever, and never appeared in the list the one person who could fix it
    // was looking at, from another city. Reporting "elsewhere" here would
    // recreate that by sending the user hunting for an intruder who is
    // actually the family member they just phoned.
    expect(evaluateRegistrationEndorsement({ clientEgressFingerprint: HOME_FINGERPRINT, homeEgress: null, nowMs: NOW })).toBe("unknown");
    expect(
      evaluateRegistrationEndorsement({
        clientEgressFingerprint: HOME_FINGERPRINT,
        homeEgress: { fingerprint: "", observedAtMs: NOW },
        nowMs: NOW,
      }),
    ).toBe("unknown");
  });

  it("says unknown when the client's own address could not be resolved", () => {
    for (const clientEgressFingerprint of [null, ""]) {
      expect(evaluateRegistrationEndorsement({ clientEgressFingerprint, homeEgress: observedAt(NOW), nowMs: NOW })).toBe("unknown");
    }
  });

  it("never turns two unknowns into a verdict", () => {
    expect(evaluateRegistrationEndorsement({ clientEgressFingerprint: null, homeEgress: null, nowMs: NOW })).toBe("unknown");
  });

  it("stops endorsing once the observation is older than the window, rather than vouching forever", () => {
    // The failure this prevents: the carrier moves home to a new address and
    // gives the old one to a different customer, who opens the dashboard. A
    // never-expiring observation would put 「这台设备来自家里的网络」 next to a
    // stranger on the screen where the user decides whether to grant access.
    const stale = NOW - HOME_EGRESS_OBSERVATION_MAX_AGE_MS - 1;
    expect(evaluateRegistrationEndorsement({ clientEgressFingerprint: HOME_FINGERPRINT, homeEgress: observedAt(stale), nowMs: NOW })).toBe(
      "unknown",
    );
    // A match right at the edge is still good: expiry should not be jittery.
    const edge = NOW - HOME_EGRESS_OBSERVATION_MAX_AGE_MS;
    expect(evaluateRegistrationEndorsement({ clientEgressFingerprint: HOME_FINGERPRINT, homeEgress: observedAt(edge), nowMs: NOW })).toBe(
      "home-network",
    );
  });

  it("also stops endorsing a mismatch once the observation is stale, instead of reporting elsewhere", () => {
    // "elsewhere" would be an accusation drawn from an address we no longer
    // believe in -- and the device it would accuse is most likely the one in
    // the living room.
    const stale = NOW - HOME_EGRESS_OBSERVATION_MAX_AGE_MS - 1;
    expect(evaluateRegistrationEndorsement({ clientEgressFingerprint: OTHER_FINGERPRINT, homeEgress: observedAt(stale), nowMs: NOW })).toBe(
      "unknown",
    );
  });

  it("treats an observation timestamped in the future as unusable, not as infinitely fresh", () => {
    expect(
      evaluateRegistrationEndorsement({ clientEgressFingerprint: HOME_FINGERPRINT, homeEgress: observedAt(NOW + 60_000), nowMs: NOW }),
    ).toBe("unknown");
  });
});

describe("isObservableHomeEgress", () => {
  it("accepts an ordinary public address", () => {
    expect(isObservableHomeEgress("203.0.113.7")).toBe(true);
    expect(isObservableHomeEgress("2408:8000:1234::1")).toBe(true);
    expect(isObservableHomeEgress("::ffff:203.0.113.7")).toBe(true);
  });

  it("rejects the overlay and LAN addresses this deployment actually uses", () => {
    // The reason this predicate exists. The narrative ingest job posts to the
    // public origin in production, but the same job pointed at the overlay
    // arrives as one of these. Recording it would make every real browser
    // mismatch, so the approval screen would tell the user that the device in
    // their parent's living room is not on the home network -- confidently,
    // and wrongly.
    expect(isObservableHomeEgress("10.10.10.11")).toBe(false); // EasyTier
    expect(isObservableHomeEgress("100.82.4.56")).toBe(false); // Tailscale, and CGNAT generally
    expect(isObservableHomeEgress("192.168.4.100")).toBe(false); // the LAN
    expect(isObservableHomeEgress("172.20.0.3")).toBe(false); // docker
  });

  it("rejects loopback, link-local, multicast and malformed input", () => {
    for (const address of ["127.0.0.1", "::1", "0.0.0.0", "::", "169.254.1.1", "fe80::1", "fd00::1", "224.0.0.1", "255.255.255.255"]) {
      expect(isObservableHomeEgress(address), address).toBe(false);
    }
    for (const address of [null, "", "not-an-address", "1.2.3", "1.2.3.4.5", "999.1.1.1", "1.2.3.-1"]) {
      expect(isObservableHomeEgress(address), String(address)).toBe(false);
    }
  });

  it("accepts 172.x outside the private block, which is a real public range", () => {
    expect(isObservableHomeEgress("172.15.0.1")).toBe(true);
    expect(isObservableHomeEgress("172.32.0.1")).toBe(true);
    expect(isObservableHomeEgress("172.16.0.1")).toBe(false);
    expect(isObservableHomeEgress("172.31.255.255")).toBe(false);
  });

  it("accepts 100.x outside the CGNAT block", () => {
    expect(isObservableHomeEgress("100.63.255.255")).toBe(true);
    expect(isObservableHomeEgress("100.128.0.1")).toBe(true);
    expect(isObservableHomeEgress("100.64.0.1")).toBe(false);
    expect(isObservableHomeEgress("100.127.255.255")).toBe(false);
  });
});

describe("evaluatePendingApprovals", () => {
  it("lists a single fresh registration, which is what the normal flow produces", () => {
    const view = evaluatePendingApprovals([registration("d1", NOW - 30_000)], [], NOW);
    expect(view.entries).toEqual([
      { deviceId: "d1", registeredAtMs: NOW - 30_000, userAgentLabel: "平板 · Safari", previouslyRevoked: false, endorsement: "unknown" },
    ]);
    expect(view.hiddenByCap).toBe(0);
    expect(view.floodSuspected).toBe(false);
  });

  it("collapses page reloads to one row per device, keeping the newest timestamp", () => {
    // Three reloads by one device must not occupy three rows and push the
    // entry that actually needs approving off the screen.
    const view = evaluatePendingApprovals(
      [registration("d1", NOW - 90_000), registration("d1", NOW - 10_000), registration("d1", NOW - 50_000)],
      [],
      NOW,
    );
    expect(view.entries).toHaveLength(1);
    expect(view.entries[0]!.registeredAtMs).toBe(NOW - 10_000);
  });

  it("hides registrations older than the window without deleting the concept of them", () => {
    const view = evaluatePendingApprovals(
      [registration("stale", NOW - WINDOW - 1), registration("fresh", NOW - 1_000)],
      [],
      NOW,
    );
    expect(view.entries.map((entry) => entry.deviceId)).toEqual(["fresh"]);
  });

  it("keeps a registration sitting exactly on the window boundary", () => {
    const view = evaluatePendingApprovals([registration("edge", NOW - WINDOW)], [], NOW);
    expect(view.entries.map((entry) => entry.deviceId)).toEqual(["edge"]);
  });

  it("drops future-dated registrations, which cannot be honest", () => {
    // The registering party controls when it calls, not what the clock says.
    // A future timestamp would otherwise sort itself permanently to the top.
    const view = evaluatePendingApprovals([registration("liar", NOW + 60_000), registration("real", NOW - 1_000)], [], NOW);
    expect(view.entries.map((entry) => entry.deviceId)).toEqual(["real"]);
  });

  it("omits devices that are already approved", () => {
    const view = evaluatePendingApprovals(
      [registration("granny-tablet", NOW - 5_000), registration("newcomer", NOW - 4_000)],
      [approved("granny-tablet")],
      NOW,
    );
    expect(view.entries.map((entry) => entry.deviceId)).toEqual(["newcomer"]);
  });

  it("shows a revoked device that registers again, but marks it as previously revoked", () => {
    // It has to be re-approvable -- an accidental revoke must be undoable --
    // but it must not come back looking like a device the user has never seen.
    const view = evaluatePendingApprovals([registration("kicked", NOW - 5_000)], [approved("kicked", NOW - 60_000)], NOW);
    expect(view.entries).toEqual([
      { deviceId: "kicked", registeredAtMs: NOW - 5_000, userAgentLabel: "平板 · Safari", previouslyRevoked: true, endorsement: "unknown" },
    ]);
  });

  it("orders newest first", () => {
    const view = evaluatePendingApprovals(
      [registration("old", NOW - 100_000), registration("new", NOW - 1_000), registration("mid", NOW - 50_000)],
      [],
      NOW,
    );
    expect(view.entries.map((entry) => entry.deviceId)).toEqual(["new", "mid", "old"]);
  });

  it("reports what the cap suppressed instead of truncating silently", () => {
    const flood = Array.from({ length: 30 }, (_, index) => registration(`d${index}`, NOW - index * 1_000));
    const view = evaluatePendingApprovals(flood, [], NOW);
    expect(view.entries).toHaveLength(DEFAULT_DEVICE_AUTHORIZATION_CONFIG.maxListedPending);
    expect(view.hiddenByCap).toBe(30 - DEFAULT_DEVICE_AUTHORIZATION_CONFIG.maxListedPending);
  });

  it("still calls a capped list suspicious, judging on the real total and not the truncated one", () => {
    // The regression this guards: computing floodSuspected from entries.length
    // makes any list long enough to hit the cap report itself as calm, exactly
    // when it is least calm.
    const flood = Array.from({ length: 30 }, (_, index) => registration(`d${index}`, NOW - index * 1_000));
    expect(evaluatePendingApprovals(flood, [], NOW).floodSuspected).toBe(true);
  });

  it("does not cry flood over reloads by one device", () => {
    // Deduplication happens before the count, so one restless tablet is one
    // entry, not a suspected attack.
    const reloads = Array.from({ length: 12 }, (_, index) => registration("d1", NOW - index * 1_000));
    const view = evaluatePendingApprovals(reloads, [], NOW);
    expect(view.entries).toHaveLength(1);
    expect(view.floodSuspected).toBe(false);
  });

  it("returns an empty calm view for no registrations", () => {
    expect(evaluatePendingApprovals([], [], NOW)).toEqual({ entries: [], hiddenByCap: 0, floodSuspected: false });
  });
});

describe("evaluateDeviceAccess", () => {
  it("admits a password session without requiring it to approve itself first", () => {
    expect(
      evaluateDeviceAccess({ hasPasswordSession: true, deviceId: null, approval: null, hasPendingRegistration: false }),
    ).toEqual({ allow: true, via: "password-session" });
  });

  it("admits an approved device", () => {
    expect(
      evaluateDeviceAccess({
        hasPasswordSession: false,
        deviceId: "granny-tablet",
        approval: approved("granny-tablet"),
        hasPendingRegistration: false,
      }),
    ).toEqual({ allow: true, via: "approved-device" });
  });

  it("tells a registered-but-unapproved device to wait, never to check the Wi-Fi", () => {
    expect(
      evaluateDeviceAccess({
        hasPasswordSession: false,
        deviceId: "granny-tablet",
        approval: null,
        hasPendingRegistration: true,
      }),
    ).toEqual({ allow: false, reason: "awaiting-approval" });
  });

  it("separates a device the server has never heard of from one that is merely waiting", () => {
    // Same 401, different remedy: this one has to register before waiting
    // would mean anything, and saying "等待授权" to it would be a lie that
    // waits forever.
    expect(
      evaluateDeviceAccess({
        hasPasswordSession: false,
        deviceId: "ghost",
        approval: null,
        hasPendingRegistration: false,
      }),
    ).toEqual({ allow: false, reason: "unknown-device" });
  });

  it("refuses a request carrying no device identity at all", () => {
    for (const deviceId of [null, ""]) {
      expect(
        evaluateDeviceAccess({ hasPasswordSession: false, deviceId, approval: null, hasPendingRegistration: true }),
      ).toEqual({ allow: false, reason: "no-device-identity" });
    }
  });

  it("refuses on a revocation immediately, even one timestamped in the future", () => {
    // Revocation is checked on presence, never against the clock. A revocation
    // that is "not yet in effect" because of skew is a trap.
    expect(
      evaluateDeviceAccess({
        hasPasswordSession: false,
        deviceId: "kicked",
        approval: approved("kicked", NOW + 3_600_000),
        hasPendingRegistration: false,
      }),
    ).toEqual({ allow: false, reason: "revoked" });
  });

  it("still admits an approval timestamped in the future, because skew must not lock the viewer out", () => {
    // The deliberate asymmetry with the test above. Ruling a fresh approval
    // "not yet valid" would black out the elderly device while the only person
    // who could re-approve it is away from home.
    expect(
      evaluateDeviceAccess({
        hasPasswordSession: false,
        deviceId: "granny-tablet",
        approval: { deviceId: "granny-tablet", approvedAtMs: NOW + 3_600_000, revokedAtMs: null },
        hasPendingRegistration: false,
      }),
    ).toEqual({ allow: true, via: "approved-device" });
  });

  it("refuses when the supplied approval belongs to a different device id", () => {
    // Guards a caller that looked the record up wrong. Admitting on a record
    // that is not this device's would make the device id decorative.
    expect(
      evaluateDeviceAccess({
        hasPasswordSession: false,
        deviceId: "granny-tablet",
        approval: approved("someone-else"),
        hasPendingRegistration: false,
      }),
    ).toEqual({ allow: false, reason: "unknown-device" });
  });

  it("lets a password session through even when its own device record is revoked", () => {
    // The password is the root of trust; device approval is derived from it.
    // A user who revoked their own device and then typed the password must not
    // be locked out by the thing they are the authority over.
    expect(
      evaluateDeviceAccess({
        hasPasswordSession: true,
        deviceId: "kicked",
        approval: approved("kicked", NOW - 1_000),
        hasPendingRegistration: false,
      }),
    ).toEqual({ allow: true, via: "password-session" });
  });
});
