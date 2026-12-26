import { afterEach, beforeEach, describe, expect, it } from "vitest";
import process from "node:process";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { GET as accessGet } from "@/app/api/v1/camera/access/route";
import { POST as devicesPost } from "@/app/api/v1/camera/devices/route";
import { POST as loginPost } from "@/app/api/v1/camera/login/route";
import { POST as signalPost } from "@/app/api/v1/camera/signal/route";
import { serveCameraObservability } from "@/app/api/v1/camera/observability/route";
import { cameraIceSessions, settledGo2rtcConsumerProbe } from "@/server/services/camera-go2rtc-ice";

// PLAN_REF.MD §7.2 point 2 / §7.6 ②: this route is the SERVER-side half of
// "是否用了 ICE、是否用了 TURN", read from the exact same in-memory
// CameraIceSessionStore (server/services/camera-go2rtc-ice.ts) the real
// signal route already drives -- so this file drives real state through
// REAL POST /api/v1/camera/signal calls against a real HTTP upstream (the
// same discipline tests/integration/camera-signal-route.test.ts already
// established for that store), rather than constructing a CameraIceSessionState
// literal by hand and injecting it. `cameraIceSessions` is a process-lifetime
// singleton, so every test below uses its own randomUUID() session id to
// avoid one test's state leaking into another's assertions.

const ORIGIN = "http://127.0.0.1:3198";
const HOME_EGRESS = "203.0.113.9";
const PASSWORD = "correct-horse-battery-staple-2";
const OFFER_SDP = "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";
const ANSWER_SDP = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=recvonly\r\n";

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };
let upstream: Server | null = null;
let agentDvrUpstream: Server | null = null;

/**
 * A real HTTP server standing in for Agent DVR's own `/q/getObjects`
 * (PLAN_CAM_NEXT.md WP-5's 后端视频状态 node, team-lead review 2026-09-11),
 * shaped like the real `.11` response (measured 2026-09-11) so this route's
 * end-to-end path -- fetchCameraBackendVideoStatus -> AgentDvrClient.getObjects
 * -> the whitelist parser -- is proven against a real HTTP round trip, not a
 * hand-built AgentDvrObjectStatus literal standing in for the route's own
 * wiring.
 */
