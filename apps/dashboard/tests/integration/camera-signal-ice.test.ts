import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { serveCameraSignal } from "@/app/api/v1/camera/signal/route";
import { cameraIceSessions, settledGo2rtcConsumerProbe } from "@/server/services/camera-go2rtc-ice";
import { requestId } from "@/server/observability/request-id";
import {
  createValidWhepOfferSdp,
  resolveCiTurnConfig,
  startGo2rtcObservingProxy,
  startRealGo2rtc,
  type Go2rtcObservingProxy,
  type RealGo2rtcHandle,
  type RecordedProxyCall,
} from "./support/real-go2rtc";

// Exercises serveCameraSignal against a REAL compiled go2rtc process + REAL
// ffmpeg RTSP media feed + REAL coturn TURN server, observed through a
// transparent HTTP proxy that only records wire headers and injects transport
// delays when explicitly testing client-abort cleanup.

const originalEnvironment = { ...process.env };
const ciTurn = resolveCiTurnConfig();
const expectedStunUrl = ciTurn.url.replace(/\?.*$/, "").replace(/^turn:/i, "stun:");
const secretRoot = mkdtempSync(join(tmpdir(), "camera-signal-ice-test-"));
const secretFile = join(secretRoot, "coturn.secret");
writeFileSync(secretFile, `${ciTurn.secret}\n`, { mode: 0o600 });

let go2rtc: RealGo2rtcHandle;
let proxy: Go2rtcObservingProxy;

beforeAll(async () => {
  go2rtc = await startRealGo2rtc({ withMediaFeed: true });
  proxy = await startGo2rtcObservingProxy(go2rtc.apiUrl);
}, 30_000);

afterAll(async () => {
  if (proxy) await proxy.close();
  if (go2rtc) await go2rtc.stop();
  rmSync(secretRoot, { recursive: true, force: true });
});

