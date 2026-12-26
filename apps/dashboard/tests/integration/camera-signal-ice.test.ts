import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { serveCameraSignal } from "@/app/api/v1/camera/signal/route";
import { cameraIceSessions, settledGo2rtcConsumerProbe } from "@/server/services/camera-go2rtc-ice";
import { requestId } from "@/server/observability/request-id";

// PLAN_GO2RTC.md §7.2 rows 2-4 (this task's own instruction): "assert that
// the headers actually reach go2rtc with the right values, and that a
// manual-direct selection produces NO downgrade" -- both are asserted here
// against a REAL upstream HTTP server's captured request headers, not
// against this route's own return value, which is the only way a
// plausible-but-wrong wiring would be caught.
//
// Same discipline as camera-signal-route.test.ts ("stubbing fetch would test
// the mock"): startFakeGo2rtc below stands up a real node:http server on a
// real loopback port and serves BOTH endpoints this route actually talks to
// -- the WHEP POST itself, and go2rtc's own /api/streams probe
// (streamsApiUrl derives the latter from the former's origin, so one server
// answering both paths is exactly go2rtc's real shape, not a convenience).
// What differs from camera-signal-route.test.ts is only what each file reads
// back off that real exchange: this file inspects the exact HEADER VALUES
// serveCameraSignal attaches to the outgoing WHEP request (X-Go2rtc-Ice-*)
// across a scripted sequence of /api/streams bodies representing go2rtc's
// state changing between connects, which requires capturing real request
// headers a real server actually received rather than a route's own
// response.
//
// Exercises serveCameraSignal directly, not POST -- the same reason
// tests/integration/camera-recordings-route.test.ts exercises
// serveCameraRecordings directly: the auth gate (requireCameraAccess) is
// its own concern, already covered (here, by camera-signal-route.test.ts's
// "refuses an unapproved caller" cases; in general, by
// tests/integration/server-boundaries.test.ts), and duplicating the
// cookie/device-approval dance in every ICE test would only couple these
// tests to that flow's implementation details.

const originalEnvironment = { ...process.env };
const secretRoot = mkdtempSync(join(tmpdir(), "camera-signal-ice-test-"));
const secretFile = join(secretRoot, "coturn.secret");
writeFileSync(secretFile, "turn-shared-secret-for-known-vector\n", { mode: 0o600 });