async function startAgentDvrUpstream(status: { connected: boolean; online: boolean; recording: boolean; detected: boolean; width: number; height: number }): Promise<{ baseUrl: string }> {
  agentDvrUpstream = createServer((_incoming, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      objectList: [
        { name: "东院子", id: 2, typeID: 2, fn: "must-never-leak.mkv", data: { ...status, name: "东院子", fn: "must-never-leak.mkv" } },
        { name: "东院子 mic", id: 1, typeID: 1, data: { online: true, recording: false, width: -1, height: -1, connected: true, detected: false } },
      ],
    }));
  });
  await new Promise<void>((ready) => agentDvrUpstream!.listen(0, "127.0.0.1", ready));
  const port = (agentDvrUpstream.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}/` };
}

type StreamsConsumer = { id: number; feedback?: { candidate_types?: { local: string; remote: string } } };
// PLAN_CAM_NEXT.md WP-4: shaped exactly like the real cam158_720 entry in
// tests/fixtures/go2rtc-streams-real-capture.json -- id/format_name/medias/
// receivers/stats, deliberately no `url` (fact 1: an active producer never
// has one).
type StreamsProducer = { id: number; format_name: string; medias: string[]; receivers: unknown[]; stats: Record<string, number> };

/**
 * A single real HTTP server standing in for go2rtc: it answers BOTH the WHEP
 * POST (negotiation) and GET /api/streams (the feedback probe
 * recordGo2rtcNewestConsumer / this route's own live check both use) --
 * unlike camera-signal-route.test.ts's startUpstream, which only ever needed
 * the WHEP side. `consumers`/`producers` are mutable via the returned
 * setters so a test can change what go2rtc "reports" between two signal
 * exchanges, the same way a real hole-punch outcome (or encoder stats tick)
 * would change between two real connection attempts.
 *
 * GET /api/streams?src=X (still used by the SIGNAL route's own
 * resolveGo2rtcIceHeaders/recordGo2rtcNewestConsumer probes, unchanged by
 * WP-5) responds with the UNWRAPPED {producers, consumers} shape for
 * whichever tier this test is exercising ("cam158_1080" -- every test below
 * signals with quality=1080), matching real go2rtc (apps/go2rtc/internal/
 * streams/api.go's apiStreams: `streams[src]` directly, no outer name key).
 *
 * GET /api/streams with NO `src` (PLAN_CAM_NEXT.md WP-5, team-lead review
 * 2026-09-11: what the OBSERVABILITY route now fetches, once, instead of a
 * filtered request) responds with the multi-stream map keyed by name --
 * the active tier under its real name PLUS "cam158" (the raw passthrough
 * stream WP-5's camera-source node reads), independently settable via
 * setCameraSource so a test can exercise that node without needing to also
 * fake the active tier's own producer/consumer shape.
 */
async function startGo2rtcUpstream(): Promise<{
  whepUrl: string;
  setConsumers: (consumers: StreamsConsumer[]) => void;
  setProducers: (producers: StreamsProducer[]) => void;
  setCameraSource: (data: { producers?: StreamsProducer[]; consumers?: StreamsConsumer[] }) => void;
}> {
  const ACTIVE_STREAM_NAME = "cam158_1080"; // every test in this file signals with quality=1080
  let consumers: StreamsConsumer[] = [];
  let producers: StreamsProducer[] = [];
  let cameraSourceProducers: StreamsProducer[] = [];
  let cameraSourceConsumers: StreamsConsumer[] = [];
  upstream = createServer((incoming, response) => {
    const requestUrl = new URL(incoming.url ?? "/", "http://127.0.0.1");
    if (incoming.method === "GET" && requestUrl.pathname === "/api/streams") {
      response.writeHead(200, { "Content-Type": "application/json" });
      if (requestUrl.searchParams.has("src")) {
        response.end(JSON.stringify({ producers, consumers }));
      } else {
        response.end(JSON.stringify({
          [ACTIVE_STREAM_NAME]: { producers, consumers },
          cam158: { producers: cameraSourceProducers, consumers: cameraSourceConsumers },
        }));
      }
      return;
    }
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      response.writeHead(201, { "Content-Type": "application/sdp", Location: "/whep/cam/resource-1" });
      response.end(ANSWER_SDP);
    });
  });
  await new Promise<void>((ready) => upstream!.listen(0, "127.0.0.1", ready));
  const port = (upstream.address() as AddressInfo).port;
  return {
    whepUrl: `http://127.0.0.1:${port}/whep/cam`,
    setConsumers: (next) => { consumers = next; },
    setProducers: (next) => { producers = next; },
    setCameraSource: (data) => {
      if (data.producers) cameraSourceProducers = data.producers;
      if (data.consumers) cameraSourceConsumers = data.consumers;
    },
  };
}

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "camera-observability-"));
  temporaryDirectories.push(directory);
  const secretPath = join(directory, "session-secret");
  const passwordPath = join(directory, "camera-password");
  await writeFile(secretPath, "a-test-only-hmac-key");
  await writeFile(passwordPath, PASSWORD);

  process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = ORIGIN;
  process.env.DASHBOARD_SESSION_SECRET_FILE = secretPath;
  process.env.DASHBOARD_CAMERA_PASSWORD_FILE = passwordPath;
});

afterEach(async () => {
  if (upstream) {
    await new Promise<void>((closed) => upstream!.close(() => closed()));
    upstream = null;
  }
  if (agentDvrUpstream) {
    await new Promise<void>((closed) => agentDvrUpstream!.close(() => closed()));
    agentDvrUpstream = null;
  }
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)),
  );
});

function signalRequest(cookies: string, sessionId: string): Request {
  const url = new URL(`${ORIGIN}/api/v1/camera/signal`);
  url.searchParams.set("rung", "0");
  url.searchParams.set("quality", "1080");
  return new Request(url.toString(), {
    method: "POST",
    headers: { "content-type": "application/sdp", cookie: cookies, "x-forwarded-for": `${HOME_EGRESS}, proxy`, "X-Camera-Session-ID": sessionId },
    body: OFFER_SDP,
  });
}

function observabilityRequest(cookies: string, sessionId: string | null): Request {
  const url = new URL(`${ORIGIN}/api/v1/camera/observability`);
  if (sessionId !== null) url.searchParams.set("sessionId", sessionId);
  return new Request(url.toString(), { headers: { cookie: cookies, "x-forwarded-for": `${HOME_EGRESS}, proxy` } });
}

