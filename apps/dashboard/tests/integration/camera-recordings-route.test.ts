import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { cameraRecordingTimelineSchema } from "@/contracts/camera-recordings";
import { dotNetTicksFromUnixMillis } from "@/domain/camera/dotnet-ticks";
// Targets the serve* function rather than GET: GET now sits behind
// requireCameraAccess (PLAN_CAMERA §7.3) and would answer 401 to every
// request here. The guard itself is proved in
// tests/integration/server-boundaries.test.ts -- these tests are about the
// timeline behaviour, and neither of the two needs a bypass to be provable.
import { serveCameraRecordings } from "@/app/api/v1/camera/recordings/route";
import { requestId } from "@/server/observability/request-id";

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };

// getServerEnvironment() requires the full app env schema, not just the
// camera-specific vars this route touches (server/env.ts has one shared
// schema for the whole app) -- matches the pattern in
// tests/integration/v2-route-handlers.test.ts's configureRealRouteStorage().
beforeEach(() => {
  process.env.DASHBOARD_DB_PATH = ":memory:";
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
});

afterEach(async () => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

async function seedFixtureDatabase(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "camera-recordings-route-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "fileDB.db3");
  const database = new Database(path);
  database.exec(`CREATE TABLE AgentFile (Filename TEXT, CreatedDateTicksUTC INTEGER, DurationSeconds INTEGER, ObjectId INTEGER, ObjectTypeId INTEGER, ContainsAlert INTEGER, ContainsAIAlert INTEGER)`);
  database.defaultSafeIntegers(true);
  database.prepare(`INSERT INTO AgentFile (Filename, CreatedDateTicksUTC, DurationSeconds, ObjectId, ObjectTypeId, ContainsAlert, ContainsAIAlert) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run("seg.mkv", dotNetTicksFromUnixMillis(RANGE_START), 300n, 2n, 2n, 0n, 0n);
  database.close();
  return path;
}

const RANGE_START = Date.UTC(2026, 8, 6, 0, 0, 0);
const RANGE_END = RANGE_START + 60 * 60_000;

describe("GET /api/v1/camera/recordings", () => {
  it("returns only recorded dates for a month, without exposing segment paths", async () => {
    process.env.AGENT_DVR_FILEDB_PATH = await seedFixtureDatabase();
    const end = RANGE_START + 31 * 24 * 3600_000;
    const response = await serveCameraRecordings(new Request(`http://localhost/api/v1/camera/recordings?view=days&start=${new Date(RANGE_START).toISOString()}&end=${new Date(end).toISOString()}`), requestId());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ object_id: 2, dates: ["2026-09-06"] });
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("keeps the seven-day timeline limit and bounds date availability to one month", async () => {
    for (const [view, days] of [["timeline", 8], ["days", 32]] as const) {
      const response = await serveCameraRecordings(new Request(`http://localhost/api/v1/camera/recordings?view=${view}&start=${new Date(RANGE_START).toISOString()}&end=${new Date(RANGE_START + days * 24 * 3600_000).toISOString()}`), requestId());
      expect(response.status).toBe(400);
    }
  });

  it("returns a contract-valid timeline for a real fileDB.db3-shaped fixture", async () => {
    process.env.AGENT_DVR_FILEDB_PATH = await seedFixtureDatabase();
    const request = new Request(`http://localhost/api/v1/camera/recordings?object_id=2&start=${new Date(RANGE_START).toISOString()}&end=${new Date(RANGE_END).toISOString()}`);
    const response = await serveCameraRecordings(request, requestId());
    expect(response.status).toBe(200);
    const body = await response.json();
    const parsed = cameraRecordingTimelineSchema.parse(body);
    expect(parsed.object_id).toBe(2);
    expect(parsed.segments).toHaveLength(1);
    expect(parsed.gaps.length).toBeGreaterThan(0); // 55 of the 60 requested minutes have no recording
  });

  it("rejects a request missing the required start/end params", async () => {
    process.env.AGENT_DVR_FILEDB_PATH = await seedFixtureDatabase();
    const request = new Request("http://localhost/api/v1/camera/recordings?object_id=2");
    const response = await serveCameraRecordings(request, requestId());
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.code).toBe("validation_error");
  });

  it("rejects an inverted time range", async () => {
    process.env.AGENT_DVR_FILEDB_PATH = await seedFixtureDatabase();
    const request = new Request(`http://localhost/api/v1/camera/recordings?start=${new Date(RANGE_END).toISOString()}&end=${new Date(RANGE_START).toISOString()}`);
    const response = await serveCameraRecordings(request, requestId());
    expect(response.status).toBe(400);
  });

  it("returns a clean 503 (not a crash) when the recording index isn't configured", async () => {
    delete process.env.AGENT_DVR_FILEDB_PATH;
    const request = new Request(`http://localhost/api/v1/camera/recordings?start=${new Date(RANGE_START).toISOString()}&end=${new Date(RANGE_END).toISOString()}`);
    const response = await serveCameraRecordings(request, requestId());
    expect(response.status).toBe(503);
  });

  it("returns a clean 503 when the configured path does not exist, instead of throwing", async () => {
    process.env.AGENT_DVR_FILEDB_PATH = join(tmpdir(), "definitely-does-not-exist-fileDB.db3");
    const request = new Request(`http://localhost/api/v1/camera/recordings?start=${new Date(RANGE_START).toISOString()}&end=${new Date(RANGE_END).toISOString()}`);
    const response = await serveCameraRecordings(request, requestId());
    expect(response.status).toBe(503);
  });
});
