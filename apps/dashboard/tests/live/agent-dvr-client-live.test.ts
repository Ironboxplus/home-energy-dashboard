import { describe, expect, it } from "vitest";
import process from "node:process";
import { getServerEnvironment, readAgentDvrCredentials } from "@/server/env";
import { AgentDvrClient, AgentDvrUnavailableError } from "@/server/agent-dvr/client";
import { readJpegDimensions } from "../support/jpeg-dimensions";

process.loadEnvFile(".env.local");

// Mirrors tests/live/home-assistant-live.test.ts and
// home-assistant-client-errors.test.ts's shape: this dashboard depends on two
// real LAN upstreams (HA, Agent DVR), and "mocks forbidden" applies equally
// to both -- these tests hit the actual `.11` device, not a stand-in server.
describe("live Agent DVR client", () => {
  it("fetches a real JPEG snapshot from the actual camera object, at the requested size and aspect ratio", async () => {
    if (!process.env.AGENT_DVR_BASE_URL || !process.env.AGENT_DVR_CREDENTIALS_FILE) {
      throw new Error("Live Agent DVR tests require AGENT_DVR_BASE_URL and AGENT_DVR_CREDENTIALS_FILE. Set AGENT_DVR_CREDENTIALS_FILE to the approved read-only secret file; never place the password in an environment value or repository file.");
    }
    const environment = getServerEnvironment();
    const client = new AgentDvrClient(environment.AGENT_DVR_BASE_URL!, readAgentDvrCredentials(environment), environment.AGENT_DVR_TIMEOUT_MS);
    // PLAN_GO2RTC.md §7.3.1: this is the exact box camera-snapshot.ts's own
    // COVER_SNAPSHOT_SIZE requests in production. Requesting it here too,
    // rather than the bare `getSnapshot(2)` the two tests below still use,
    // is what turns this test into the assertion that would have caught the
    // original defect years ago -- a bare grab.jpg measured 320x240 (a
    // squashed 4:3 crop of the camera's real 2560x1440 16:9), and neither a
    // byte-count check nor an SOI-marker check can tell a correctly-shaped
    // frame from a squashed one. Only reading the real SOF segment can.
    const snapshot = await client.getSnapshot(2, { width: 1280, height: 720 });
    expect(snapshot.contentType).toContain("image/jpeg");
    // A real JPEG starts with the SOI marker (0xFFD8); this is the cheapest
    // possible proof that Agent DVR handed back an actual decoded frame and
    // not, say, an HTML error page served with a misleading content-type.
    expect(snapshot.bytes[0]).toBe(0xff);
    expect(snapshot.bytes[1]).toBe(0xd8);
    expect(readJpegDimensions(snapshot.bytes)).toEqual({ width: 1280, height: 720 });
    // Measured ~100 KB for this exact box (PLAN_GO2RTC.md §7.3.1); a floor
    // well below that catches a regression back to some other, much smaller
    // box without being so tight that ordinary JPEG encoder variance fails it.
    expect(snapshot.bytes.byteLength).toBeGreaterThan(50_000);
  });

  it("rejects wrong credentials against the real server instead of silently returning a picture", async () => {
    if (!process.env.AGENT_DVR_BASE_URL) throw new Error("AGENT_DVR_BASE_URL is required for this live test.");
    const environment = getServerEnvironment();
    const client = new AgentDvrClient(environment.AGENT_DVR_BASE_URL!, { username: "not-a-real-user", password: "not-a-real-password" }, environment.AGENT_DVR_TIMEOUT_MS);
    await expect(client.getSnapshot(2)).rejects.toBeInstanceOf(AgentDvrUnavailableError);
  });

  it("reads the real camera object's live status from /q/getObjects -- PLAN_CAM_NEXT.md WP-5's 后端视频状态 node, team-lead review 2026-09-11", async () => {
    if (!process.env.AGENT_DVR_BASE_URL || !process.env.AGENT_DVR_CREDENTIALS_FILE) {
      throw new Error("Live Agent DVR tests require AGENT_DVR_BASE_URL and AGENT_DVR_CREDENTIALS_FILE.");
    }
    const environment = getServerEnvironment();
    const client = new AgentDvrClient(environment.AGENT_DVR_BASE_URL!, readAgentDvrCredentials(environment), environment.AGENT_DVR_TIMEOUT_MS);
    // objectId 2 / objectTypeId 2 -- the same camera object id every other
    // Agent DVR call in this codebase hardcodes (camera-snapshot.ts's
    // CAMERA_OBJECT_ID, camera-recording-timeline.ts's CAMERA_OBJECT_TYPE_ID);
    // id 1 is the paired microphone device (typeID 1), not this camera.
    const status = await client.getObjects(2, 2);
    expect(status).not.toBeNull();
    // The real device's own reported resolution (measured 2026-09-11:
    // 2560x1440, matching PLAN_CAMERA.md's documented native camera
    // resolution) -- not a guess, and distinct from the SEPARATE
    // mjpegStreamWidth/Height (1920x1080) this endpoint also reports but
    // this type deliberately never reads (see AgentDvrObjectStatus's own doc
    // comment for why only these six fields are read).
    expect(status!.width).toBe(2560);
    expect(status!.height).toBe(1440);
    expect(typeof status!.connected).toBe("boolean");
    expect(typeof status!.online).toBe("boolean");
    expect(typeof status!.recording).toBe("boolean");
    expect(typeof status!.detected).toBe("boolean");
  });

  it("returns null (not a throw) for an object id that does not exist on this device", async () => {
    if (!process.env.AGENT_DVR_BASE_URL || !process.env.AGENT_DVR_CREDENTIALS_FILE) {
      throw new Error("Live Agent DVR tests require AGENT_DVR_BASE_URL and AGENT_DVR_CREDENTIALS_FILE.");
    }
    const environment = getServerEnvironment();
    const client = new AgentDvrClient(environment.AGENT_DVR_BASE_URL!, readAgentDvrCredentials(environment), environment.AGENT_DVR_TIMEOUT_MS);
    const status = await client.getObjects(999, 2);
    expect(status).toBeNull();
  });

  it("normalizes a real refused TCP connection without exposing the credential or transport detail", async () => {
    if (!process.env.AGENT_DVR_BASE_URL || !process.env.AGENT_DVR_CREDENTIALS_FILE) {
      throw new Error("AGENT_DVR_BASE_URL and AGENT_DVR_CREDENTIALS_FILE are required for this live test.");
    }
    const environment = getServerEnvironment();
    const unavailableBaseUrl = new URL(environment.AGENT_DVR_BASE_URL!);
    unavailableBaseUrl.port = "1";
    const client = new AgentDvrClient(unavailableBaseUrl.toString(), readAgentDvrCredentials(environment), 500);
    await expect(client.getSnapshot(2)).rejects.toMatchObject({
      name: "AgentDvrUnavailableError",
      message: "Agent DVR did not respond before the configured timeout",
    });
  });
});