/** Walks the §7.3 flow far enough to hold a working credential -- identical shape to camera-signal-route.test.ts's own helper. */
async function approvedViewerCookies(): Promise<string> {
  const headers = { "x-forwarded-for": `${HOME_EGRESS}, proxy`, "user-agent": "Mozilla/5.0 (iPad)" };
  const first = await accessGet(new Request(`${ORIGIN}/api/v1/camera/access`, { headers }));
  const deviceId = first.headers.getSetCookie()[0]!.split(";")[0]!.split("=")[1]!;

  const login = await loginPost(
    new Request(`${ORIGIN}/api/v1/camera/login`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    }),
  );
  const userCookie = login.headers.getSetCookie()[0]!.split(";")[0]!;
  await devicesPost(
    new Request(`${ORIGIN}/api/v1/camera/devices`, {
      method: "POST",
      headers: { ...headers, origin: ORIGIN, "content-type": "application/json", cookie: userCookie },
      body: JSON.stringify({ device_id: deviceId, action: "approve" }),
    }),
  );

  const collected = await accessGet(
    new Request(`${ORIGIN}/api/v1/camera/access`, { headers: { ...headers, cookie: `home_device_id=${deviceId}` } }),
  );
  const sessionCookie = collected.headers
    .getSetCookie()
    .map((value) => value.split(";")[0]!)
    .find((pair) => pair.startsWith("home_camera_session="))!;
  return `home_device_id=${deviceId}; ${sessionCookie}`;
}

// serveCameraObservability is exercised directly (bypassing requireCameraAccess),
// the same split camera-signal-route.test.ts's own serveCameraSignal use
// establishes -- that gate's own coverage lives in
// tests/integration/server-boundaries.test.ts, not duplicated here.

