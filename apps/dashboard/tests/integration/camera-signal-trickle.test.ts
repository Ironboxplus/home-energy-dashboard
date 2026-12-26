import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serveCameraSignal } from "@/app/api/v1/camera/signal/route";
import { serveResourceDelete, serveResourcePatch } from "@/app/api/v1/camera/signal/resource/[resourceId]/route";
import { WhepResourceRegistry, WHEP_RESOURCE_TTL_MS } from "@/server/services/camera-whep-resources";
import { requestId } from "@/server/observability/request-id";

// PLAN_CAM_ICE_TRICKLE step 1: the browser may trickle ICE candidates to the
// go2rtc resource its offer created, through this server, without ever
// learning `.11`'s address. A real loopback go2rtc stand-in (same discipline
// as camera-signal-ice.test.ts: stubbing fetch would test the mock) records
// every request it actually receives.

type Received = { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string };

const originalEnvironment = { ...process.env };
const servers: Server[] = [];

beforeEach(() => {
  process.env.DASHBOARD_DB_PATH = ":memory:";
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = join(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
  process.env.CAMERA_SIGNAL_TIMEOUT_MS = "8000";
  delete process.env.CAMERA_TURN_URLS;
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((closed) => server.close(() => closed()))));
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
});

async function startFakeGo2rtc(options: { location?: string; patchStatus?: number; patchEtag?: boolean } = {}): Promise<{ baseUrl: string; received: Received[] }> {
  const received: Received[] = [];
  const server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      received.push({ method: incoming.method ?? "", url: incoming.url ?? "", headers: incoming.headers, body: Buffer.concat(chunks).toString("utf8") });
      const path = (incoming.url ?? "").split("?")[0];
      if (path === "/api/streams") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end("{}");
      } else if (incoming.method === "POST") {
        const headers: Record<string, string> = { "Content-Type": "application/sdp", ETag: '"ufrag1"' };
        if (options.location !== "") headers.Location = options.location ?? "/api/webrtc/res-123";
        response.writeHead(201, headers);
        response.end("v=0\r\n");
      } else if (incoming.method === "PATCH") {
        response.writeHead(options.patchStatus ?? 204, options.patchEtag === false ? {} : { ETag: '"ufrag1"' });
        response.end();
      } else {
        response.writeHead(200);
        response.end();
      }
    });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

function offer(sessionId: string | null): Request {
  const headers: Record<string, string> = { "Content-Type": "application/sdp" };
  if (sessionId) headers["X-Camera-Session-ID"] = sessionId;
  return new Request("http://127.0.0.1:3199/api/v1/camera/signal?rung=0&quality=720", { method: "POST", headers, body: "v=0\r\n" });
}

