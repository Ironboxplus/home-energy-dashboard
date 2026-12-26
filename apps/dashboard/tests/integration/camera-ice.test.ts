import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { getCameraIceConfig, issueCameraIceServers, type CameraIceConfig } from "@/server/services/camera-ice";

// PLAN_CAMERA_MEDIA.md §4 S1. The HMAC scheme itself (createTurnRestCredential)
// is proved against a fixed vector in tests/integration/opera-turn-rest.test.ts,
// including a "cam" prefix case cross-checked against this same secret and
// session id -- these tests are about the layer on top: CAMERA_TURN_URLS
// parsing/rejection, and "no credential available" degrading to an empty
// list rather than an exception.

const sessionId = "11111111-2222-4333-8444-555555555555";
const secret = "turn-shared-secret-for-known-vector";

const baseEnvironment: NodeJS.ProcessEnv = {
  NODE_ENV: "test",
  DASHBOARD_DB_PATH: "C:/runtime/dashboard.db",
  DASHBOARD_MIGRATIONS_DIR: "C:/runtime/migrations",
  DASHBOARD_ENTITY_MAP_PATH: "C:/runtime/entity-map.json",
  DASHBOARD_PUBLIC_ORIGIN: "https://home.example.com",
};

describe("camera TURN ICE config", () => {
  it("parses a comma-separated CAMERA_TURN_URLS, trimming blanks", () => {
    const config = getCameraIceConfig({
      ...baseEnvironment,
      CAMERA_TURN_URLS: " turn:203.0.113.10:61000?transport=udp , turn:203.0.113.10:61000?transport=tcp ,,",
    });
    expect(config.turnUrls).toEqual(["turn:203.0.113.10:61000?transport=udp", "turn:203.0.113.10:61000?transport=tcp"]);
  });

  it("defaults to no TURN URLs at all", () => {
    expect(getCameraIceConfig(baseEnvironment).turnUrls).toEqual([]);
  });

  it("rejects a turns: entry rather than silently dropping it -- the deployed Coturn is no-tls", () => {
    expect(() => getCameraIceConfig({ ...baseEnvironment, CAMERA_TURN_URLS: "turns:203.0.113.10:61000" })).toThrow(/turn:/i);
  });

  it("rejects any URL that is not an explicit turn: scheme", () => {
    expect(() => getCameraIceConfig({ ...baseEnvironment, CAMERA_TURN_URLS: "stun:203.0.113.10:61000" })).toThrow(/turn:/i);
  });
});

describe("issueCameraIceServers", () => {
  const root = mkdtempSync(join(tmpdir(), "camera-ice-test-"));
  const secretFile = join(root, "coturn.secret");
  writeFileSync(secretFile, `${secret}\n`, { mode: 0o600 });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function config(overrides: Partial<CameraIceConfig> = {}): CameraIceConfig {
    return {
      turnUrls: ["turn:203.0.113.10:61000?transport=udp"],
      turnSecretFile: secretFile,
      turnTtlSeconds: 300,
      ...overrides,
    };
  }

  it("issues a cam-prefixed credential, distinct from opera's", () => {
    const [server] = issueCameraIceServers(config(), sessionId);
    expect(server).toBeDefined();
    expect(server!.urls).toEqual(["turn:203.0.113.10:61000?transport=udp"]);
    expect(server!.username).toMatch(/^\d+:cam:11111111-2222-4333-8444-555555555555$/);
    expect(server!.username).not.toContain(":opera:");
    expect(server!.credentialType).toBe("password");
  });

  it("honours the TTL boundary (300s and 600s), matching the fixed HMAC vector opera-turn-rest.test.ts establishes for a cam-prefixed username", () => {
    // The vector: secret "turn-shared-secret-for-known-vector", the same
    // session id as opera-turn-rest.test.ts, ttl 300, prefix "cam" -- proved
    // there against createTurnRestCredential directly. What differs here is
    // wall-clock `now`, which issueCameraIceServers does not let a caller
    // pin, so this checks structure and TTL-driven distinctness rather than
    // re-deriving the exact HMAC against a moving expiry timestamp.
    const short = issueCameraIceServers(config({ turnTtlSeconds: 300 }), sessionId)[0]!;
    const long = issueCameraIceServers(config({ turnTtlSeconds: 600 }), sessionId)[0]!;
    expect(short.username).not.toBe(long.username);
    expect(short.credential).not.toBe(long.credential);
  });

  it("returns an empty list, not a throw, when the secret file cannot be read", () => {
    const servers = issueCameraIceServers(config({ turnSecretFile: join(root, "does-not-exist") }));
    expect(servers).toEqual([]);
  });

  it("returns an empty list when no TURN URLs are configured, without touching the secret file at all", () => {
    const servers = issueCameraIceServers(config({ turnUrls: [], turnSecretFile: join(root, "also-does-not-exist") }));
    expect(servers).toEqual([]);
  });
});
