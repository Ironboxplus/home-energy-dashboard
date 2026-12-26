import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { AgentDvrClient, AgentDvrUnavailableError } from "@/server/agent-dvr/client";

// PLAN_CAM_NEXT.md WP-5 (team-lead review, 2026-09-11): AgentDvrClient.getObjects's
// whitelist guarantee, exercised deterministically against a REAL node:http
// server (no mocks) shaped exactly like the real `.11` response measured
// 2026-09-11 -- see AgentDvrObjectStatus's own doc comment for the full real
// payload. tests/live/agent-dvr-client-live.test.ts proves this against the
// actual device; this file proves the whitelist survives even if a future
// Agent DVR build ever adds an `fn`/`filename` field to this endpoint's
// `data` object (it does not today, but §1's "fn never crosses this
// dashboard's public wire contract" is a standing discipline, not a
// one-time check against today's shape).

let server: Server | null = null;

afterEach(async () => {
  if (server) {
    await new Promise<void>((closed) => server!.close(() => closed()));
    server = null;
  }
});

/** A real device object, shaped exactly like the real `.11` capture, plus decoy fields (`fn`, `filename`, `name`, `directory`) this client must never surface. */
function realShapedBody(overrides: Partial<{ connected: boolean; online: boolean; recording: boolean; detected: boolean; width: number; height: number }> = {}) {
  return {
    settings: { canUpdate: true, isArmed: true },
    directories: [{ ID: 0, dir: "D:\\cctv\\AgentDVR\\Media\\" }],
    locations: [],
    alertGroups: [],
    objectList: [
      {
        name: "东院子",
        id: 2,
        typeID: 2,
        directory: "ICGTZ",
        function: "Modect",
        // Decoys: neither of these exists on the real endpoint today, but if
        // a future build ever added one, toObjectStatus must still never
        // read it -- it only reads the six named fields below.
        fn: "2_2026-09-10_16-27-52_636.mkv",
        filename: "2_2026-09-10_16-27-52_636.mkv",
        data: {
          online: true,
          recording: false,
          width: 2560,
          height: 1440,
          connected: true,
          detected: false,
          // Real fields this endpoint genuinely returns that are NOT on the
          // whitelist -- must not leak into AgentDvrObjectStatus either.
          name: "东院子",
          ptzid: -5,
          alertsActive: true,
          mjpegStreamWidth: 1920,
          mjpegStreamHeight: 1080,
          fn: "decoy-inside-data.mkv",
          ...overrides,
        },
      },
      { name: "东院子 mic", id: 1, typeID: 1, directory: "URCYH", data: { online: true, recording: false, width: -1, height: -1, connected: true, detected: false } },
    ],
    profiles: [],
    layouts: [],
  };
}

async function startAgentDvrUpstream(respond: (path: string) => { status: number; body: unknown }): Promise<{ baseUrl: string }> {
  server = createServer((incoming, response) => {
    const requestUrl = new URL(incoming.url ?? "/", "http://127.0.0.1");
    const { status, body } = respond(requestUrl.pathname);
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((ready) => server!.listen(0, "127.0.0.1", ready));
  const port = (server!.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}/` };
}

describe("AgentDvrClient.getObjects", () => {
  it("returns ONLY the six whitelisted fields -- fn/filename/name/directory/ptzid/mjpegStreamWidth never leak, even though the real response carries them", async () => {
    const { baseUrl } = await startAgentDvrUpstream(() => ({ status: 200, body: realShapedBody() }));
    const client = new AgentDvrClient(baseUrl, { username: "u", password: "p" }, 2_000);
    const status = await client.getObjects(2, 2);
    expect(status).toEqual({ connected: true, online: true, recording: false, detected: false, width: 2560, height: 1440 });
    expect(Object.keys(status!).sort()).toEqual(["connected", "detected", "height", "online", "recording", "width"]);
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain("fn");
    expect(serialized).not.toContain("filename");
    expect(serialized).not.toContain("东院子");
    expect(serialized).not.toContain("ptzid");
  });

  it("returns null for an objectId/objectTypeId that is not in objectList -- the microphone (id 1, typeID 1) is not read as the camera", async () => {
    const { baseUrl } = await startAgentDvrUpstream(() => ({ status: 200, body: realShapedBody() }));
    const client = new AgentDvrClient(baseUrl, { username: "u", password: "p" }, 2_000);
    expect(await client.getObjects(1, 2)).toBeNull();
    expect(await client.getObjects(2, 1)).toBeNull();
    expect(await client.getObjects(999, 999)).toBeNull();
  });

  it("returns null (not a throw) when the matched entry's data object is missing a whitelisted field -- 取不到当 unknown, not a fabricated status", async () => {
    const body = realShapedBody();
    delete (body.objectList[0]!.data as Record<string, unknown>).width;
    const { baseUrl } = await startAgentDvrUpstream(() => ({ status: 200, body }));
    const client = new AgentDvrClient(baseUrl, { username: "u", password: "p" }, 2_000);
    expect(await client.getObjects(2, 2)).toBeNull();
  });

  it("throws AgentDvrUnavailableError on a real non-2xx response", async () => {
    const { baseUrl } = await startAgentDvrUpstream(() => ({ status: 503, body: { error: "unavailable" } }));
    const client = new AgentDvrClient(baseUrl, { username: "u", password: "p" }, 2_000);
    await expect(client.getObjects(2, 2)).rejects.toBeInstanceOf(AgentDvrUnavailableError);
  });

  it("throws AgentDvrUnavailableError when the response has no objectList array at all", async () => {
    const { baseUrl } = await startAgentDvrUpstream(() => ({ status: 200, body: { settings: {} } }));
    const client = new AgentDvrClient(baseUrl, { username: "u", password: "p" }, 2_000);
    await expect(client.getObjects(2, 2)).rejects.toBeInstanceOf(AgentDvrUnavailableError);
  });

  it("degraded (real, reachable, but disconnected) reading round-trips honestly: connected/online can be real measured false, not coerced to unknown", async () => {
    const { baseUrl } = await startAgentDvrUpstream(() => ({ status: 200, body: realShapedBody({ connected: false, online: false }) }));
    const client = new AgentDvrClient(baseUrl, { username: "u", password: "p" }, 2_000);
    const status = await client.getObjects(2, 2);
    expect(status).toEqual({ connected: false, online: false, recording: false, detected: false, width: 2560, height: 1440 });
  });
});
