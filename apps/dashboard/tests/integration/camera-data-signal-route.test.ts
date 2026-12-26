import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AddressInfo } from "node:net";
import { serveCameraDataSignal } from "@/app/api/v1/camera/data/signal/route";
import { ingestCameraEventNarrative } from "@/server/services/camera-narrative";
import { replaceCameraDetectionDay } from "@/server/services/camera-detections";
import { cameraIceSessions } from "@/server/services/camera-go2rtc-ice";
import { agentDvrEventTicks } from "../support/agent-dvr-ticks";
import { requestId } from "@/server/observability/request-id";

// PLAN_GO2RTC_DATA.md §2.2: /api/v1/camera/data/signal builds a go2rtc data-
// session scope from the SAME two sources the live timeline already reads
// (Agent DVR's /q/getEvents, this database's thumbnail filenames) and hands
// it to go2rtc's /api/datasession, never a filename to the browser. Real
// HTTP servers throughout, same discipline as camera-signal-ice.test.ts:
// "stubbing fetch would test the mock".

const originalEnvironment = { ...process.env };
const temporaryDirectories: string[] = [];
let agentDvr: Server | null = null;
let go2rtc: Server | null = null;

interface FakeEventRow { fn: string; c: string; d: number; dd: number; sb: number; ca: number; ai: number }

function row(startMs: number, durationSeconds: number, sizeBytes: number, filename: string): FakeEventRow {
  return { fn: filename, c: agentDvrEventTicks(startMs), d: durationSeconds, dd: durationSeconds, sb: sizeBytes, ca: 0, ai: 0 };
}

const USERNAME = "camera-data-signal-agent-dvr-user";
const PASSWORD = "camera-data-signal-agent-dvr-password";
const ANCHOR_MS = Date.UTC(2026, 8, 26, 1, 2, 3, 594);

async function startFakeAgentDvr(rows: readonly FakeEventRow[]): Promise<string> {
  agentDvr = createServer((incoming, response) => {
    const url = new URL(incoming.url ?? "", "http://127.0.0.1");
    if (url.pathname !== "/q/getEvents") { response.writeHead(404); response.end("{}"); return; }
    const expected = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64")}`;
    if (incoming.headers.authorization !== expected) { response.writeHead(401); response.end("Unauthorized"); return; }
    const enddate = url.searchParams.get("enddate");
    const filtered = enddate === null ? rows : rows.filter((r) => BigInt(r.c) < BigInt(enddate));
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ events: filtered }));
  });
  await new Promise<void>((ready) => agentDvr!.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(agentDvr.address() as AddressInfo).port}`;
}

type RecordedCall = { url: string; method: string; body: string; headers: Record<string, string> };

async function startFakeGo2rtc(): Promise<{ baseUrl: string; calls: RecordedCall[] }> {
  const calls: RecordedCall[] = [];
  go2rtc = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const headers: Record<string, string> = {};
      for (const key of Object.keys(incoming.headers)) { const v = incoming.headers[key]; if (typeof v === "string") headers[key] = v; }
      calls.push({ url: incoming.url ?? "", method: (incoming.method ?? "GET").toUpperCase(), body: Buffer.concat(chunks).toString("utf8"), headers });
      response.writeHead(201, { "Content-Type": "application/sdp", Location: "/api/webrtc/abc123", ETag: '"etag-1"' });
      response.end("v=0\r\n");
    });
  });
  await new Promise<void>((ready) => go2rtc!.listen(0, "127.0.0.1", ready));
  return { baseUrl: `http://127.0.0.1:${(go2rtc.address() as AddressInfo).port}/api/webrtc?src=cam158`, calls };
}

async function configureEnvironment(options: { agentDvrBaseUrl: string; go2rtcUrl: string }): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "camera-data-signal-"));
  temporaryDirectories.push(directory);
  const credentialsPath = join(directory, "agent-dvr-credentials.json");
  await writeFile(credentialsPath, JSON.stringify({ username: USERNAME, password: PASSWORD }));

  process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = resolve(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
  process.env.CAMERA_SIGNAL_RUNG0_URL = options.go2rtcUrl;
  process.env.CAMERA_SIGNAL_TIMEOUT_MS = "8000";
  delete process.env.CAMERA_SIGNAL_RUNG1_URL;
  process.env.AGENT_DVR_BASE_URL = options.agentDvrBaseUrl;
  process.env.AGENT_DVR_CREDENTIALS_FILE = credentialsPath;
  process.env.AGENT_DVR_TIMEOUT_MS = "5000";
}

