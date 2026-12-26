import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// Reads go through serveCameraDetectionStatus (the GET export sits behind requireCameraAccess and
// answers 401 here, checked at the end); writes go through the real handlers and the real ingest-token guard.
import { GET as getRoute, POST, PUT, serveCameraDetectionStatus } from "@/app/api/v1/camera/detections/status/route";
import { cameraDetectionStatusSchema } from "@/contracts/camera-detections";
import { createDatabase } from "@/server/db/connection";
import { requestId } from "@/server/observability/request-id";

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };
const INGEST_TOKEN = "test-only-ingest-token-not-a-real-secret";
const URL_ = "http://localhost/api/v1/camera/detections/status";

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "camera-detection-status-"));
  temporaryDirectories.push(directory);
  process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
  const tokenPath = join(directory, "ingest-token.txt");
  await writeFile(tokenPath, INGEST_TOKEN);
  process.env.CAMERA_NARRATIVE_INGEST_TOKEN_FILE = tokenPath;
});

afterEach(async () => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

function heartbeat(extra: Record<string, unknown> = {}) {
  return {
    object_id: 2, updated_at: new Date().toISOString(), state: "running", paused_reason: null, mode: "backlog",
    backlog: { oldest_instant: "2026-10-08T07:00:00.000Z", remaining: 1234 }, fps: 2, realtime_x: 2.9, ...extra,
  };
}

function send(method: "PUT" | "POST", body: unknown, token: string | null = INGEST_TOKEN) {
  const handler = method === "PUT" ? PUT : POST;
  return handler(new Request(URL_, {
    method,
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

const read = async () => (await serveCameraDetectionStatus(new Request(`${URL_}?object_id=2`), requestId())).json();

describe("the contract", () => {
  it("accepts a running, a paused and an idle heartbeat and nothing else", () => {
    expect(cameraDetectionStatusSchema.safeParse(heartbeat()).success).toBe(true);
    expect(cameraDetectionStatusSchema.safeParse(heartbeat({ state: "paused", paused_reason: "直播优先" })).success).toBe(true);
    expect(cameraDetectionStatusSchema.safeParse(heartbeat({ state: "idle", mode: "head", backlog: { oldest_instant: null, remaining: 0 }, realtime_x: null })).success).toBe(true);
    expect(cameraDetectionStatusSchema.safeParse(heartbeat({ state: "paused" })).success).toBe(false);          // paused without a reason
    expect(cameraDetectionStatusSchema.safeParse(heartbeat({ paused_reason: "直播优先" })).success).toBe(false); // a reason while running
    expect(cameraDetectionStatusSchema.safeParse(heartbeat({ state: "paused", paused_reason: "D:\\tools\\x" })).success).toBe(false);
    expect(cameraDetectionStatusSchema.safeParse(heartbeat({ state: "paused", paused_reason: "a\\b" })).success).toBe(false);
    expect(cameraDetectionStatusSchema.safeParse(heartbeat({ state: "paused", paused_reason: "a/b" })).success).toBe(false);
    expect(cameraDetectionStatusSchema.safeParse(heartbeat({ state: "sleeping" })).success).toBe(false);
    expect(cameraDetectionStatusSchema.safeParse({ ...heartbeat(), path: "D:\\x" }).success).toBe(false);
    expect(cameraDetectionStatusSchema.safeParse(heartbeat({ backlog: { oldest_instant: null, remaining: -1 } })).success).toBe(false);
  });
});

describe("PUT/POST /api/v1/camera/detections/status", () => {
  it("rejects a request with no or the wrong token (403)", async () => {
    expect((await send("PUT", heartbeat(), null)).status).toBe(403);
    expect((await send("PUT", heartbeat(), "definitely-not-the-real-token")).status).toBe(403);
    expect((await send("POST", heartbeat(), null)).status).toBe(403);
    expect(await read()).toEqual({ status: null, online: false });
  });

  it("answers 503 when the ingest token is not configured, instead of accepting the write", async () => {
    delete process.env.CAMERA_NARRATIVE_INGEST_TOKEN_FILE;
    expect((await send("PUT", heartbeat())).status).toBe(503);
  });

  it("rejects malformed bodies with 400 and oversized ones with 413", async () => {
    expect((await send("PUT", "{not json")).status).toBe(400);
    expect((await send("PUT", heartbeat({ state: "paused" }))).status).toBe(400);
    expect((await send("PUT", { ...heartbeat(), extra: true })).status).toBe(400);
    expect((await send("PUT", " ".repeat(5000) + JSON.stringify(heartbeat()))).status).toBe(413);
    expect(await read()).toEqual({ status: null, online: false });
  });

  it("stores the latest heartbeat (one row), online by the server's own clock", async () => {
    expect((await send("PUT", heartbeat())).status).toBe(200);
    const paused = heartbeat({ state: "paused", paused_reason: "直播优先", backlog: { oldest_instant: "2026-10-08T06:00:00.000Z", remaining: 1200 } });
    expect((await send("POST", paused)).status).toBe(200);
    const stored = await read();
    expect(stored.online).toBe(true);
    expect(stored.status).toEqual(paused);

    const database = createDatabase(process.env.DASHBOARD_DB_PATH!);
    try {
      expect((database.prepare("SELECT count(*) AS n FROM camera_detection_status").get() as { n: number }).n).toBe(1);
      // The payload says "now", the server heard it 46 s ago: not online. 44 s ago: online.
      const setAge = (seconds: number) => database.prepare("UPDATE camera_detection_status SET received_at = ?").run(new Date(Date.now() - seconds * 1000).toISOString());
      setAge(46);
      expect((await read()).online).toBe(false);
      expect((await read()).status).toEqual(paused);
      setAge(40);
      expect((await read()).online).toBe(true);
    } finally {
      database.close();
    }
  });

  it("a payload claiming to be fresh does not make an old heartbeat online (its own clock is never trusted)", async () => {
    expect((await send("PUT", heartbeat({ updated_at: "2020-01-01T00:00:00.000Z" }))).status).toBe(200);
    expect((await read()).online).toBe(true); // received just now, whatever the payload says
  });

  it("rejects a bad object_id on read and demands camera access on the public GET", async () => {
    expect((await serveCameraDetectionStatus(new Request(`${URL_}?object_id=abc`), requestId())).status).toBe(400);
    expect((await getRoute(new Request(URL_))).status).toBe(401);
  });
});
