import { afterEach, beforeEach, describe, expect, it } from "vitest";
import process from "node:process";
import { join, resolve } from "node:path";
// Targets serveCameraSnapshot rather than GET: GET now sits behind
// requireCameraAccess (PLAN_CAMERA §7.3). What these tests prove -- that a
// real frame comes back from the real device and that .11's address never
// appears in the body -- is unrelated to who is allowed to ask.
import { serveCameraSnapshot } from "@/app/api/v1/camera/snapshot/route";
import { requestId } from "@/server/observability/request-id";
import { readJpegDimensions } from "../support/jpeg-dimensions";

process.loadEnvFile(".env.local");

const originalEnvironment = { ...process.env };

// getServerEnvironment() needs the whole app env schema, not just the
// camera-specific vars -- same pattern as
// tests/integration/camera-recordings-route.test.ts's beforeEach.
beforeEach(() => {
  process.env.DASHBOARD_DB_PATH = ":memory:";
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
});

describe("GET /api/v1/camera/snapshot (live)", () => {
  it("proxies a real JPEG frame from the actual .11 device without exposing its address or credentials, at the fixed 1280x720 the cover actually renders", async () => {
    if (!process.env.AGENT_DVR_BASE_URL || !process.env.AGENT_DVR_CREDENTIALS_FILE) {
      throw new Error("Live Agent DVR tests require AGENT_DVR_BASE_URL and AGENT_DVR_CREDENTIALS_FILE.");
    }
    const response = await serveCameraSnapshot(requestId());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("image/jpeg");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);
    const bodyText = Buffer.from(bytes.slice(0, Math.min(bytes.length, 4_000))).toString("latin1");
    expect(bodyText).not.toContain("10.10.10.11");
    // PLAN_GO2RTC.md §7.3.1: proves the fix at the actual production entry
    // point, not just at AgentDvrClient in isolation -- this is
    // camera-snapshot.ts's own COVER_SNAPSHOT_SIZE reaching a real response
    // body, the exact 16:9 box camera-snapshot-cover.tsx's aspect-video
    // container needs to render with zero cropping. Before this fix, this
    // same call served a squashed 320x240 4:3 frame.
    expect(readJpegDimensions(bytes)).toEqual({ width: 1280, height: 720 });
  });

  it("returns a clean 503 (not a crash) when Agent DVR is not configured", async () => {
    delete process.env.AGENT_DVR_BASE_URL;
    delete process.env.AGENT_DVR_CREDENTIALS_FILE;
    const response = await serveCameraSnapshot(requestId());
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.error.code).toBe("internal_error");
  });

  it("returns a clean 503 (not a crash) when the real device rejects the configured credentials", async () => {
    if (!process.env.AGENT_DVR_BASE_URL) throw new Error("AGENT_DVR_BASE_URL is required for this live test.");
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const directory = await mkdtemp(join(tmpdir(), "agent-dvr-bad-creds-"));
    const badCredentialsPath = join(directory, "bad-creds.json");
    await writeFile(badCredentialsPath, JSON.stringify({ username: "not-a-real-user", password: "not-a-real-password" }));
    process.env.AGENT_DVR_CREDENTIALS_FILE = badCredentialsPath;
    const response = await serveCameraSnapshot(requestId());
    expect(response.status).toBe(503);
    await import("node:fs/promises").then((fs) => fs.rm(directory, { recursive: true, force: true }).catch(() => undefined));
  });
});
