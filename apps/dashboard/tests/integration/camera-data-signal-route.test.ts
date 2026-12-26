import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AddressInfo } from "node:net";
import { serveCameraDataSignal } from "@/app/api/v1/camera/data/signal/route";
import { ingestCameraEventNarrative } from "@/server/services/camera-narrative";
import { replaceCameraDetectionDay } from "@/server/services/camera-detections";
import { cameraIceSessions } from "@/server/services/camera-go2rtc-ice";
import { agentDvrEventTicks } from "../support/agent-dvr-ticks";
import { requestId } from "@/server/observability/request-id";
import {
  createValidDataOfferSdp,
  generateRealTestJpg,
  generateRealTestMp4,
  startGo2rtcObservingProxy,
  startRealGo2rtc,
  type Go2rtcObservingProxy,
  type RealGo2rtcHandle,
} from "./support/real-go2rtc";

// PLAN_GO2RTC_DATA.md §2.2: /api/v1/camera/data/signal builds a go2rtc data-
// session scope from Agent DVR events + SQLite thumbnails and forwards it to
// a REAL compiled go2rtc /api/datasession endpoint (observed via transparent
// HTTP proxy), never leaking filenames to the browser.

const originalEnvironment = { ...process.env };
const temporaryDirectories: string[] = [];
let agentDvr: Server | null = null;
let mediaRootDir = "";
let go2rtc: RealGo2rtcHandle;
let proxy: Go2rtcObservingProxy;

interface AgentDvrTestEventRow {
  fn: string;
  c: string;
  d: number;
  dd: number;
  sb: number;
  ca: number;
  ai: number;
}

function row(startMs: number, durationSeconds: number, sizeBytes: number, filename: string): AgentDvrTestEventRow {
  return { fn: filename, c: agentDvrEventTicks(startMs), d: durationSeconds, dd: durationSeconds, sb: sizeBytes, ca: 0, ai: 0 };
}

const USERNAME = "camera-data-signal-agent-dvr-user";
const PASSWORD = "camera-data-signal-agent-dvr-password";
const ANCHOR_MS = Date.UTC(2026, 8, 26, 1, 2, 3, 594);

beforeAll(async () => {
  mediaRootDir = await mkdtemp(join(tmpdir(), "camera-data-signal-media-"));
  const recordingsDir = join(mediaRootDir, "recordings");
  const thumbnailsDir = join(mediaRootDir, "thumbnails");
  await mkdir(join(recordingsDir, "thumbs"), { recursive: true });
  await mkdir(thumbnailsDir, { recursive: true });

  await generateRealTestMp4(join(recordingsDir, "2_2026-09-26_01-02-03_594.mkv"), 2);
  await generateRealTestJpg(join(thumbnailsDir, "2_2026-09-26T01-02-03-594Z.jpg"));
  await generateRealTestJpg(join(recordingsDir, "thumbs", "2_2026-09-26_01-02-03_594_large.jpg"));

  go2rtc = await startRealGo2rtc({
    withMediaFeed: false,
    withDatasession: { recordingsDir, thumbnailsDir, maxSessions: 8 },
  });
  proxy = await startGo2rtcObservingProxy(go2rtc.apiUrl);
}, 30_000);

afterAll(async () => {
  if (proxy) await proxy.close();
  if (go2rtc) await go2rtc.stop();
  if (mediaRootDir) await rm(mediaRootDir, { recursive: true, force: true }).catch(() => undefined);
});

