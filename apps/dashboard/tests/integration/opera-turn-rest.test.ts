import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTurnRestCredential, issueTurnIceServer } from "@/server/opera/turn-rest";

const sessionId = "11111111-2222-4333-8444-555555555555";
const now = new Date("2023-11-14T22:13:20.000Z");
const secret = "turn-shared-secret-for-known-vector";

describe("Opera Coturn TURN REST credentials", () => {
  it("matches the fixed Coturn use-auth-secret HMAC-SHA1 vector and carries no user identity", () => {
    const credential = createTurnRestCredential(secret, now, 600, sessionId);
    expect(credential.expiresAt.toISOString()).toBe("2023-11-14T22:23:20.000Z");
    expect(credential.username).toBe("1700000600:opera:11111111-2222-4333-8444-555555555555");
    expect(credential.credential).toBe("aQ6gaLJbEI3OM0j3tvjEG0w2jug=");
    expect(credential.username).not.toContain("device");
  });

  it("reads only a supplied local secret file and issues explicit UDP/TCP turn: URLs", () => {
    const root = mkdtempSync(join(tmpdir(), "opera-turn-test-"));
    const secretFile = join(root, "coturn.secret");
    try {
      writeFileSync(secretFile, `${secret}\n`, { mode: 0o600 });
      const server = issueTurnIceServer({
        urls: ["turn:203.0.113.10:61000?transport=udp", "turn:203.0.113.10:61000?transport=tcp"],
        secretFile,
        ttlSeconds: 300,
        sessionId,
        now,
      });
      expect(server).toEqual({
        urls: ["turn:203.0.113.10:61000?transport=udp", "turn:203.0.113.10:61000?transport=tcp"],
        username: "1700000300:opera:11111111-2222-4333-8444-555555555555",
        credential: "PPWBs3gCVg4eCFcNB3ALSQzuKXY=",
        credentialType: "password",
      });
      expect(() => issueTurnIceServer({ urls: ["turns:203.0.113.10:61000"], secretFile, ttlSeconds: 300, sessionId, now })).toThrow(/turn:/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed when the secret file cannot be read", () => {
    expect(() => issueTurnIceServer({
      urls: ["turn:203.0.113.10:61000?transport=udp"],
      secretFile: join(tmpdir(), "not-an-opera-turn-secret"),
      ttlSeconds: 300,
      sessionId,
      now,
    })).toThrow("TURN shared secret is unavailable");
  });

  // PLAN_CAMERA_MEDIA.md §4 S1: the username's business prefix is now a
  // parameter, so Coturn's shared logs can tell camera media traffic apart
  // from Opera's. Opera itself never passes this argument (see every case
  // above) and keeps its exact "opera" username unchanged.
  it("parameterizes the username prefix without disturbing the default opera shape", () => {
    const withDefault = createTurnRestCredential(secret, now, 600, sessionId);
    expect(withDefault.username).toBe("1700000600:opera:11111111-2222-4333-8444-555555555555");

    const withCamPrefix = createTurnRestCredential(secret, now, 300, sessionId, "cam");
    expect(withCamPrefix.username).toBe("1700000300:cam:11111111-2222-4333-8444-555555555555");
    expect(withCamPrefix.credential).toBe("qyc76kGkOirOLxm7I/Bi26/cZ/8=");
    expect(withCamPrefix.username).not.toContain(":opera:");
  });

  it("rejects a username prefix that could confuse the wire format", () => {
    expect(() => createTurnRestCredential(secret, now, 300, sessionId, "")).toThrow(/prefix/i);
    expect(() => createTurnRestCredential(secret, now, 300, sessionId, "has:colon")).toThrow(/prefix/i);
    expect(() => createTurnRestCredential(secret, now, 300, sessionId, "UPPERCASE")).toThrow(/prefix/i);
  });
});
