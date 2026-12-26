import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// The GET targets the serve* function directly: it sits behind
// requireCameraAccess (PLAN_CAMERA §7.3) and would answer 401 through the
// route export in this harness with no approved device. The POST goes
// through the real handler -- its guard is requireIngestToken.
import { serveCameraNarrativeLiveStatus, GET, POST } from "@/app/api/v1/camera/narrative/live-status/route";
import { createDatabase } from "@/server/db/connection";
import { requestId } from "@/server/observability/request-id";

const getLiveStatus = (request: Request) => serveCameraNarrativeLiveStatus(request, requestId());

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };
const INGEST_TOKEN = "test-only-ingest-token-not-a-real-secret";

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "camera-narrative-live-status-routes-"));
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

function heartbeat(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    object_id: 2,
    updated_at: NOW,
    server: "ready",
    paused: null,
    current: null,
    queued: [],
    backlog: 0,
    ...overrides,
  };
}

describe("POST /api/v1/camera/narrative/live-status", () => {
  it("rejects a request with no Authorization header", async () => {
    const request = new Request("http://localhost/api/v1/camera/narrative/live-status", { method: "POST", body: JSON.stringify(heartbeat()) });
    expect((await POST(request)).status).toBe(403);
  });

  it("rejects a request with the wrong token", async () => {
    const request = new Request("http://localhost/api/v1/camera/narrative/live-status", {
      method: "POST",
      headers: { Authorization: "Bearer definitely-not-the-real-token" },
      body: JSON.stringify(heartbeat()),
    });
    expect((await POST(request)).status).toBe(403);
  });

  it("returns 503 when the ingest token isn't configured, instead of silently accepting the write", async () => {
    delete process.env.CAMERA_NARRATIVE_INGEST_TOKEN_FILE;
    const request = new Request("http://localhost/api/v1/camera/narrative/live-status", {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify(heartbeat()),
    });
    expect((await POST(request)).status).toBe(503);
  });

  it("rejects a malformed body (an unknown `server` value)", async () => {
    const request = new Request("http://localhost/api/v1/camera/narrative/live-status", {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify(heartbeat({ server: "booting" })),
    });
    expect((await POST(request)).status).toBe(400);
  });

  it("rejects a body carrying an unknown field (strict schema, no filenames or free text sneak through)", async () => {
    const request = new Request("http://localhost/api/v1/camera/narrative/live-status", {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify(heartbeat({ recording_filename: "2_2026-09-27_01-00-00_000.mkv" })),
    });
    expect((await POST(request)).status).toBe(400);
  });

  it("rejects more than 50 queued visits", async () => {
    const queued = Array.from({ length: 51 }, () => ({ visit_start: NOW, visit_end: NOW }));
    const request = new Request("http://localhost/api/v1/camera/narrative/live-status", {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify(heartbeat({ queued })),
    });
    expect((await POST(request)).status).toBe(400);
  });

  it("accepts a correctly authenticated, valid heartbeat and it is then readable via GET, online", async () => {
    const postRequest = new Request("http://localhost/api/v1/camera/narrative/live-status", {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify(heartbeat({
        current: { visit_start: "2026-09-27T01:00:00.000Z", visit_end: "2026-09-27T01:02:00.000Z", started_at: NOW },
        queued: [{ visit_start: "2026-09-27T01:03:00.000Z", visit_end: "2026-09-27T01:04:00.000Z" }],
        backlog: 1,
      })),
    });
    expect((await POST(postRequest)).status).toBe(200);

    const getResponse = await getLiveStatus(new Request("http://localhost/api/v1/camera/narrative/live-status?object_id=2"));
    expect(getResponse.status).toBe(200);
    const body = await getResponse.json();
    expect(body.online).toBe(true);
    expect(body.status).toMatchObject({ server: "ready", backlog: 1 });
    expect(body.status.current).toMatchObject({ visit_start: "2026-09-27T01:00:00.000Z" });
  });

  it("stores and returns the description speed `.11` reports", async () => {
    // The shape live_narrator.build_live_status_body sends once a chunk is described.
    const speed = { backend: "cloud", realtime_x: 4.2 };
    const postRequest = new Request("http://localhost/api/v1/camera/narrative/live-status", {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify(heartbeat({ speed })),
    });
    expect((await POST(postRequest)).status).toBe(200);
    const body = await (await getLiveStatus(new Request("http://localhost/api/v1/camera/narrative/live-status?object_id=2"))).json();
    expect(body.status.speed).toEqual(speed);
  });

  it("rejects a speed from an unknown backend or carrying extra fields", async () => {
    for (const speed of [{ backend: "gpu-farm", realtime_x: 1 }, { backend: "cloud", realtime_x: 1, model: "x" }, { backend: "local", realtime_x: -1 }]) {
      const request = new Request("http://localhost/api/v1/camera/narrative/live-status", {
        method: "POST",
        headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
        body: JSON.stringify(heartbeat({ speed })),
      });
      expect((await POST(request)).status).toBe(400);
    }
  });

  it("upserts rather than accumulating rows for repeated heartbeats", async () => {
    for (let index = 0; index < 3; index += 1) {
      const request = new Request("http://localhost/api/v1/camera/narrative/live-status", {
        method: "POST",
        headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
        body: JSON.stringify(heartbeat({ backlog: index })),
      });
      expect((await POST(request)).status).toBe(200);
    }
    const body = await (await getLiveStatus(new Request("http://localhost/api/v1/camera/narrative/live-status?object_id=2"))).json();
    expect(body.status.backlog).toBe(2);
  });
});

describe("GET /api/v1/camera/narrative/live-status", () => {
  it("returns status: null, online: false before any heartbeat exists", async () => {
    const response = await getLiveStatus(new Request("http://localhost/api/v1/camera/narrative/live-status?object_id=2"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ status: null, online: false });
  });

  it("reports online: false once the heartbeat is older than 45s, even though `server` still says ready", async () => {
    const staleAt = new Date(Date.now() - 46_000).toISOString();
    const postRequest = new Request("http://localhost/api/v1/camera/narrative/live-status", {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify(heartbeat({ updated_at: staleAt })),
    });
    expect((await POST(postRequest)).status).toBe(200);

    // Backdate received_at in real SQLite past the 45s freshness window (zero fake timers).
    const db = createDatabase(process.env.DASHBOARD_DB_PATH!);
    try {
      db.prepare("UPDATE camera_narrative_live_status SET received_at = ? WHERE object_id = 2").run(staleAt);
    } finally {
      db.close();
    }

    const body = await (await getLiveStatus(new Request("http://localhost/api/v1/camera/narrative/live-status?object_id=2"))).json();
    expect(body.online).toBe(false);
    // The stale row's own claim is still readable -- `online` is the only
    // thing that changes, never the stored payload itself.
    expect(body.status).toMatchObject({ server: "ready" });
  });

  it("reports online: false when the heartbeat itself says the server is not ready, even if fresh", async () => {
    const postRequest = new Request("http://localhost/api/v1/camera/narrative/live-status", {
      method: "POST",
      headers: { Authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify(heartbeat({ server: "restarting" })),
    });
    expect((await POST(postRequest)).status).toBe(200);
    const body = await (await getLiveStatus(new Request("http://localhost/api/v1/camera/narrative/live-status?object_id=2"))).json();
    expect(body.online).toBe(false);
  });

  it("requires camera access through the route export (401 without an approved device)", async () => {
    const response = await GET(new Request("http://localhost/api/v1/camera/narrative/live-status?object_id=2"));
    expect(response.status).toBe(401);
  });
});