async function startTestAgentDvrServer(rows: readonly AgentDvrTestEventRow[]): Promise<string> {
  agentDvr = createServer((incoming, response) => {
    const url = new URL(incoming.url ?? "", "http://127.0.0.1");
    if (url.pathname !== "/q/getEvents") {
      response.writeHead(404);
      response.end("{}");
      return;
    }
    const expected = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64")}`;
    if (incoming.headers.authorization !== expected) {
      response.writeHead(401);
      response.end("Unauthorized");
      return;
    }
    const enddate = url.searchParams.get("enddate");
    const filtered = enddate === null ? rows : rows.filter((r) => BigInt(r.c) < BigInt(enddate));
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ events: filtered }));
  });
  await new Promise<void>((ready) => agentDvr!.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(agentDvr.address() as AddressInfo).port}`;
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
  process.env.CAMERA_SIGNAL_TIMEOUT_MS = "10000";
  delete process.env.CAMERA_SIGNAL_RUNG1_URL;
  delete process.env.CAMERA_TURN_URLS;
  process.env.AGENT_DVR_BASE_URL = options.agentDvrBaseUrl;
  process.env.AGENT_DVR_CREDENTIALS_FILE = credentialsPath;
  process.env.AGENT_DVR_TIMEOUT_MS = "5000";
}

function offerRequest(
  query: string,
  options: { sessionId?: string; generation?: string; body?: string; signal?: AbortSignal } = {},
): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/sdp",
    "X-Camera-Session-ID": options.sessionId ?? "11111111-2222-4333-8444-555555555555",
  };
  if (options.generation) headers["X-Camera-Peer-Generation"] = options.generation;
  return new Request(`http://localhost/api/v1/camera/data/signal?${query}`, {
    method: "POST",
    headers,
    body: options.body ?? createValidDataOfferSdp(),
    signal: options.signal,
  });
}