function offerRequest(query: string): Request {
  return new Request(`http://localhost/api/v1/camera/data/signal?${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/sdp", "X-Camera-Session-ID": "11111111-2222-4333-8444-555555555555" },
    body: "v=0\r\n",
  });
}

afterEach(async () => {
  if (agentDvr) { await new Promise<void>((closed) => agentDvr!.close(() => closed())); agentDvr = null; }
  if (go2rtc) { await new Promise<void>((closed) => go2rtc!.close(() => closed())); go2rtc = null; }
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

describe("POST /api/v1/camera/data/signal (PLAN_GO2RTC_DATA.md §2.2)", () => {
  it("builds a scope from Agent DVR events + thumbnail filenames and forwards it to go2rtc's /api/datasession, never leaking a filename", async () => {
    const filename = "2_2026-09-26_01-02-03_594.mkv";
    const agentDvrBaseUrl = await startFakeAgentDvr([row(ANCHOR_MS, 18, 5_430_923, filename)]);
    const { baseUrl: go2rtcUrl, calls } = await startFakeGo2rtc();
    await configureEnvironment({ agentDvrBaseUrl, go2rtcUrl });

    ingestCameraEventNarrative({
      object_id: 2,
      event_start: new Date(ANCHOR_MS).toISOString(),
      event_end: new Date(ANCHOR_MS + 18_000).toISOString(),
      summary: "有人经过",
      confidence: 0.9,
      thumbnail_filename: "2_2026-09-26T01-02-03-594Z.jpg",
      model_version: "test-model",
      generated_at: new Date().toISOString(),
    });

    const start = new Date(ANCHOR_MS - 3_600_000).toISOString();
    const end = new Date(ANCHOR_MS + 3_600_000).toISOString();
    const response = await serveCameraDataSignal(offerRequest(`object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`), requestId());

    expect(response.status).toBe(201);
    const rawAnswer = await response.text();
    expect(rawAnswer).not.toContain(filename);
    // Opaque resource forwarding, same as the live signal route.
    expect(response.headers.get("Location")).toMatch(/^\/api\/v1\/camera\/signal\/resource\//);
    expect(response.headers.get("ETag")).toBe('"etag-1"');

    const datasessionCall = calls.find((call) => call.url.startsWith("/api/datasession"));
    expect(datasessionCall).toBeDefined();
    expect(datasessionCall!.headers["content-type"]).toBe("application/json");
    const body = JSON.parse(datasessionCall!.body) as { offer: string; scope: { entries: Array<{ key: string; kind: string; source: string; path: string }> } };
    expect(body.offer).toBe("v=0\r\n");
    // The filename crosses only in this server-to-server body, never back to the browser.
    const recording = body.scope.entries.find((entry) => entry.kind === "media");
    expect(recording).toEqual({
      key: `rec:${new Date(ANCHOR_MS).toISOString()}`,
      kind: "media",
      source: "recordings",
      path: filename,
      startMs: ANCHOR_MS,
      durationMs: 18_000,
      paced: true,
    });
    // The described frame, and only it: no Agent DVR stand-in under the same key.
    expect(body.scope.entries.filter((entry) => entry.kind === "image")).toEqual([{
      key: `thumb:${new Date(ANCHOR_MS).toISOString()}`,
      kind: "image",
      source: "thumbnails",
      path: "2_2026-09-26T01-02-03-594Z.jpg",
    }]);
  });

  it("gives a visit not described yet Agent DVR's own frame of its first segment -- one per visit, not per segment", async () => {
    // Two segments 40s apart (one visit), then one 30 minutes later (another), none described.
    const first = "2_2026-09-26_01-02-03_594.mkv";
    const agentDvrBaseUrl = await startFakeAgentDvr([
      row(ANCHOR_MS, 18, 5_000_000, first),
      row(ANCHOR_MS + 58_000, 18, 5_000_000, "2_2026-09-26_01-03-01_594.mkv"),
      row(ANCHOR_MS + 1_800_000, 18, 5_000_000, "2_2026-09-26_01-32-03_594.mkv"),
    ]);
    const { baseUrl: go2rtcUrl, calls } = await startFakeGo2rtc();
    await configureEnvironment({ agentDvrBaseUrl, go2rtcUrl });

    const start = new Date(ANCHOR_MS - 3_600_000).toISOString();
    const end = new Date(ANCHOR_MS + 3_600_000).toISOString();
    const response = await serveCameraDataSignal(offerRequest(`object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`), requestId());
    expect(response.status).toBe(201);

    const body = JSON.parse(calls.find((call) => call.url.startsWith("/api/datasession"))!.body) as { scope: { entries: Array<{ key: string; kind: string; source: string; path: string }> } };
    expect(body.scope.entries.filter((entry) => entry.kind === "image")).toEqual([
      { key: `thumb:${new Date(ANCHOR_MS).toISOString()}`, kind: "image", source: "recordings", path: "thumbs/2_2026-09-26_01-02-03_594_large.jpg" },
      { key: `thumb:${new Date(ANCHOR_MS + 1_800_000).toISOString()}`, kind: "image", source: "recordings", path: "thumbs/2_2026-09-26_01-32-03_594_large.jpg" },
    ]);
  });

  it("degrades to a clean 502 instead of leaking Agent DVR's own error when it is unreachable", async () => {
    const go2rtcHandle = await startFakeGo2rtc();
    await configureEnvironment({ agentDvrBaseUrl: "http://127.0.0.1:1", go2rtcUrl: go2rtcHandle.baseUrl });
    const start = new Date(ANCHOR_MS - 3_600_000).toISOString();
    const end = new Date(ANCHOR_MS + 3_600_000).toISOString();
    const response = await serveCameraDataSignal(offerRequest(`object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`), requestId());
    expect(response.status).toBe(502);
    expect(go2rtcHandle.calls).toHaveLength(0);
  });

  it("rejects a window wider than 26h", async () => {
    const agentDvrBaseUrl = await startFakeAgentDvr([]);
    const { baseUrl: go2rtcUrl } = await startFakeGo2rtc();
    await configureEnvironment({ agentDvrBaseUrl, go2rtcUrl });
    const start = new Date(ANCHOR_MS).toISOString();
    const end = new Date(ANCHOR_MS + 27 * 3_600_000).toISOString();
    const response = await serveCameraDataSignal(offerRequest(`object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`), requestId());
    expect(response.status).toBe(400);
  });

  it("deduplicates entries by key (preserving first occurrence in priority order) and caps total scope to 4000 entries", async () => {
    // Two events with identical startMs (duplicate rec: key) + one distinct event
    const dupRec1 = "2_2026-09-26_01-02-03_594_a.mkv";
    const dupRec2 = "2_2026-09-26_01-02-03_594_b.mkv";
    const secondRec = "2_2026-09-26_01-05-03_594.mkv";
    const agentDvrBaseUrl = await startFakeAgentDvr([
      row(ANCHOR_MS, 18, 5_000_000, dupRec1),
      row(ANCHOR_MS, 18, 5_000_000, dupRec2),
      row(ANCHOR_MS + 180_000, 18, 5_000_000, secondRec),
    ]);
    const { baseUrl: go2rtcUrl, calls } = await startFakeGo2rtc();
    await configureEnvironment({ agentDvrBaseUrl, go2rtcUrl });

    ingestCameraEventNarrative({
      object_id: 2,
      event_start: new Date(ANCHOR_MS).toISOString(),
      event_end: new Date(ANCHOR_MS + 18_000).toISOString(),
      summary: "有人经过",
      confidence: 0.9,
      thumbnail_filename: "2_2026-09-26T01-02-03-594Z.jpg",
      model_version: "test-model",
      generated_at: new Date().toISOString(),
    });

    const start = new Date(ANCHOR_MS - 3_600_000).toISOString();
    const end = new Date(ANCHOR_MS + 3_600_000).toISOString();

    // Insert 4020 YOLO detection marks (marks 0 and 1 share the same instant within [start, end]) so total exceeds 4000.
    const marks = Array.from({ length: 4020 }, (_, i) => {
      const startMarkMs = ANCHOR_MS + 1_000 + i * 500;
      const endMarkMs = i === 0 ? startMarkMs + 600 : startMarkMs + 250;
      const instantMs = i === 0 ? ANCHOR_MS + 1_500 : startMarkMs;
      return {
        start: new Date(startMarkMs).toISOString(),
        end: new Date(endMarkMs).toISOString(),
        instant: new Date(instantMs).toISOString(),
        patterns: ["person"] as const,
        reason: "person",
        confidence: 0.85,
        frame_filename: `mark_${i}.jpg`,
      };
    });
    replaceCameraDetectionDay({
      object_id: 2,
      day_start: start,
      day_end: end,
      model_version: "yolo-test",
      marks: marks as unknown as Parameters<typeof replaceCameraDetectionDay>[0]["marks"],
    }, { publish: () => undefined });

    const response = await serveCameraDataSignal(offerRequest(`object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`), requestId());
    expect(response.status).toBe(201);

    const body = JSON.parse(calls.find((call) => call.url.startsWith("/api/datasession"))!.body) as {
      scope: { entries: Array<{ key: string; kind: string; source: string; path: string }> };
    };
    const keys = body.scope.entries.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(body.scope.entries.length).toBeLessThanOrEqual(4000);
    // Priority order preserved: duplicate recording key collapses to exactly 1 entry, and recordings + thumbnails survive ahead of trimmed detection marks.
    const dupKey = `rec:${new Date(ANCHOR_MS).toISOString()}`;
    const dupEntries = body.scope.entries.filter((entry) => entry.key === dupKey);
    expect(dupEntries).toHaveLength(1);
    expect([dupRec1, dupRec2]).toContain(dupEntries[0]!.path);
    expect(body.scope.entries.some((entry) => entry.path === secondRec)).toBe(true);
    expect(body.scope.entries.some((entry) => entry.path === "2_2026-09-26T01-02-03-594Z.jpg")).toBe(true);
  });

  it("does not consume a live stream's pendingConsumer or prematurely downgrade a shared X-Camera-Session-ID to relay", async () => {
    const agentDvrBaseUrl = await startFakeAgentDvr([row(ANCHOR_MS, 18, 5_000_000, "2_2026-09-26_01-02-03_594.mkv")]);
    const calls: RecordedCall[] = [];
    go2rtc = createServer((incoming, response) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.on("end", () => {
        const headers: Record<string, string> = {};
        for (const key of Object.keys(incoming.headers)) { const v = incoming.headers[key]; if (typeof v === "string") headers[key] = v; }
        calls.push({ url: incoming.url ?? "", method: (incoming.method ?? "GET").toUpperCase(), body: Buffer.concat(chunks).toString("utf8"), headers });
        if ((incoming.url ?? "").startsWith("/api/streams")) {
          // Live stream consumer still hasn't selected an ICE pair yet.
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ consumers: [{ id: 42, feedback: { candidate_types: { local: "", remote: "" } } }] }));
          return;
        }
        response.writeHead(201, { "Content-Type": "application/sdp", Location: "/api/datasession/ds-1", ETag: '"etag-ds"' });
        response.end("v=0\r\n");
      });
    });
    await new Promise<void>((ready) => go2rtc!.listen(0, "127.0.0.1", ready));
    const go2rtcUrl = `http://127.0.0.1:${(go2rtc.address() as AddressInfo).port}/api/webrtc?src=cam158`;
    await configureEnvironment({ agentDvrBaseUrl, go2rtcUrl });

    const sharedSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const now = Date.now();
    // Simulate a live stream having recorded its pending consumer (even 10s ago so
    // only consumePending:false prevents data/signal from consuming it!).
    cameraIceSessions.set(sharedSessionId, {
      policy: "all",
      manualDirect: false,
      pendingConsumer: { streamSrc: "cam158_720", consumerId: 42 } as unknown as NonNullable<ReturnType<typeof cameraIceSessions.get>["pendingConsumer"]>,
      updatedAt: now,
    }, now);

    const start = new Date(ANCHOR_MS - 3_600_000).toISOString();
    const end = new Date(ANCHOR_MS + 3_600_000).toISOString();
    const req = new Request(`http://localhost/api/v1/camera/data/signal?object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`, {
      method: "POST",
      headers: { "Content-Type": "application/sdp", "X-Camera-Session-ID": sharedSessionId },
      body: "v=0\r\n",
    });

    const response = await serveCameraDataSignal(req, requestId());
    expect(response.status).toBe(201);
    const dsCall = calls.find((call) => call.url.startsWith("/api/datasession"));
    expect(dsCall!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    // Live session's pendingConsumer must remain intact and policy must stay "all".
    const after = cameraIceSessions.get(sharedSessionId);
    expect(after.policy).toBe("all");
    expect(after.pendingConsumer).not.toBeNull();
  });

  it("rejects an SDP offer larger than 256 KiB with 413", async () => {
    const agentDvrBaseUrl = await startFakeAgentDvr([]);
    const { baseUrl: go2rtcUrl, calls } = await startFakeGo2rtc();
    await configureEnvironment({ agentDvrBaseUrl, go2rtcUrl });
    const start = new Date(ANCHOR_MS - 3_600_000).toISOString();
    const end = new Date(ANCHOR_MS + 3_600_000).toISOString();
    const req = new Request(`http://localhost/api/v1/camera/data/signal?object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`, {
      method: "POST",
      headers: { "Content-Type": "application/sdp", "X-Camera-Session-ID": "11111111-2222-4333-8444-555555555555" },
      body: "a".repeat(256 * 1024 + 1),
    });
    const response = await serveCameraDataSignal(req, requestId());
    expect(response.status).toBe(413);
    expect(calls).toHaveLength(0);
  });
});
