import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { serveCameraSignal } from "@/app/api/v1/camera/signal/route";
import { DELETE as deleteResourceRoute, serveResourceDelete, serveResourcePatch } from "@/app/api/v1/camera/signal/resource/[resourceId]/route";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { DeviceAccessRepository } from "@/server/db/repositories/device-access-repository";
import { WhepResourceRegistry, WHEP_RESOURCE_TTL_MS } from "@/server/services/camera-whep-resources";
import { requestId } from "@/server/observability/request-id";
import {
  createValidTrickleFragment,
  createValidWhepOfferSdp,
  startGo2rtcObservingProxy,
  startRealGo2rtc,
  type Go2rtcObservingProxy,
  type RealGo2rtcHandle,
} from "./support/real-go2rtc";

// PLAN_CAM_ICE_TRICKLE: tests opaque WHEP resource creation, trickle PATCH,
// ETag/If-Match preconditions, and DELETE against a REAL go2rtc process.

const originalEnvironment = { ...process.env };
let go2rtc: RealGo2rtcHandle;
let proxy: Go2rtcObservingProxy;

beforeAll(async () => {
  go2rtc = await startRealGo2rtc({ withMediaFeed: true });
  proxy = await startGo2rtcObservingProxy(go2rtc.apiUrl);
}, 30_000);

afterAll(async () => {
  if (proxy) await proxy.close();
  if (go2rtc) await go2rtc.stop();
});