afterAll(() => {
  rmSync(secretRoot, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.DASHBOARD_DB_PATH = ":memory:";
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = join(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
  process.env.CAMERA_SIGNAL_TIMEOUT_MS = "8000";
  process.env.CAMERA_TURN_URLS = "turn:203.0.113.10:61000?transport=udp";
  process.env.OPERA_TURN_SECRET_FILE = secretFile;
  process.env.OPERA_TURN_TTL_SECONDS = "300";
  delete process.env.CAMERA_SIGNAL_RUNG0_URL;
  delete process.env.CAMERA_SIGNAL_RUNG1_URL;
});

const activeServers: Server[] = [];

afterEach(async () => {
  await Promise.all(activeServers.splice(0).map((server) => new Promise<void>((closed) => server.close(() => closed()))));
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
});

type RecordedCall = { url: string; method: string; headers: Record<string, string> };

/**
 * A single real HTTP server standing in for both go2rtc endpoints this route
 * calls: the WHEP POST itself, and the /api/streams probes. `streamsBody` is
 * what every /api/streams?src=... GET answers with -- callers mutate its
 * return value between serveCameraSignal() calls to simulate go2rtc's state
 * changing between one connection attempt and the next.
 */
async function startFakeGo2rtc(streamsBody: () => unknown): Promise<{ baseUrl: string; calls: RecordedCall[] }> {
  const calls: RecordedCall[] = [];
  const server = createServer((incoming, response) => {
    const url = new URL(incoming.url ?? "", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const headers: Record<string, string> = {};
      for (const key of Object.keys(incoming.headers)) {
        const value = incoming.headers[key];
        if (typeof value === "string") headers[key] = value;
      }
      calls.push({ url: incoming.url ?? "", method: (incoming.method ?? "GET").toUpperCase(), headers });

      if (url.pathname === "/api/streams") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(streamsBody()));
        return;
      }
      // The WHEP POST itself.
      response.writeHead(201, { "Content-Type": "application/sdp" });
      response.end("v=0\r\n");
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  activeServers.push(server);
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

function offerRequest(query: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost/api/v1/camera/signal?${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/sdp", ...headers },
    body: "v=0\r\n",
  });
}

function expectStunAndTurn(header: string) {
  const servers = JSON.parse(header) as { urls: string[]; username?: string }[];
  expect(servers).toHaveLength(2);
  expect(servers[0]).toEqual({ urls: ["stun:203.0.113.10:61000"] });
  expect(servers[1]!.urls).toEqual(["turn:203.0.113.10:61000?transport=udp"]);
  expect(servers[1]!.username).toContain(":cam:");
}

function whepCalls(calls: RecordedCall[]): RecordedCall[] {
  return calls.filter((call) => !call.url.includes("/api/streams"));
}

describe("serveCameraSignal ICE injection (both rungs are go2rtc as of PLAN_GO2RTC.md §7.1①)", () => {
  it("sends STUN and a COTURN credential with policy=all on a session's first connect, so a relay pair can carry the first frame", async () => {
    const { baseUrl, calls } = await startFakeGo2rtc(() => ({ consumers: [{ id: 1 }] }));
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    const sessionId = randomUUID();

    const response = await serveCameraSignal(offerRequest("rung=0&quality=passthrough", { "X-Camera-Session-ID": sessionId }), requestId());
    expect(response.status).toBe(201);

    const whep = whepCalls(calls);
    expect(whep).toHaveLength(1);
    expect(whep[0]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    expectStunAndTurn(whep[0]!.headers["x-go2rtc-ice-servers"]!);
  });

  // The viewer's own 连接线路 choice (2026-09-26).
  it("a viewer who picked 只走中转 gets COTURN and policy=relay on the very first connect", async () => {
    const { baseUrl, calls } = await startFakeGo2rtc(() => ({ consumers: [{ id: 1 }] }));
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;

    const response = await serveCameraSignal(offerRequest("rung=0&quality=720", { "X-Camera-Session-ID": randomUUID(), "X-Camera-Manual-Relay": "1" }), requestId());
    expect(response.status).toBe(201);

    const [whep] = whepCalls(calls);
    expect(whep!.headers["x-go2rtc-ice-transport-policy"]).toBe("relay");
    const servers = JSON.parse(whep!.headers["x-go2rtc-ice-servers"]!) as { urls: string[]; username?: string }[];
    expect(servers[0]!.urls).toEqual(["turn:203.0.113.10:61000?transport=udp"]);
    expect(servers[0]!.username).toContain(":cam:");
  });

  it("a viewer who picked 只走直连 is never handed COTURN, even alongside a relay request", async () => {
    const { baseUrl, calls } = await startFakeGo2rtc(() => ({ consumers: [{ id: 1 }] }));
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;

    await serveCameraSignal(offerRequest("rung=0&quality=720", { "X-Camera-Session-ID": randomUUID(), "X-Camera-Manual-Direct": "1", "X-Camera-Manual-Relay": "1" }), requestId());
    const [whep] = whepCalls(calls);
    expect(whep!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    expect(JSON.parse(whep!.headers["x-go2rtc-ice-servers"]!)).toEqual([{ urls: ["stun:203.0.113.10:61000"] }]);
  });

  it("injects the same STUN+TURN, policy=all ICE headers on rung 1 -- it is go2rtc's own nvenc stream now, not camd (PLAN_GO2RTC.md §7.1①)", async () => {
    const { baseUrl, calls } = await startFakeGo2rtc(() => ({ consumers: [{ id: 3 }] }));
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    process.env.CAMERA_SIGNAL_RUNG1_URL = `${baseUrl}/api/webrtc?src=cam158_nvenc`;
    const sessionId = randomUUID();

    const response = await serveCameraSignal(offerRequest("rung=1", { "X-Camera-Session-ID": sessionId }), requestId());
    expect(response.status).toBe(201);

    const whep = whepCalls(calls);
    expect(whep).toHaveLength(1);
    expect(whep[0]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    expectStunAndTurn(whep[0]!.headers["x-go2rtc-ice-servers"]!);

    // The probe runs after the answer has gone out.
    await settledGo2rtcConsumerProbe(sessionId);

    // The post-connect /api/streams probe (recordNewestConsumer) must key
    // off the stream name rung 1 is ACTUALLY configured for -- read back off
    // CAMERA_SIGNAL_RUNG1_URL's own `src`, since there is no client-selectable
    // `quality` on this rung to derive it from the way rung 0 does.
    const streamsProbe = calls.find((call) => call.url.includes("/api/streams"));
    expect(streamsProbe).toBeDefined();
    expect(new URL(streamsProbe!.url, baseUrl).searchParams.get("src")).toBe("cam158_nvenc");
  });

  it("carries a rung 1 session's downgrade decision across two connects, correlated via the nvenc stream name read back off CAMERA_SIGNAL_RUNG1_URL", async () => {
    let streamsBody: unknown = { consumers: [{ id: 11 }] };
    const { baseUrl, calls } = await startFakeGo2rtc(() => streamsBody);
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    process.env.CAMERA_SIGNAL_RUNG1_URL = `${baseUrl}/api/webrtc?src=cam158_nvenc`;
    const sessionId = randomUUID();

    const first = await serveCameraSignal(offerRequest("rung=1", { "X-Camera-Session-ID": sessionId }), requestId());
    expect(first.status).toBe(201);
    expect(whepCalls(calls)[0]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    await settledGo2rtcConsumerProbe(sessionId);
    const rung1State = cameraIceSessions.get(sessionId);
    if (rung1State.pendingConsumer) {
      cameraIceSessions.set(sessionId, {
        ...rung1State,
        pendingConsumer: { ...rung1State.pendingConsumer, recordedAt: Date.now() - 6_000 },
      });
    }

    // go2rtc now reports that connection (consumer id 11) never selected a pair.
    streamsBody = { consumers: [{ id: 11, feedback: { candidate_types: { local: "", remote: "" } } }] };

    const second = await serveCameraSignal(offerRequest("rung=1", { "X-Camera-Session-ID": sessionId }), requestId());
    expect(second.status).toBe(201);
    expect(whepCalls(calls)[1]!.headers["x-go2rtc-ice-transport-policy"]).toBe("relay");
  });

  it("skips ICE injection (no crash, still 201) when the browser sends no X-Camera-Session-ID", async () => {
    const { baseUrl, calls } = await startFakeGo2rtc(() => ({ consumers: [] }));
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;
    const response = await serveCameraSignal(offerRequest("rung=0&quality=passthrough"), requestId());
    expect(response.status).toBe(201);
    const whep = whepCalls(calls);
    expect(whep[0]!.headers["x-go2rtc-ice-transport-policy"]).toBeUndefined();
  });

  it("downgrades to relay on the request after a previous connection that failed to select any ICE pair, and stays on relay after that", async () => {
    const sessionId = randomUUID();
    let streamsBody: unknown = { consumers: [{ id: 5 }] };
    const { baseUrl, calls } = await startFakeGo2rtc(() => streamsBody);
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;

    // Connect 1: fresh session, hole-punch-first.
    const first = await serveCameraSignal(offerRequest("rung=0&quality=passthrough", { "X-Camera-Session-ID": sessionId }), requestId());
    expect(first.status).toBe(201);
    let whep = whepCalls(calls);
    expect(whep[0]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    await settledGo2rtcConsumerProbe(sessionId);
    const rung0State = cameraIceSessions.get(sessionId);
    if (rung0State.pendingConsumer) {
      cameraIceSessions.set(sessionId, {
        ...rung0State,
        pendingConsumer: { ...rung0State.pendingConsumer, recordedAt: Date.now() - 6_000 },
      });
    }

    // go2rtc now reports that connection (consumer id 5) never selected a
    // pair -- a failed hole-punch.
    streamsBody = { consumers: [{ id: 5, feedback: { candidate_types: { local: "", remote: "" } } }] };

    // Connect 2: the pre-check should see the failure and downgrade THIS request to relay.
    const second = await serveCameraSignal(offerRequest("rung=0&quality=passthrough", { "X-Camera-Session-ID": sessionId }), requestId());
    expect(second.status).toBe(201);
    whep = whepCalls(calls);
    expect(whep[1]!.headers["x-go2rtc-ice-transport-policy"]).toBe("relay");
    const relayServers = JSON.parse(whep[1]!.headers["x-go2rtc-ice-servers"]!);
    expect(relayServers[0].urls).toEqual(["turn:203.0.113.10:61000?transport=udp"]);
    expect(relayServers[0].username).toContain(":cam:");

    // go2rtc now reports a healthy pair for the NEW (relay) consumer -- this
    // must NOT undo the downgrade (constraint 3: no toggle, sticky for the
    // rest of this session).
    streamsBody = { consumers: [{ id: 6, feedback: { candidate_types: { local: "relay", remote: "relay" } } }] };

    const third = await serveCameraSignal(offerRequest("rung=0&quality=passthrough", { "X-Camera-Session-ID": sessionId }), requestId());
    expect(third.status).toBe(201);
    whep = whepCalls(calls);
    expect(whep[2]!.headers["x-go2rtc-ice-transport-policy"]).toBe("relay");

    // A manual-direct choice made AFTER an auto-downgrade already happened
    // must still win -- constraint 4 does not carve out "unless already on
    // relay". This is the one path the other manual-direct test below does
    // not reach (there, manual-direct is set on session creation, before
    // policy could ever become "relay"), so it is proved separately here.
    const fourth = await serveCameraSignal(
      offerRequest("rung=0&quality=passthrough", { "X-Camera-Session-ID": sessionId, "X-Camera-Manual-Direct": "1" }),
      requestId(),
    );
    expect(fourth.status).toBe(201);
    whep = whepCalls(calls);
    expect(whep[3]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
  });

  it("a manual-direct signal prevents any downgrade, even when the previous connection shows a definitively failed hole-punch", async () => {
    const sessionId = randomUUID();
    let streamsBody: unknown = { consumers: [{ id: 9 }] };
    const { baseUrl, calls } = await startFakeGo2rtc(() => streamsBody);
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;

    const first = await serveCameraSignal(
      offerRequest("rung=0&quality=passthrough", { "X-Camera-Session-ID": sessionId, "X-Camera-Manual-Direct": "1" }),
      requestId(),
    );
    expect(first.status).toBe(201);
    let whep = whepCalls(calls);
    expect(whep[0]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");

    // The strongest possible downgrade signal: ICE never selected any pair.
    streamsBody = { consumers: [{ id: 9, feedback: { candidate_types: { local: "", remote: "" } } }] };

    // Second request omits the header entirely -- manual-direct must already
    // be sticky from the first request, per constraint 4's "no toggle" shape.
    const second = await serveCameraSignal(offerRequest("rung=0&quality=passthrough", { "X-Camera-Session-ID": sessionId }), requestId());
    expect(second.status).toBe(201);
    whep = whepCalls(calls);
    expect(whep[1]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
    expect(JSON.parse(whep[1]!.headers["x-go2rtc-ice-servers"]!)).toEqual([{ urls: ["stun:203.0.113.10:61000"] }]);
  });

  it("does not permanently downgrade to relay when a second request arrives within the 5s grace window while ICE is still unselected", async () => {
    const sessionId = randomUUID();
    let streamsBody: unknown = { consumers: [{ id: 21 }] };
    const { baseUrl, calls } = await startFakeGo2rtc(() => streamsBody);
    process.env.CAMERA_SIGNAL_RUNG0_URL = `${baseUrl}/api/webrtc?src=cam158`;

    const first = await serveCameraSignal(offerRequest("rung=0&quality=720", { "X-Camera-Session-ID": sessionId }), requestId());
    expect(first.status).toBe(201);
    await settledGo2rtcConsumerProbe(sessionId);

    // Consumer 21 has not finished selecting an ICE pair yet (still within <5s grace window).
    streamsBody = { consumers: [{ id: 21, feedback: { candidate_types: { local: "", remote: "" } } }] };

    const second = await serveCameraSignal(offerRequest("rung=0&quality=720", { "X-Camera-Session-ID": sessionId }), requestId());
    expect(second.status).toBe(201);
    expect(whepCalls(calls)[1]!.headers["x-go2rtc-ice-transport-policy"]).toBe("all");
  });
});
