import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { POST as loginPost } from "@/app/api/v1/camera/login/route";
import { GET as statusGet, resetCameraStatusCacheForTests } from "@/app/api/v1/camera/status/route";

const ORIGIN = "http://127.0.0.1:3199";
const PASSWORD = "camera-status-route-test-password";
const DVR_USER = "status-dvr-user";
const DVR_PASS = "status-dvr-pass";

const originalEnvironment = { ...process.env };
const temporaryDirectories: string[] = [];
let dvrServer: Server | null = null;

async function startTestAgentDvrObjectsServer(options: {
  delayMs?: number;
  device: { connected: boolean; online: boolean; recording: boolean; detected: boolean; width: number; height: number };
}): Promise<{ baseUrl: string; hits: () => number }> {
  let count = 0;
  const expectedAuth = `Basic ${Buffer.from(`${DVR_USER}:${DVR_PASS}`).toString("base64")}`;
  dvrServer = createServer((incoming, response) => {
    const url = new URL(incoming.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/q/getObjects") {
      response.writeHead(404);
      response.end("{}");
      return;
    }
    if (incoming.headers.authorization !== expectedAuth) {
      response.writeHead(401);
      response.end("Unauthorized");
      return;
    }
    count += 1;
    const reply = () => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ objectList: [{ id: 2, typeID: 2, data: options.device }] }));
    };
    if (options.delayMs && options.delayMs > 0) {
      setTimeout(reply, options.delayMs);
    } else {
      reply();
    }
  });
  await new Promise<void>((ready) => dvrServer!.listen(0, "127.0.0.1", ready));
  return { baseUrl: `http://127.0.0.1:${(dvrServer.address() as AddressInfo).port}`, hits: () => count };
}

async function loginSessionCookie(): Promise<string> {
  const response = await loginPost(
    new Request(`${ORIGIN}/api/v1/camera/login`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.9, proxy",
      },
      body: JSON.stringify({ password: PASSWORD }),
    }),
  );
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => c.startsWith("home_camera_session="));
  expect(cookie).toBeTruthy();
  return cookie!;
}

beforeEach(async () => {
  resetCameraStatusCacheForTests();
  const directory = await mkdtemp(join(tmpdir(), "camera-status-route-"));
  temporaryDirectories.push(directory);

  const secretPath = join(directory, "session-secret");
  const passwordPath = join(directory, "camera-password");
  const credsPath = join(directory, "agent-dvr-creds.json");
  await writeFile(secretPath, "camera-status-route-hmac-secret");
  await writeFile(passwordPath, PASSWORD);
  await writeFile(credsPath, JSON.stringify({ username: DVR_USER, password: DVR_PASS }));

  process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = resolve(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = ORIGIN;
  process.env.DASHBOARD_SESSION_SECRET_FILE = secretPath;
  process.env.DASHBOARD_CAMERA_PASSWORD_FILE = passwordPath;
  process.env.AGENT_DVR_CREDENTIALS_FILE = credsPath;
  process.env.AGENT_DVR_TIMEOUT_MS = "3000";
});

afterEach(async () => {
  resetCameraStatusCacheForTests();
  if (dvrServer) {
    await new Promise<void>((closed) => dvrServer!.close(() => closed()));
    dvrServer = null;
  }
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

describe("GET /api/v1/camera/status (real SQLite + real auth + real Agent DVR HTTP)", () => {
  it("denies unauthorized requests with 401 before probing Agent DVR", async () => {
    const dvr = await startTestAgentDvrObjectsServer({
      device: { connected: true, online: true, recording: false, detected: false, width: 1280, height: 720 },
    });
    process.env.AGENT_DVR_BASE_URL = dvr.baseUrl;

    const response = await statusGet(new Request(`${ORIGIN}/api/v1/camera/status`));
    expect(response.status).toBe(401);
    expect(dvr.hits()).toBe(0);
  });

  it("coalesces concurrent authorized probes into one upstream Agent DVR request and returns real device status", async () => {
    const device = { connected: true, online: true, recording: true, detected: false, width: 1920, height: 1080 };
    const dvr = await startTestAgentDvrObjectsServer({ delayMs: 60, device });
    process.env.AGENT_DVR_BASE_URL = dvr.baseUrl;
    const cookie = await loginSessionCookie();

    const makeReq = () => new Request(`${ORIGIN}/api/v1/camera/status`, { headers: { cookie } });
    const responses = await Promise.all([statusGet(makeReq()), statusGet(makeReq()), statusGet(makeReq())]);

    expect(dvr.hits()).toBe(1);
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({ device, checkedAt: expect.any(String) });
    }
  });

  it("keeps unreachable Agent DVR (device: null) distinct from an offline camera (online: false)", async () => {
    const cookie = await loginSessionCookie();
    process.env.AGENT_DVR_BASE_URL = "http://127.0.0.1:1";

    const unreachable = await statusGet(new Request(`${ORIGIN}/api/v1/camera/status`, { headers: { cookie } }));
    expect(unreachable.status).toBe(200);
    expect(await unreachable.json()).toEqual({ device: null, checkedAt: expect.any(String) });

    resetCameraStatusCacheForTests();
    const offlineDevice = { connected: false, online: false, recording: false, detected: false, width: 1280, height: 720 };
    const dvr = await startTestAgentDvrObjectsServer({ device: offlineDevice });
    process.env.AGENT_DVR_BASE_URL = dvr.baseUrl;

    const offline = await statusGet(new Request(`${ORIGIN}/api/v1/camera/status`, { headers: { cookie } }));
    expect(offline.status).toBe(200);
    expect(await offline.json()).toEqual({ device: offlineDevice, checkedAt: expect.any(String) });
  });
});