beforeEach(() => {
  proxy.reset();
  process.env.DASHBOARD_DB_PATH = ":memory:";
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = join(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
  process.env.CAMERA_SIGNAL_TIMEOUT_MS = "8000";
  process.env.CAMERA_SIGNAL_RUNG0_URL = `${proxy.baseUrl}/api/webrtc?src=cam158`;
  delete process.env.CAMERA_TURN_URLS;
});

afterEach(async () => {
  const locations = proxy.calls
    .map((call) => call.responseHeaders.location)
    .filter((loc): loc is string => typeof loc === "string" && loc.length > 0);
  await Promise.all(locations.map((loc) => go2rtc.deleteResource(loc).catch(() => undefined)));
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
});

function offer(sessionId: string | null): Request {
  const headers: Record<string, string> = { "Content-Type": "application/sdp" };
  if (sessionId) {
    headers["X-Camera-Session-ID"] = sessionId;
    headers["X-Camera-Peer-Generation"] = "1";
  }
  return new Request("http://127.0.0.1:3199/api/v1/camera/signal?rung=0&quality=720", {
    method: "POST",
    headers,
    body: createValidWhepOfferSdp(),
  });
}

function patch(sessionId: string, etag: string, body = createValidTrickleFragment(), extra: Record<string, string> = {}): Request {
  return new Request("http://127.0.0.1:3199/x", {
    method: "PATCH",
    headers: {
      "Content-Type": "application/trickle-ice-sdpfrag",
      "X-Camera-Session-ID": sessionId,
      "If-Match": etag,
      ...extra,
    },
    body,
  });
}

async function signal(sessionId: string | null): Promise<Response> {
  return serveCameraSignal(offer(sessionId), requestId());
}

function resourceIdOf(response: Response): string {
  const location = response.headers.get("Location");
  expect(location).toMatch(/^\/api\/v1\/camera\/signal\/resource\/[0-9a-f-]{36}$/);
  return location!.split("/").pop()!;
}

function lastUpstreamLocation(): string {
  const postCall = [...proxy.calls].reverse().find((call) => call.method === "POST" && call.url.startsWith("/api/webrtc"));
  expect(postCall?.responseHeaders.location).toBeTruthy();
  return postCall!.responseHeaders.location!;
}

describe("signal: the WHEP resource handed to the browser (real go2rtc)", () => {
  it("is an opaque same-origin path, never go2rtc's own address or resource id", async () => {
    const response = await signal(randomUUID());
    expect(response.status).toBe(201);
    const location = response.headers.get("Location")!;
    const upstreamLocation = lastUpstreamLocation();
    const upstreamId = upstreamLocation.split("/").pop()!;
    expect(location).not.toContain("127.0.0.1");
    expect(location).not.toContain(upstreamId);
    resourceIdOf(response);
    expect(response.headers.get("ETag")).toMatch(/^".+"$/);
  });

  it("is not offered without a session id to bind it to", async () => {
    const response = await signal(null);
    expect(response.status).toBe(201);
    expect(response.headers.get("Location")).toBeNull();
  });

  it("is not offered when upstream response carries no Location header", async () => {
    proxy.setFault({ stripLocation: true });
    const response = await signal(randomUUID());
    expect(response.status).toBe(201);
    expect(response.headers.get("Location")).toBeNull();
  });
});

describe("resource PATCH: trickled candidates against real go2rtc", () => {
  it("reach real go2rtc's own resource with its If-Match and the fragment unchanged", async () => {
    const sessionId = randomUUID();
    const created = await signal(sessionId);
    const resourceId = resourceIdOf(created);
    const etag = created.headers.get("ETag")!;
    const upstreamLocation = lastUpstreamLocation();

    const fragment = createValidTrickleFragment({ port: 54321 });
    const response = await serveResourcePatch(patch(sessionId, etag, fragment), resourceId, requestId());
    expect(response.status).toBe(204);

    const forwarded = proxy.calls.find((call) => call.method === "PATCH");
    expect(forwarded?.url).toBe(upstreamLocation);
    expect(forwarded?.headers["content-type"]).toBe("application/trickle-ice-sdpfrag");
    expect(forwarded?.headers["if-match"]).toBe(etag);
    expect(forwarded?.body).toBe(fragment);
  });

  it("keeps the previous If-Match across repeated PATCHes when real go2rtc's 204 carries no ETag (RFC 9725 4.3.2)", async () => {
    const sessionId = randomUUID();
    const created = await signal(sessionId);
    const resourceId = resourceIdOf(created);
    const etag = created.headers.get("ETag")!;

    for (let i = 0; i < 3; i++) {
      const response = await serveResourcePatch(
        patch(sessionId, etag, createValidTrickleFragment({ port: 55000 + i })),
        resourceId,
        requestId(),
      );
      expect(response.status).toBe(204);
      expect(response.headers.get("ETag")).toBeNull();
    }
    const forwarded = proxy.calls.filter((call) => call.method === "PATCH");
    expect(forwarded).toHaveLength(3);
    expect(forwarded.map((call) => call.headers["if-match"])).toEqual([etag, etag, etag]);
  });

  it("rejects mismatched client If-Match with 412 before contacting go2rtc", async () => {
    const sessionId = randomUUID();
    const created = await signal(sessionId);
    const resourceId = resourceIdOf(created);

    const response = await serveResourcePatch(patch(sessionId, '"stale-etag"'), resourceId, requestId());
    expect(response.status).toBe(412);
    expect(proxy.calls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("answers 502 when the upstream proxy is unreachable", async () => {
    const tempProxy = await startGo2rtcObservingProxy(go2rtc.apiUrl);
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${tempProxy.baseUrl}/api/webrtc?src=cam158`;
    const sessionId = randomUUID();
    const created = await signal(sessionId);
    const resourceId = resourceIdOf(created);
    const etag = created.headers.get("ETag")!;
    const upstreamLocation = tempProxy.calls.find((c) => c.method === "POST")?.responseHeaders.location;
    await tempProxy.close();
    try {
      const response = await serveResourcePatch(patch(sessionId, etag), resourceId, requestId());
      expect(response.status).toBe(502);
    } finally {
      if (upstreamLocation) await go2rtc.deleteResource(upstreamLocation).catch(() => undefined);
    }
  });

  it("is refused for any other session -- a leaked id is not a handle on someone else's connection", async () => {
    const created = await signal(randomUUID());
    const resourceId = resourceIdOf(created);
    const etag = created.headers.get("ETag")!;
    const response = await serveResourcePatch(patch(randomUUID(), etag), resourceId, requestId());
    expect(response.status).toBe(404);
    expect(proxy.calls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("does not relay an ICE restart", async () => {
    const sessionId = randomUUID();
    const created = await signal(sessionId);
    const resourceId = resourceIdOf(created);
    const response = await serveResourcePatch(patch(sessionId, "*", "a=ice-ufrag:new\r\n"), resourceId, requestId());
    expect(response.status).toBe(412);
    expect(proxy.calls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("rejects anything that is not a trickle fragment", async () => {
    const sessionId = randomUUID();
    const created = await signal(sessionId);
    const resourceId = resourceIdOf(created);
    const etag = created.headers.get("ETag")!;
    const wrongType = await serveResourcePatch(patch(sessionId, etag, "x", { "Content-Type": "application/sdp" }), resourceId, requestId());
    expect(wrongType.status).toBe(415);
    const tooLarge = await serveResourcePatch(patch(sessionId, etag, "a".repeat(17 * 1024)), resourceId, requestId());
    expect(tooLarge.status).toBe(400);
  });

  it("forgets a resource that real go2rtc says is gone (real 404)", async () => {
    const sessionId = randomUUID();
    const created = await signal(sessionId);
    const resourceId = resourceIdOf(created);
    const etag = created.headers.get("ETag")!;
    const upstreamLocation = lastUpstreamLocation();

    // Delete directly on real go2rtc so the next PATCH genuinely hits a 404.
    expect(await go2rtc.deleteResource(upstreamLocation)).toBe(200);

    expect((await serveResourcePatch(patch(sessionId, etag), resourceId, requestId())).status).toBe(404);
  });
});

describe("resource DELETE against real go2rtc", () => {
  it("releases real go2rtc's resource once, and is idempotent after", async () => {
    const sessionId = randomUUID();
    const created = await signal(sessionId);
    const resourceId = resourceIdOf(created);
    const upstreamLocation = lastUpstreamLocation();
    const makeDelete = () =>
      new Request("http://127.0.0.1:3199/x", { method: "DELETE", headers: { "X-Camera-Session-ID": sessionId } });

    expect(await go2rtc.getResource(upstreamLocation)).toBe(204);
    expect((await serveResourceDelete(makeDelete(), resourceId, requestId())).status).toBe(204);
    expect(await go2rtc.getResource(upstreamLocation)).toBe(404);
    expect((await serveResourceDelete(makeDelete(), resourceId, requestId())).status).toBe(204);

    const deletes = proxy.calls.filter((entry) => entry.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.url).toBe(upstreamLocation);
  });

  it("DELETE route returns identical 401 for unknown/mismatched ids (zero oracle), yet lets a revoked owner release its own real go2rtc resource once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "camera-delete-auth-"));
    try {
      const dbPath = join(dir, "auth.db");
      const secretFile = join(dir, "session-secret.txt");
      const secret = "camera-delete-route-test-secret-0123456789";
      writeFileSync(secretFile, `${secret}\n`, "utf8");
      const db = createDatabase(dbPath);
      migrateDatabase(db, join(process.cwd(), "migrations"));
      const repo = new DeviceAccessRepository(db, secret);
      const now = new Date();
      const deviceId = randomUUID();
      repo.register(deviceId, "Temp Viewer", "unverified", now);
      expect(repo.approveDevice(deviceId, now)).toBe(true);
      const issued = repo.issueCredentialForApprovedDevice(deviceId, now);
      if (!issued) throw new Error("expected issued credential for approved device");
      // Revoke the device right away to simulate a manager revoking a viewer while its stream is open.
      const revoked = repo.revokeDevice(deviceId, now);
      db.close();
      expect(revoked).toBe(true);

      process.env.DASHBOARD_DB_PATH = dbPath;
      process.env.DASHBOARD_SESSION_SECRET_FILE = secretFile;

      const sessionId = randomUUID();
      const created = await signal(sessionId);
      const resourceId = resourceIdOf(created);
      const upstreamLocation = lastUpstreamLocation();
      expect(await go2rtc.getResource(upstreamLocation)).toBe(204);

      const callDelete = (targetId: string, headers: Record<string, string> = {}) =>
        deleteResourceRoute(
          new Request(`http://127.0.0.1:3199/api/v1/camera/signal/resource/${targetId}`, {
            method: "DELETE",
            headers: { Origin: "http://127.0.0.1:3199", ...headers },
          }),
          { params: Promise.resolve({ resourceId: targetId }) },
        );

      // 1. Unauthenticated + unknown resourceId -> 401
      const unknownRes = await callDelete(randomUUID(), { "X-Camera-Session-ID": randomUUID() });
      expect(unknownRes.status).toBe(401);
      const unknownJson = (await unknownRes.json()) as { error?: { code?: string; message?: string } };

      // 2. Unauthenticated + real resourceId + missing or wrong X-Camera-Session-ID -> identical 401 (no existence oracle)
      const missingSessionRes = await callDelete(resourceId);
      expect(missingSessionRes.status).toBe(401);
      const missingSessionJson = (await missingSessionRes.json()) as { error?: { code?: string; message?: string } };
      expect(missingSessionJson.error?.code).toBe(unknownJson.error?.code);
      expect(missingSessionJson.error?.message).toBe(unknownJson.error?.message);

      const wrongSessionRes = await callDelete(resourceId, { "X-Camera-Session-ID": randomUUID() });
      expect(wrongSessionRes.status).toBe(401);
      const wrongSessionJson = (await wrongSessionRes.json()) as { error?: { code?: string; message?: string } };
      expect(wrongSessionJson.error?.code).toBe(unknownJson.error?.code);
      expect(wrongSessionJson.error?.message).toBe(unknownJson.error?.message);
      // Real go2rtc resource is still untouched.
      expect(await go2rtc.getResource(upstreamLocation)).toBe(204);

      // 3. Revoked owner presenting BOTH exact resourceId AND matching X-Camera-Session-ID -> 204 & released on go2rtc
      const ownerTeardownRes = await callDelete(resourceId, {
        "X-Camera-Session-ID": sessionId,
        Cookie: `home_device_id=${deviceId}; home_camera_session=${issued.token}`,
      });
      expect(ownerTeardownRes.status).toBe(204);
      expect(await go2rtc.getResource(upstreamLocation)).toBe(404);

      // 4. Replay after teardown -> resource is forgotten, so revoked caller now gets 401
      const replayRes = await callDelete(resourceId, {
        "X-Camera-Session-ID": sessionId,
        Cookie: `home_device_id=${deviceId}; home_camera_session=${issued.token}`,
      });
      expect(replayRes.status).toBe(401);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("WhepResourceRegistry", () => {
  it("expires entries after the TTL", () => {
    let now = 1_000;
    const registry = new WhepResourceRegistry(() => now, () => "id-1");
    registry.register("http://upstream/r", "session", null);
    expect(registry.lookup("id-1", "session")).not.toBeNull();
    now += WHEP_RESOURCE_TTL_MS;
    expect(registry.lookup("id-1", "session")).toBeNull();
  });

  it("stays bounded, dropping the oldest entry", () => {
    let counter = 0;
    const registry = new WhepResourceRegistry(Date.now, () => `id-${counter++}`);
    for (let index = 0; index < 300; index += 1) registry.register("http://upstream/r", "session", null);
    expect(registry.size).toBe(256);
    expect(registry.lookup("id-0", "session")).toBeNull();
    expect(registry.lookup("id-299", "session")).not.toBeNull();
  });
});