beforeEach(() => {
  proxy.reset();
  process.env.DASHBOARD_DB_PATH = ":memory:";
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = join(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
  process.env.CAMERA_SIGNAL_TIMEOUT_MS = "15000";
  process.env.CAMERA_TURN_URLS = ciTurn.url;
  process.env.OPERA_TURN_SECRET_FILE = secretFile;
  process.env.OPERA_TURN_TTL_SECONDS = "300";
  process.env.CAMERA_SIGNAL_RUNG0_URL = `${proxy.baseUrl}/api/webrtc?src=cam158`;
  delete process.env.CAMERA_SIGNAL_RUNG1_URL;
});

afterEach(async () => {
  const locations = proxy.calls
    .map((call) => call.responseHeaders.location)
    .filter((loc): loc is string => typeof loc === "string" && loc.length > 0);
  await Promise.all(locations.map((loc) => go2rtc.deleteResource(loc).catch(() => undefined)));
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
});

function offerRequest(query: string, headers: Record<string, string> = {}, signal?: AbortSignal): Request {
  return new Request(`http://localhost/api/v1/camera/signal?${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/sdp", ...headers },
    body: createValidWhepOfferSdp(),
    signal,
  });
}

function expectStunAndTurn(header: string) {
  const servers = JSON.parse(header) as { urls: string[]; username?: string }[];
  expect(servers).toHaveLength(2);
  expect(servers[0]).toEqual({ urls: [expectedStunUrl] });
  expect(servers[1]!.urls).toEqual([ciTurn.url]);
  expect(servers[1]!.username).toContain(":cam:");
}

function whepCalls(calls: RecordedProxyCall[]): RecordedProxyCall[] {
  return calls.filter((call) => call.method === "POST" && call.url.startsWith("/api/webrtc"));
}

describe("serveCameraSignal ICE injection against real go2rtc + real coturn", () => {
  it("sends STUN+TURN with policy=all and forwards session id + generation to real go2rtc", async () => {
    const sessionId = randomUUID();

    const response = await serveCameraSignal(
      offerRequest("rung=0&quality=passthrough", {
        "X-Camera-Session-ID": sessionId,
        "X-Camera-Peer-Generation": "1",
      }),
      requestId(),
    );
    expect(response.status).toBe(201);
    const answerSdp = await response.text();
    expect(answerSdp).toContain("m=video");
    expect(answerSdp).toContain("a=candidate:");

    const whep = whepCalls(proxy.calls);
    expect(whep).toHaveLength(1);
    expect(whep[0]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    expect(whep[0]!.headers["x-go2rtc-session-id"]).toBe(sessionId);
    expect(whep[0]!.headers["x-go2rtc-peer-generation"]).toBe("1");
    expectStunAndTurn(whep[0]!.headers["x-go2rtc-ice-servers"]!);
    await settledGo2rtcConsumerProbe(sessionId);
  });

  it("a viewer who picked 只走中转 gets COTURN + policy=relay and real go2rtc allocates a relay candidate", async () => {
    const sessionId = randomUUID();
    const response = await serveCameraSignal(
      offerRequest("rung=0&quality=720", {
        "X-Camera-Session-ID": sessionId,
        "X-Camera-Peer-Generation": "1",
        "X-Camera-Manual-Relay": "1",
      }),
      requestId(),
    );
    expect(response.status).toBe(201);
    const answerSdp = await response.text();
    expect(answerSdp).toContain("typ relay");

    const [whep] = whepCalls(proxy.calls);
    expect(whep!.headers["x-go2rtc-ice-transport-policy"]).toBe("relay");
    const servers = JSON.parse(whep!.headers["x-go2rtc-ice-servers"]!) as { urls: string[]; username?: string }[];
    expect(servers[0]!.urls).toEqual([ciTurn.url]);
    expect(servers[0]!.username).toContain(":cam:");
    await settledGo2rtcConsumerProbe(sessionId);
  });

  it("a viewer who picked 只走直连 is never handed COTURN, even alongside a relay request", async () => {
    const sessionId = randomUUID();
    const response = await serveCameraSignal(
      offerRequest("rung=0&quality=720", {
        "X-Camera-Session-ID": sessionId,
        "X-Camera-Peer-Generation": "1",
        "X-Camera-Manual-Direct": "1",
        "X-Camera-Manual-Relay": "1",
      }),
      requestId(),
    );
    expect(response.status).toBe(201);

    const [whep] = whepCalls(proxy.calls);
    expect(whep!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    expect(JSON.parse(whep!.headers["x-go2rtc-ice-servers"]!)).toEqual([{ urls: [expectedStunUrl] }]);
    await settledGo2rtcConsumerProbe(sessionId);
  });

  it("injects the same STUN+TURN, policy=all ICE headers on rung 1 and probes real cam158_nvenc", async () => {
    process.env.CAMERA_SIGNAL_RUNG1_URL = `${proxy.baseUrl}/api/webrtc?src=cam158_nvenc`;
    const sessionId = randomUUID();

    const response = await serveCameraSignal(
      offerRequest("rung=1", { "X-Camera-Session-ID": sessionId, "X-Camera-Peer-Generation": "1" }),
      requestId(),
    );
    expect(response.status).toBe(201);

    const whep = whepCalls(proxy.calls);
    expect(whep).toHaveLength(1);
    expect(whep[0]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    expectStunAndTurn(whep[0]!.headers["x-go2rtc-ice-servers"]!);

    await settledGo2rtcConsumerProbe(sessionId);

    const streamsProbe = proxy.calls.find((call) => call.url.includes("/api/streams"));
    expect(streamsProbe).toBeDefined();
    expect(new URL(streamsProbe!.url, proxy.baseUrl).searchParams.get("src")).toBe("cam158_nvenc");
  });

  it("carries a rung 1 session's downgrade decision across two real connects using real /api/streams feedback", async () => {
    process.env.CAMERA_SIGNAL_RUNG1_URL = `${proxy.baseUrl}/api/webrtc?src=cam158_nvenc`;
    const sessionId = randomUUID();

    const first = await serveCameraSignal(
      offerRequest("rung=1", { "X-Camera-Session-ID": sessionId, "X-Camera-Peer-Generation": "1" }),
      requestId(),
    );
    expect(first.status).toBe(201);
    expect(whepCalls(proxy.calls)[0]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    await settledGo2rtcConsumerProbe(sessionId);

    // Real go2rtc consumer has candidate_types { local: "", remote: "" } because no peer completed ICE.
    const rung1State = cameraIceSessions.get(sessionId);
    expect(rung1State.pendingConsumer).not.toBeNull();
    cameraIceSessions.set(sessionId, {
      ...rung1State,
      pendingConsumer: { ...rung1State.pendingConsumer!, recordedAt: Date.now() - 6_000 },
    });

    const second = await serveCameraSignal(
      offerRequest("rung=1", { "X-Camera-Session-ID": sessionId, "X-Camera-Peer-Generation": "2" }),
      requestId(),
    );
    expect(second.status).toBe(201);
    expect(whepCalls(proxy.calls)[1]!.headers["x-go2rtc-ice-transport-policy"]).toBe("relay");
    await settledGo2rtcConsumerProbe(sessionId);
  });

  it("skips ICE injection (no crash, still 201) when the browser sends no X-Camera-Session-ID", async () => {
    const response = await serveCameraSignal(offerRequest("rung=0&quality=passthrough"), requestId());
    expect(response.status).toBe(201);
    const whep = whepCalls(proxy.calls);
    expect(whep[0]!.headers["x-go2rtc-ice-transport-policy"]).toBeUndefined();
    expect(whep[0]!.headers["x-go2rtc-session-id"]).toBeUndefined();
  });

  it("downgrades to relay after an unselected real consumer past the 5s grace window, stays sticky, and honours manual direct override", async () => {
    const sessionId = randomUUID();

    const first = await serveCameraSignal(
      offerRequest("rung=0&quality=passthrough", { "X-Camera-Session-ID": sessionId, "X-Camera-Peer-Generation": "1" }),
      requestId(),
    );
    expect(first.status).toBe(201);
    expect(whepCalls(proxy.calls)[0]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    await settledGo2rtcConsumerProbe(sessionId);

    const rung0State = cameraIceSessions.get(sessionId);
    expect(rung0State.pendingConsumer).not.toBeNull();
    cameraIceSessions.set(sessionId, {
      ...rung0State,
      pendingConsumer: { ...rung0State.pendingConsumer!, recordedAt: Date.now() - 6_000 },
    });

    // Connect 2 reads real { local: "", remote: "" } from real go2rtc and downgrades to relay.
    const second = await serveCameraSignal(
      offerRequest("rung=0&quality=passthrough", { "X-Camera-Session-ID": sessionId, "X-Camera-Peer-Generation": "2" }),
      requestId(),
    );
    expect(second.status).toBe(201);
    const secondAnswer = await second.text();
    expect(secondAnswer).toContain("typ relay");
    const whep2 = whepCalls(proxy.calls);
    expect(whep2[1]!.headers["x-go2rtc-ice-transport-policy"]).toBe("relay");
    const relayServers = JSON.parse(whep2[1]!.headers["x-go2rtc-ice-servers"]!) as { urls: string[]; username?: string }[];
    expect(relayServers[0]!.urls).toEqual([ciTurn.url]);
    expect(relayServers[0]!.username).toContain(":cam:");
    await settledGo2rtcConsumerProbe(sessionId);

    // Connect 3 stays sticky on relay.
    const third = await serveCameraSignal(
      offerRequest("rung=0&quality=passthrough", { "X-Camera-Session-ID": sessionId, "X-Camera-Peer-Generation": "3" }),
      requestId(),
    );
    expect(third.status).toBe(201);
    expect(whepCalls(proxy.calls)[2]!.headers["x-go2rtc-ice-transport-policy"]).toBe("relay");
    await settledGo2rtcConsumerProbe(sessionId);

    // Connect 4 overrides back to direct-only (all + STUN).
    const fourth = await serveCameraSignal(
      offerRequest("rung=0&quality=passthrough", {
        "X-Camera-Session-ID": sessionId,
        "X-Camera-Peer-Generation": "4",
        "X-Camera-Manual-Direct": "1",
      }),
      requestId(),
    );
    expect(fourth.status).toBe(201);
    expect(whepCalls(proxy.calls)[3]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    expect(JSON.parse(whepCalls(proxy.calls)[3]!.headers["x-go2rtc-ice-servers"]!)).toEqual([{ urls: [expectedStunUrl] }]);
    await settledGo2rtcConsumerProbe(sessionId);
  });

  it("a manual-direct signal prevents any downgrade even when the previous real consumer never selected a pair", async () => {
    const sessionId = randomUUID();

    const first = await serveCameraSignal(
      offerRequest("rung=0&quality=passthrough", {
        "X-Camera-Session-ID": sessionId,
        "X-Camera-Peer-Generation": "1",
        "X-Camera-Manual-Direct": "1",
      }),
      requestId(),
    );
    expect(first.status).toBe(201);
    expect(whepCalls(proxy.calls)[0]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    await settledGo2rtcConsumerProbe(sessionId);

    const state = cameraIceSessions.get(sessionId);
    if (state.pendingConsumer) {
      cameraIceSessions.set(sessionId, {
        ...state,
        pendingConsumer: { ...state.pendingConsumer, recordedAt: Date.now() - 6_000 },
      });
    }

    const second = await serveCameraSignal(
      offerRequest("rung=0&quality=passthrough", { "X-Camera-Session-ID": sessionId, "X-Camera-Peer-Generation": "2" }),
      requestId(),
    );
    expect(second.status).toBe(201);
    const whep = whepCalls(proxy.calls);
    expect(whep[1]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    expect(JSON.parse(whep[1]!.headers["x-go2rtc-ice-servers"]!)).toEqual([{ urls: [expectedStunUrl] }]);
    await settledGo2rtcConsumerProbe(sessionId);
  });

  it("does not permanently downgrade to relay when a second request arrives within the 5s grace window", async () => {
    const sessionId = randomUUID();

    const first = await serveCameraSignal(
      offerRequest("rung=0&quality=720", { "X-Camera-Session-ID": sessionId, "X-Camera-Peer-Generation": "1" }),
      requestId(),
    );
    expect(first.status).toBe(201);
    await settledGo2rtcConsumerProbe(sessionId);

    const second = await serveCameraSignal(
      offerRequest("rung=0&quality=720", { "X-Camera-Session-ID": sessionId, "X-Camera-Peer-Generation": "2" }),
      requestId(),
    );
    expect(second.status).toBe(201);
    expect(whepCalls(proxy.calls)[1]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    await settledGo2rtcConsumerProbe(sessionId);
  });

  it("propagates client abort to upstream and leaves zero zombie consumers on real go2rtc", async () => {
    const sessionId = randomUUID();
    proxy.setFault({ postDelayMs: 400 });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60);
    try {
      const response = await serveCameraSignal(
        offerRequest(
          "rung=0&quality=480",
          { "X-Camera-Session-ID": sessionId, "X-Camera-Peer-Generation": "1" },
          controller.signal,
        ),
        requestId(),
      );
      expect([499, 502]).toContain(response.status);
    } finally {
      clearTimeout(timer);
    }

    await new Promise((r) => setTimeout(r, 150));
    const snap = await go2rtc.getStreamSnapshot("cam158_480");
    expect(snap?.consumers ?? []).toHaveLength(0);
    expect(cameraIceSessions.get(sessionId).pendingConsumer).toBeNull();
  });
});