afterEach(async () => {
  const locations = proxy.calls
    .map((call) => call.responseHeaders.location)
    .filter((loc): loc is string => typeof loc === "string" && loc.length > 0);
  await Promise.all(locations.map((loc) => go2rtc.deleteResource(loc).catch(() => undefined)));
  proxy.reset();
  if (agentDvr) {
    await new Promise<void>((closed) => agentDvr!.close(() => closed()));
    agentDvr = null;
  }
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

describe("POST /api/v1/camera/data/signal against real go2rtc /api/datasession", () => {
  it("builds a scope from Agent DVR events + thumbnail filenames and negotiates a real SCTP answer without leaking filenames", async () => {
    const filename = "2_2026-09-26_01-02-03_594.mkv";
    const agentDvrBaseUrl = await startTestAgentDvrServer([row(ANCHOR_MS, 18, 5_430_923, filename)]);
    await configureEnvironment({ agentDvrBaseUrl, go2rtcUrl: `${proxy.baseUrl}/api/webrtc?src=cam158` });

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
    const offerSdp = createValidDataOfferSdp();
    const response = await serveCameraDataSignal(
      offerRequest(`object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`, {
        generation: "1",
        body: offerSdp,
      }),
      requestId(),
    );

    expect(response.status).toBe(201);
    const rawAnswer = await response.text();
    expect(rawAnswer).toContain("m=application");
    expect(rawAnswer).not.toContain(filename);
    expect(response.headers.get("Location")).toMatch(/^\/api\/v1\/camera\/signal\/resource\//);
    expect(response.headers.get("ETag")).toMatch(/^".+"$/);

    const datasessionCall = proxy.calls.find((call) => call.url.startsWith("/api/datasession"));
    expect(datasessionCall).toBeDefined();
    expect(datasessionCall!.headers["content-type"]).toBe("application/json");
    expect(datasessionCall!.headers["x-go2rtc-session-id"]).toBe("data:11111111-2222-4333-8444-555555555555");
    expect(datasessionCall!.headers["x-go2rtc-peer-generation"]).toBe("1");

    const body = JSON.parse(datasessionCall!.body) as {
      offer: string;
      scope: { entries: Array<{ key: string; kind: string; source: string; path: string }> };
    };
    expect(body.offer).toBe(offerSdp);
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
    expect(body.scope.entries.filter((entry) => entry.kind === "image")).toEqual([
      {
        key: `thumb:${new Date(ANCHOR_MS).toISOString()}`,
        kind: "image",
        source: "thumbnails",
        path: "2_2026-09-26T01-02-03-594Z.jpg",
      },
    ]);
  });

  it("gives a visit not described yet Agent DVR's own frame of its first segment -- one per visit, not per segment", async () => {
    const first = "2_2026-09-26_01-02-03_594.mkv";
    const agentDvrBaseUrl = await startTestAgentDvrServer([
      row(ANCHOR_MS, 18, 5_000_000, first),
      row(ANCHOR_MS + 58_000, 18, 5_000_000, "2_2026-09-26_01-03-01_594.mkv"),
      row(ANCHOR_MS + 1_800_000, 18, 5_000_000, "2_2026-09-26_01-32-03_594.mkv"),
    ]);
    await configureEnvironment({ agentDvrBaseUrl, go2rtcUrl: `${proxy.baseUrl}/api/webrtc?src=cam158` });

    const start = new Date(ANCHOR_MS - 3_600_000).toISOString();
    const end = new Date(ANCHOR_MS + 3_600_000).toISOString();
    const response = await serveCameraDataSignal(
      offerRequest(`object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`),
      requestId(),
    );
    expect(response.status).toBe(201);

    const body = JSON.parse(proxy.calls.find((call) => call.url.startsWith("/api/datasession"))!.body) as {
      scope: { entries: Array<{ key: string; kind: string; source: string; path: string }> };
    };
    expect(body.scope.entries.filter((entry) => entry.kind === "image")).toEqual([
      { key: `thumb:${new Date(ANCHOR_MS).toISOString()}`, kind: "image", source: "recordings", path: "thumbs/2_2026-09-26_01-02-03_594_large.jpg" },
      { key: `thumb:${new Date(ANCHOR_MS + 1_800_000).toISOString()}`, kind: "image", source: "recordings", path: "thumbs/2_2026-09-26_01-32-03_594_large.jpg" },
    ]);
  });

  it("degrades to a clean 502 instead of leaking Agent DVR's own error when it is unreachable", async () => {
    await configureEnvironment({ agentDvrBaseUrl: "http://127.0.0.1:1", go2rtcUrl: `${proxy.baseUrl}/api/webrtc?src=cam158` });
    const start = new Date(ANCHOR_MS - 3_600_000).toISOString();
    const end = new Date(ANCHOR_MS + 3_600_000).toISOString();
    const response = await serveCameraDataSignal(
      offerRequest(`object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`),
      requestId(),
    );
    expect(response.status).toBe(502);
    expect(proxy.calls).toHaveLength(0);
  });

  it("rejects a window wider than 26h", async () => {
    const agentDvrBaseUrl = await startTestAgentDvrServer([]);
    await configureEnvironment({ agentDvrBaseUrl, go2rtcUrl: `${proxy.baseUrl}/api/webrtc?src=cam158` });
    const start = new Date(ANCHOR_MS).toISOString();
    const end = new Date(ANCHOR_MS + 27 * 3_600_000).toISOString();
    const response = await serveCameraDataSignal(
      offerRequest(`object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`),
      requestId(),
    );
    expect(response.status).toBe(400);
  });

  it("deduplicates entries by key (preserving priority order) and caps total scope to 4000 entries accepted by real go2rtc", async () => {
    const dupRec1 = "2_2026-09-26_01-02-03_594_a.mkv";
    const dupRec2 = "2_2026-09-26_01-02-03_594_b.mkv";
    const secondRec = "2_2026-09-26_01-05-03_594.mkv";
    const agentDvrBaseUrl = await startTestAgentDvrServer([
      row(ANCHOR_MS, 18, 5_000_000, dupRec1),
      row(ANCHOR_MS, 18, 5_000_000, dupRec2),
      row(ANCHOR_MS + 180_000, 18, 5_000_000, secondRec),
    ]);
    await configureEnvironment({ agentDvrBaseUrl, go2rtcUrl: `${proxy.baseUrl}/api/webrtc?src=cam158` });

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
    replaceCameraDetectionDay(
      {
        object_id: 2,
        day_start: start,
        day_end: end,
        model_version: "yolo-test",
        marks: marks as unknown as Parameters<typeof replaceCameraDetectionDay>[0]["marks"],
      },
      { publish: () => undefined },
    );

    const response = await serveCameraDataSignal(
      offerRequest(`object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`),
      requestId(),
    );
    expect(response.status).toBe(201);

    const body = JSON.parse(proxy.calls.find((call) => call.url.startsWith("/api/datasession"))!.body) as {
      scope: { entries: Array<{ key: string; kind: string; source: string; path: string }> };
    };
    const keys = body.scope.entries.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(body.scope.entries.length).toBeLessThanOrEqual(4000);
    const dupKey = `rec:${new Date(ANCHOR_MS).toISOString()}`;
    const dupEntries = body.scope.entries.filter((entry) => entry.key === dupKey);
    expect(dupEntries).toHaveLength(1);
    expect([dupRec1, dupRec2]).toContain(dupEntries[0]!.path);
    expect(body.scope.entries.some((entry) => entry.path === secondRec)).toBe(true);
    expect(body.scope.entries.some((entry) => entry.path === "2_2026-09-26T01-02-03-594Z.jpg")).toBe(true);
  });

  it("does not consume a live stream's pendingConsumer or prematurely downgrade a shared X-Camera-Session-ID to relay", async () => {
    const agentDvrBaseUrl = await startTestAgentDvrServer([row(ANCHOR_MS, 18, 5_000_000, "2_2026-09-26_01-02-03_594.mkv")]);
    await configureEnvironment({ agentDvrBaseUrl, go2rtcUrl: `${proxy.baseUrl}/api/webrtc?src=cam158` });

    const sharedSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const now = Date.now();
    cameraIceSessions.set(
      sharedSessionId,
      {
        policy: "all",
        manualDirect: false,
        pendingConsumer: { streamSrc: "cam158_720", consumerId: 42, recordedAt: now - 10_000 },
        updatedAt: now,
      },
      now,
    );

    const start = new Date(ANCHOR_MS - 3_600_000).toISOString();
    const end = new Date(ANCHOR_MS + 3_600_000).toISOString();
    const response = await serveCameraDataSignal(
      offerRequest(`object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`, {
        sessionId: sharedSessionId,
      }),
      requestId(),
    );
    expect(response.status).toBe(201);
    const dsCall = proxy.calls.find((call) => call.url.startsWith("/api/datasession"));
    expect(dsCall!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    const after = cameraIceSessions.get(sharedSessionId);
    expect(after.policy).toBe("all");
    expect(after.pendingConsumer).toEqual({ streamSrc: "cam158_720", consumerId: 42, recordedAt: now - 10_000 });
  });

  it("rejects an SDP offer larger than 256 KiB with 413", async () => {
    const agentDvrBaseUrl = await startTestAgentDvrServer([]);
    await configureEnvironment({ agentDvrBaseUrl, go2rtcUrl: `${proxy.baseUrl}/api/webrtc?src=cam158` });
    const start = new Date(ANCHOR_MS - 3_600_000).toISOString();
    const end = new Date(ANCHOR_MS + 3_600_000).toISOString();
    const response = await serveCameraDataSignal(
      offerRequest(`object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`, {
        body: "a".repeat(256 * 1024 + 1),
      }),
      requestId(),
    );
    expect(response.status).toBe(413);
    expect(proxy.calls).toHaveLength(0);
  });

  it("aborts upstream fetch cleanly and skips resource registration when client cancels", async () => {
    const agentDvrBaseUrl = await startTestAgentDvrServer([row(ANCHOR_MS, 18, 5_000_000, "2_2026-09-26_01-02-03_594.mkv")]);
    await configureEnvironment({ agentDvrBaseUrl, go2rtcUrl: `${proxy.baseUrl}/api/webrtc?src=cam158` });
    proxy.setFault({ postDelayMs: 400 });

    const start = new Date(ANCHOR_MS - 3_600_000).toISOString();
    const end = new Date(ANCHOR_MS + 3_600_000).toISOString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60);
    try {
      const response = await serveCameraDataSignal(
        offerRequest(`object_id=2&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`, {
          signal: controller.signal,
        }),
        requestId(),
      );
      expect([499, 502]).toContain(response.status);
      expect(response.headers.get("Location")).toBeNull();
    } finally {
      clearTimeout(timer);
    }
  });
});