function patch(sessionId: string, body = "a=candidate:1 1 udp 2122260223 192.0.2.1 50000 typ host\r\n", extra: Record<string, string> = {}): Request {
  return new Request("http://127.0.0.1:3199/x", {
    method: "PATCH",
    headers: { "Content-Type": "application/trickle-ice-sdpfrag", "X-Camera-Session-ID": sessionId, "If-Match": '"ufrag1"', ...extra },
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

describe("signal: the WHEP resource handed to the browser", () => {
  it("is an opaque same-origin path, never go2rtc's own address", async () => {
    const { baseUrl } = await startFakeGo2rtc();
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    const response = await signal(randomUUID());
    expect(response.status).toBe(201);
    const location = response.headers.get("Location")!;
    expect(location).not.toContain("127.0.0.1");
    expect(location).not.toContain("res-123");
    resourceIdOf(response);
    expect(response.headers.get("ETag")).toBe('"ufrag1"');
  });

  it("is not offered without a session id to bind it to", async () => {
    const { baseUrl } = await startFakeGo2rtc();
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    const response = await signal(null);
    expect(response.status).toBe(201);
    expect(response.headers.get("Location")).toBeNull();
  });

  it("is not offered when go2rtc itself names no resource", async () => {
    const { baseUrl } = await startFakeGo2rtc({ location: "" });
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    const response = await signal(randomUUID());
    expect(response.headers.get("Location")).toBeNull();
  });
});

describe("resource PATCH: trickled candidates", () => {
  it("reach go2rtc's own resource with its If-Match and the fragment unchanged", async () => {
    const { baseUrl, received } = await startFakeGo2rtc();
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    const sessionId = randomUUID();
    const resourceId = resourceIdOf(await signal(sessionId));

    const fragment = "a=ice-ufrag:abcd\r\na=candidate:1 1 udp 1 198.51.100.7 61000 typ relay raddr 0.0.0.0 rport 0\r\n";
    const response = await serveResourcePatch(patch(sessionId, fragment), resourceId, requestId());
    expect(response.status).toBe(204);

    const forwarded = received.find((request) => request.method === "PATCH");
    expect(forwarded?.url).toBe("/api/webrtc/res-123");
    expect(forwarded?.headers["content-type"]).toBe("application/trickle-ice-sdpfrag");
    expect(forwarded?.headers["if-match"]).toBe('"ufrag1"');
    expect(forwarded?.body).toBe(fragment);
  });

  it("keeps the previous If-Match when go2rtc's 204 carries no ETag (RFC 9725 4.3.2)", async () => {
    const { baseUrl, received } = await startFakeGo2rtc({ patchEtag: false });
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    const sessionId = randomUUID();
    const resourceId = resourceIdOf(await signal(sessionId));

    for (let i = 0; i < 3; i++) {
      const response = await serveResourcePatch(patch(sessionId), resourceId, requestId());
      expect(response.status).toBe(204);
      expect(response.headers.get("ETag")).toBeNull();
    }
    const forwarded = received.filter((request) => request.method === "PATCH");
    expect(forwarded).toHaveLength(3);
    expect(forwarded.map((request) => request.headers["if-match"])).toEqual(['"ufrag1"', '"ufrag1"', '"ufrag1"']);
  });

  it("answers 502 when go2rtc is unreachable", async () => {
    const { baseUrl } = await startFakeGo2rtc();
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    const sessionId = randomUUID();
    const resourceId = resourceIdOf(await signal(sessionId));
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((closed) => server.close(() => closed()))));
    const response = await serveResourcePatch(patch(sessionId), resourceId, requestId());
    expect(response.status).toBe(502);
  });

  it("is refused for any other session -- a leaked id is not a handle on someone else's connection", async () => {
    const { baseUrl, received } = await startFakeGo2rtc();
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    const resourceId = resourceIdOf(await signal(randomUUID()));
    const response = await serveResourcePatch(patch(randomUUID()), resourceId, requestId());
    expect(response.status).toBe(404);
    expect(received.some((request) => request.method === "PATCH")).toBe(false);
  });

  it("does not relay an ICE restart", async () => {
    const { baseUrl, received } = await startFakeGo2rtc();
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    const sessionId = randomUUID();
    const resourceId = resourceIdOf(await signal(sessionId));
    const response = await serveResourcePatch(patch(sessionId, "a=ice-ufrag:new\r\n", { "If-Match": "*" }), resourceId, requestId());
    expect(response.status).toBe(412);
    expect(received.some((request) => request.method === "PATCH")).toBe(false);
  });

  it("rejects anything that is not a trickle fragment", async () => {
    const { baseUrl } = await startFakeGo2rtc();
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    const sessionId = randomUUID();
    const resourceId = resourceIdOf(await signal(sessionId));
    const wrongType = await serveResourcePatch(patch(sessionId, "x", { "Content-Type": "application/sdp" }), resourceId, requestId());
    expect(wrongType.status).toBe(415);
    const tooLarge = await serveResourcePatch(patch(sessionId, "a".repeat(17 * 1024)), resourceId, requestId());
    expect(tooLarge.status).toBe(400);
  });

  it("forgets a resource go2rtc says is gone", async () => {
    const { baseUrl } = await startFakeGo2rtc({ patchStatus: 404 });
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    const sessionId = randomUUID();
    const resourceId = resourceIdOf(await signal(sessionId));
    expect((await serveResourcePatch(patch(sessionId), resourceId, requestId())).status).toBe(404);
  });
});

describe("resource DELETE", () => {
  it("releases go2rtc's resource once, and is idempotent after", async () => {
    const { baseUrl, received } = await startFakeGo2rtc();
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    const sessionId = randomUUID();
    const resourceId = resourceIdOf(await signal(sessionId));
    const request = () => new Request("http://127.0.0.1:3199/x", { method: "DELETE", headers: { "X-Camera-Session-ID": sessionId } });

    expect((await serveResourceDelete(request(), resourceId, requestId())).status).toBe(204);
    expect((await serveResourceDelete(request(), resourceId, requestId())).status).toBe(204);
    const deletes = received.filter((entry) => entry.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.url).toBe("/api/webrtc/res-123");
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
