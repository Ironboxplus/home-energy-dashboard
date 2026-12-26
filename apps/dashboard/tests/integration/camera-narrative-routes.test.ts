import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// The reads target the serve* functions: GET now sits behind
// requireCameraAccess (PLAN_CAMERA §7.3) and would answer 401 here. The POSTs
// still go through the real handlers -- their guard is requireIngestToken,
// which these tests exercise on purpose and which the device check does not
// touch.
import { serveCameraDailyNarrative, POST as postDaily } from "@/app/api/v1/camera/narrative/daily/route";
import { serveCameraEventNarratives, POST as postEvents } from "@/app/api/v1/camera/narrative/events/route";
import { requestId } from "@/server/observability/request-id";

const getDaily = (request: Request) => serveCameraDailyNarrative(request, requestId());
const getEvents = (request: Request) => serveCameraEventNarratives(request, requestId());

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };
const INGEST_TOKEN = "test-only-ingest-token-not-a-real-secret";

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "camera-narrative-routes-"));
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

const NOW = new Date().toISOString();

describe("POST /api/v1/camera/narrative/events", () => {
  it("rejects a request with no Authorization header", async () => {
    const request = new Request("http://localhost/api/v1/camera/narrative/events", {
      method: "POST",
      body: JSON.stringify({ object_id: 2, event_start: NOW, event_end: NOW, summary: "x", confidence: null, thumbnail_filename: null, model_version: "v1", generated_at: NOW }),
    });
    const response = await postEvents(request);
    expect(response.status).toBe(403);
  });

  it("rejects a request with the wrong token", async () => {
    const request = new Request("http://localhost/api/v1/camera/narrative/events", {
      method: "POST",
      headers: { Authorization: "Bearer definitely-not-the-real-token" },
      body: JSON.stringify({ object_id: 2, event_start: NOW, event_end: NOW, summary: "x", confidence: null, thumbnail_filename: null, model_version: "v1", generated_at: NOW }),
    });
    const response = await postEvents(request);
    expect(response.status).toBe(403);
  });

  it("returns a clean 503 when the ingest token isn't configured, instead of silently accepting the write", async () => {
    delete process.env.CAMERA_NARRATIVE_INGEST_TOKEN_FILE;
    const request = new Request("http://localhost/api/v1/camera/narrative/events", {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify({ object_id: 2, event_start: NOW, event_end: NOW, summary: "x", confidence: null, thumbnail_filename: null, model_version: "v1", generated_at: NOW }),
    });
    const response = await postEvents(request);
    expect(response.status).toBe(503);
  });

  it("rejects a malformed body (e.g. an empty-string summary)", async () => {
    const request = new Request("http://localhost/api/v1/camera/narrative/events", {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify({ object_id: 2, event_start: NOW, event_end: NOW, summary: "", confidence: null, thumbnail_filename: null, model_version: "v1", generated_at: NOW }),
    });
    const response = await postEvents(request);
    expect(response.status).toBe(400);
  });

  it("accepts a correctly authenticated, valid event and it is then readable via GET", async () => {
    const eventStart = "2026-09-08T01:00:00.000Z";
    const postRequest = new Request("http://localhost/api/v1/camera/narrative/events", {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify({ object_id: 2, event_start: eventStart, event_end: "2026-09-08T01:00:10.000Z", summary: "有人经过", confidence: 0.6, thumbnail_filename: "2_2026-09-08T01-00-00-000Z.jpg", model_version: "qwen3-vl-4b-q4_k_m", generated_at: NOW }),
    });
    const postResponse = await postEvents(postRequest);
    expect(postResponse.status).toBe(200);

    const getRequest = new Request("http://localhost/api/v1/camera/narrative/events?object_id=2&start=2026-09-08T00:00:00.000Z&end=2026-09-08T23:59:59.000Z");
    const getResponse = await getEvents(getRequest);
    expect(getResponse.status).toBe(200);
    const body = await getResponse.json();
    expect(body.events).toHaveLength(1);
    expect(body.events[0]).toMatchObject({ summary: "有人经过", object_id: 2, thumbnail_filename: "2_2026-09-08T01-00-00-000Z.jpg" });
  });

  it("rejects a GET request missing start/end", async () => {
    const response = await getEvents(new Request("http://localhost/api/v1/camera/narrative/events?object_id=2"));
    expect(response.status).toBe(400);
  });
});

describe("POST /api/v1/camera/narrative/daily", () => {
  it("rejects an unauthenticated write", async () => {
    const request = new Request("http://localhost/api/v1/camera/narrative/daily", {
      method: "POST",
      body: JSON.stringify({ object_id: 2, date: "2026-09-08", status: "reported", summary: "今天一天没有活动。", model_version: "v1", generated_at: NOW }),
    });
    const response = await postDaily(request);
    expect(response.status).toBe(403);
  });

  it("rejects a fault row with no summary -- the contract-level guarantee enforced end to end over HTTP", async () => {
    const request = new Request("http://localhost/api/v1/camera/narrative/daily", {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify({ object_id: 2, date: "2026-09-08", status: "fault", summary: null, model_version: null, generated_at: NOW }),
    });
    const response = await postDaily(request);
    expect(response.status).toBe(400);
  });

  it("GET returns narrative: null (not a fabricated fault or quiet day) before any row exists for that date", async () => {
    const response = await getDaily(new Request("http://localhost/api/v1/camera/narrative/daily?object_id=2&date=2026-09-08"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.narrative).toBeNull();
  });

  it("a real fault write round-trips through GET with status intact", async () => {
    const postRequest = new Request("http://localhost/api/v1/camera/narrative/daily", {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify({ object_id: 2, date: "2026-09-08", status: "fault", summary: "今天没有任何录像文件，疑似侦测或录像链路中断。", model_version: null, generated_at: NOW }),
    });
    expect((await postDaily(postRequest)).status).toBe(200);

    const getResponse = await getDaily(new Request("http://localhost/api/v1/camera/narrative/daily?object_id=2&date=2026-09-08"));
    const body = await getResponse.json();
    expect(body.narrative).toMatchObject({ status: "fault", model_version: null });
  });
});