describe("GET /api/v1/camera/observability", () => {
  it("400s when sessionId is missing -- there is no session-scoped state to answer without one", async () => {
    const response = await serveCameraObservability(observabilityRequest("", null), randomUUID());
    expect(response.status).toBe(400);
  });

  it("answers honestly for a session that has never signalled: hole-punch-first policy, and observed.probed false rather than a guessed transport path", async () => {
    delete process.env.CAMERA_SIGNAL_RUNG0_URL; // no upstream configured at all
    const sessionId = randomUUID();
    const response = await serveCameraObservability(observabilityRequest("", sessionId), randomUUID());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.session_id).toBe(sessionId);
    expect(body.decision).toEqual({ policy: "all", manual_direct: false, updated_at: expect.any(Number) });
    expect(body.observed).toEqual({
      probed: false,
      transport_path: "unknown",
      local_candidate_type: null,
      remote_candidate_type: null,
      stream_src: null,
      consumer_id: null,
    });
    // PLAN_CAM_NEXT.md WP-4: nothing has been probed, so there is nothing to
    // have read encoder facts out of -- null, not a fabricated all-zero object.
    expect(body.encoder).toBeNull();
    // PLAN_CAM_NEXT.md WP-5: same reasoning for the two new nodes -- nothing
    // fetched, nothing configured (AGENT_DVR_BASE_URL is unset in this file's
    // own beforeEach), so both are null, not fabricated.
    expect(body.camera_source).toBeNull();
    expect(body.backend_video).toBeNull();
  });

  it("after one real successful signal exchange, surfaces the REAL go2rtc-reported candidate types via the SAME classifier the client uses, and the decision is still hole-punch-first (nothing has failed yet)", async () => {
    const go2rtc = await startGo2rtcUpstream();
    process.env.CAMERA_SIGNAL_RUNG0_URL = go2rtc.whepUrl;
    go2rtc.setConsumers([{ id: 7, feedback: { candidate_types: { local: "host", remote: "host" } } }]);
    // PLAN_CAM_NEXT.md WP-4: shaped exactly like the real cam158_720 capture
    // (tests/fixtures/go2rtc-streams-real-capture.json) -- an active nvenc
    // producer with real receivers+stats, no `url`, and the three loss
    // counters genuinely absent (the shape `.11` reports today).
    go2rtc.setProducers([{
      id: 322,
      format_name: "nvenc",
      medias: ["video, recvonly, H264"],
      receivers: [{ id: 323, codec: { codec_name: "h264", codec_type: "video" } }],
      stats: { access_units: 117, bytes: 1_525_342, control_idr_requests: 0, control_bitrate_updates: 0, requested_bitrate_bps: 0 },
    }]);
    // PLAN_CAM_NEXT.md WP-5: shaped exactly like the real "cam158" entry in
    // tests/fixtures/go2rtc-streams-real-capture.json -- an rtsp-format
    // producer, NO `stats` field at all, real receivers with real nonzero
    // packets/bytes on the video one.
    go2rtc.setCameraSource({
      producers: [{
        id: 317,
        format_name: "rtsp",
        medias: ["video, recvonly, H265", "audio, recvonly, MPEG4-GENERIC/16000"],
        receivers: [
          { id: 318, codec: { codec_name: "aac", codec_type: "audio" } },
          { id: 320, codec: { codec_name: "hevc", codec_type: "video" }, bytes: 3_803_126, packets: 3_402 },
        ],
      } as unknown as StreamsProducer],
    });

    const cookies = await approvedViewerCookies();
    const sessionId = randomUUID();
    const signalResponse = await signalPost(signalRequest(cookies, sessionId));
    expect(signalResponse.status).toBe(201);

    const response = await serveCameraObservability(observabilityRequest(cookies, sessionId), randomUUID());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.decision.policy).toBe("all"); // no failed hole-punch has been evaluated yet
    expect(body.observed.probed).toBe(true);
    expect(body.observed.transport_path).toBe("direct"); // classifyTransportPath("host","host")
    expect(body.observed.local_candidate_type).toBe("host");
    expect(body.observed.stream_src).toBe("cam158_1080"); // quality=1080's mapped stream name
    expect(body.observed.consumer_id).toBe(7);

    // PLAN_CAM_NEXT.md WP-4: the SAME /api/streams round trip also surfaced
    // encoder facts, read straight from the producer this test just set up --
    // no second HTTP call was needed for this route to answer both.
    expect(body.encoder.stream_name).toBe("cam158_1080");
    expect(body.encoder.codec).toBe("h264");
    expect(body.encoder.access_units).toBe(117);
    expect(body.encoder.bytes).toBe(1_525_342);
    expect(body.encoder.requested_bitrate_bps).toBe(0); // measured 0, present -- must stay 0
    // [the central hard-constraint-5 claim, through the real HTTP path] the
    // three loss-attribution counters were never in this producer's `stats`
    // -- they must come back null, never coerced to 0.
    expect(body.encoder.input_packets).toBeNull();
    expect(body.encoder.decoded_frames).toBeNull();
    expect(body.encoder.dropped_packets).toBeNull();

    // PLAN_CAM_NEXT.md WP-5 (team-lead review): the SAME round trip, now
    // fetched unfiltered, also answers the "相机源" node -- read from
    // "cam158", a DIFFERENT key in the same response than "cam158_1080"
    // above, with zero additional HTTP calls.
    expect(body.camera_source.stream_name).toBe("cam158");
    expect(body.camera_source.codec).toBe("hevc");
    expect(body.camera_source.video_packets).toBe(3_402);
    expect(body.camera_source.video_bytes).toBe(3_803_126);
    // Agent DVR is not configured in this file's beforeEach -- the new probe
    // must still degrade to null rather than throwing and failing the whole
    // response.
    expect(body.backend_video).toBeNull();
  });

  it("[the central §7.6 ② claim] a real hole-punch failure drives the decision to relay by the SECOND request, and this route reports that real decision truthfully -- not a client-side guess", async () => {
    const go2rtc = await startGo2rtcUpstream();
    process.env.CAMERA_SIGNAL_RUNG0_URL = go2rtc.whepUrl;
    // First attempt's feedback: go2rtc's own zero-value reading (ICE never
    // selected a pair at all -- ice_request.go's documented shape for "never
    // selected one yet").
    go2rtc.setConsumers([{ id: 1, feedback: { candidate_types: { local: "", remote: "" } } }]);

    const cookies = await approvedViewerCookies();
    const sessionId = randomUUID();
    const first = await signalPost(signalRequest(cookies, sessionId));
    expect(first.status).toBe(201);
    // Advance past the 5s hole-punch grace window (H6) so an empty pair is treated as a real failure.
    await settledGo2rtcConsumerProbe(sessionId);
    const pendingState = cameraIceSessions.get(sessionId);
    if (pendingState.pendingConsumer) {
      cameraIceSessions.set(sessionId, {
        ...pendingState,
        pendingConsumer: { ...pendingState.pendingConsumer, recordedAt: Date.now() - 6_000 },
      });
    }

    // Second signal exchange for the SAME session: resolveGo2rtcIceHeaders
    // evaluates the first attempt's (still-pending, consumer id 1) feedback
    // at the START of this request -- consumers is left unchanged on purpose
    // so that probe still finds id 1's failed reading --
    // classifyHolePunch({local:"",remote:""}) is "failed", so the policy
    // flips to "relay" for the rest of this session. recordGo2rtcNewestConsumer
    // then re-checkpoints against the SAME still-unchanged consumer list
    // (real go2rtc would report a fresh consumer id for a fresh connection,
    // but nothing in this decision depends on which id it is, only on what
    // its feedback says next time it is read).
    const second = await signalPost(signalRequest(cookies, sessionId));
    expect(second.status).toBe(201);

    // What THIS route's own live probe reads next: consumer id 1 (the id
    // both the checkpoint and this test have used throughout) now reports a
    // relay pair -- e.g. the second connection actually punched through via
    // COTURN after the policy flipped.
    go2rtc.setConsumers([{ id: 1, feedback: { candidate_types: { local: "relay", remote: "host" } } }]);

    const response = await serveCameraObservability(observabilityRequest(cookies, sessionId), randomUUID());
    const body = await response.json();
    expect(body.decision.policy).toBe("relay");
    expect(body.observed.transport_path).toBe("relay"); // classifyTransportPath("relay","host")
    expect(body.observed.consumer_id).toBe(1);
  });

  it("go2rtc's zero-value {local:'',remote:''} reading is reported as transport_path 'unknown' with probed=true, never misclassified as 'direct' from two empty strings", async () => {
    const go2rtc = await startGo2rtcUpstream();
    process.env.CAMERA_SIGNAL_RUNG0_URL = go2rtc.whepUrl;
    go2rtc.setConsumers([{ id: 3, feedback: { candidate_types: { local: "", remote: "" } } }]);

    const cookies = await approvedViewerCookies();
    const sessionId = randomUUID();
    await signalPost(signalRequest(cookies, sessionId));

    const response = await serveCameraObservability(observabilityRequest(cookies, sessionId), randomUUID());
    const body = await response.json();
    expect(body.observed.probed).toBe(true);
    expect(body.observed.transport_path).toBe("unknown");
    expect(body.observed.local_candidate_type).toBeNull();
    expect(body.observed.remote_candidate_type).toBeNull();
  });

  it("[PLAN_CAM_NEXT.md WP-5, team-lead review] surfaces a real Agent DVR getObjects reading as backend_video, independent of go2rtc/session state entirely -- no signal exchange happened at all in this test", async () => {
    const agentDvr = await startAgentDvrUpstream({ connected: true, online: true, recording: false, detected: false, width: 2560, height: 1440 });
    process.env.AGENT_DVR_BASE_URL = agentDvr.baseUrl;
    const credentialsPath = join(temporaryDirectories.at(-1)!, "agent-dvr-credentials.json");
    await writeFile(credentialsPath, JSON.stringify({ username: "u", password: "p" }));
    process.env.AGENT_DVR_CREDENTIALS_FILE = credentialsPath;

    const response = await serveCameraObservability(observabilityRequest("", randomUUID()), randomUUID());
    const body = await response.json();
    expect(body.backend_video).toEqual({ connected: true, online: true, recording: false, detected: false, width: 2560, height: 1440 });
    // The decoy `fn` this fake server's data object carries (mirroring the
    // real capture's own shape used elsewhere in this file) must never reach
    // the wire response -- proven on the REAL response body, not just the
    // client's own return value (tests/integration/agent-dvr-client-get-objects.test.ts
    // already proves that in isolation).
    expect(JSON.stringify(body)).not.toContain("must-never-leak");
  });

  it("a real Agent DVR reading of connected=false/online=false round-trips honestly (the degraded case), and an unreachable Agent DVR degrades to null rather than failing the whole response", async () => {
    const agentDvr = await startAgentDvrUpstream({ connected: false, online: false, recording: false, detected: false, width: 2560, height: 1440 });
    process.env.AGENT_DVR_BASE_URL = agentDvr.baseUrl;
    const credentialsPath = join(temporaryDirectories.at(-1)!, "agent-dvr-credentials.json");
    await writeFile(credentialsPath, JSON.stringify({ username: "u", password: "p" }));
    process.env.AGENT_DVR_CREDENTIALS_FILE = credentialsPath;

    const degraded = await serveCameraObservability(observabilityRequest("", randomUUID()), randomUUID());
    const degradedBody = await degraded.json();
    expect(degradedBody.backend_video).toEqual({ connected: false, online: false, recording: false, detected: false, width: 2560, height: 1440 });

    // Now point at a port nothing listens on -- a real refused connection,
    // not a simulated one.
    process.env.AGENT_DVR_BASE_URL = "http://127.0.0.1:1/";
    const unreachable = await serveCameraObservability(observabilityRequest("", randomUUID()), randomUUID());
    expect(unreachable.status).toBe(200); // the main response must not fail just because this one probe could not reach its upstream
    const unreachableBody = await unreachable.json();
    expect(unreachableBody.backend_video).toBeNull();
  });
});
