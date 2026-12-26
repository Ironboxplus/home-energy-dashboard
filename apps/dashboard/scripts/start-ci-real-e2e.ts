import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { copyFileSync, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { dotNetTicksFromUnixMillis } from "@/domain/camera/dotnet-ticks";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { CameraNarrativeRepository } from "@/server/db/repositories/camera-narrative-repository";
import { DeviceAccessRepository } from "@/server/db/repositories/device-access-repository";

const execFileAsync = promisify(execFile);

const DASHBOARD_PORT = Number(process.env.CI_E2E_DASHBOARD_PORT ?? "3100");
const TURN_PORT = Number(process.env.CI_E2E_TURN_PORT ?? "3478");
const GO2RTC_API_PORT = Number(process.env.CI_E2E_GO2RTC_API_PORT ?? "11984");
const GO2RTC_RTSP_PORT = Number(process.env.CI_E2E_GO2RTC_RTSP_PORT ?? "18554");
const GO2RTC_UDP_PORT = Number(process.env.CI_E2E_GO2RTC_UDP_PORT ?? "18555");
const FAULT_PROXY_PORT = Number(process.env.CI_E2E_FAULT_PROXY_PORT ?? "11985");
const FAULT_CONTROL_PORT = Number(process.env.CI_E2E_FAULT_CONTROL_PORT ?? "11986");
const AGENT_DVR_PORT = Number(process.env.CI_E2E_AGENT_DVR_PORT ?? "18090");
const AGENT_DVR_CONTROL_PORT = Number(process.env.CI_E2E_AGENT_DVR_CONTROL_PORT ?? "18091");

const TURN_SECRET = "ci-real-e2e-turn-secret";
const TURN_URL = `turn:127.0.0.1:${TURN_PORT}?transport=udp`;
const CAMERA_PASSWORD = "ci-real-e2e-camera-password";
const INGEST_TOKEN = "ci-real-e2e-ingest-token";
const SESSION_SECRET = "ci-real-e2e-session-secret-0123456789abcdef";
const DVR_USERNAME = "ci-real-e2e-dvr-user";
const DVR_PASSWORD = "ci-real-e2e-dvr-pass";
const MAX_RECORDED_BODY_BYTES = 64 * 1024;

interface FaultProxyRule {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  pathPrefix?: string;
  delayMs?: number;
  status?: number;
  times?: number;
}

interface ActiveFaultRule extends FaultProxyRule {
  remaining?: number;
}

interface FaultProxyRequestEntry {
  method: string;
  path: string;
  status: number | null;
  headers: Record<string, string>;
  body: string | null;
  aborted: boolean;
  forwarded: boolean;
}

interface AgentDvrEventConfig {
  filename: string;
  startMs: number;
  durationSeconds: number;
  sizeBytes?: number;
}

interface AgentDvrState {
  events: AgentDvrEventConfig[];
  online: boolean;
  recording: boolean;
  failStatus: number | null;
}

function agentDvrTicks(startMs: number): string {
  const subMillisecondTicks = BigInt(1 + (Math.abs(Math.trunc(startMs)) % 9_999));
  return (dotNetTicksFromUnixMillis(startMs) + subMillisecondTicks).toString();
}

function resolveGo2rtcBinary(cwd: string): string {
  const candidates = [
    process.env.CI_GO2RTC_BIN,
    resolve(cwd, "../go2rtc/go2rtc"),
    resolve(cwd, "../go2rtc/go2rtc.exe"),
  ].filter((value): value is string => Boolean(value && value.trim().length > 0));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`start-ci-real-e2e: go2rtc binary not found (checked: ${candidates.join(", ")})`);
}

async function probeStunServer(host: string, port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise<boolean>((resolveProbe) => {
    const socket = createSocket("udp4");
    const txId = randomBytes(12);
    const req = Buffer.alloc(20);
    req.writeUInt16BE(0x0001, 0); // Binding Request
    req.writeUInt16BE(0x0000, 2); // Length 0
    req.writeUInt32BE(0x2112a442, 4); // RFC 5389 magic cookie
    txId.copy(req, 8);

    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // ignore
      }
      resolveProbe(ok);
    };

    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.on("error", () => finish(false));
    socket.on("message", (msg) => {
      const ok = msg.length >= 20 && msg.readUInt16BE(0) === 0x0101 && msg.readUInt32BE(4) === 0x2112a442;
      finish(ok);
    });
    socket.send(req, port, host, (err) => {
      if (err) finish(false);
    });
  });
}

async function waitForHttp200(url: string, timeoutMs: number, checkFatal?: () => string | null): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const fatal = checkFatal?.();
    if (fatal) throw new Error(fatal);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1_500), cache: "no-store" });
      if (res.status === 200) return;
    } catch {
      // keep polling
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for HTTP 200 from ${url} after ${timeoutMs}ms`);
}

async function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(payload));
}

async function generateRealRecording(targetPath: string, durationSeconds: number, colorSeed: number): Promise<number> {
  await mkdir(dirname(targetPath), { recursive: true });
  // Output an H.264 + AAC MP4 container (ftyp magic bytes) so go2rtc's ondemand
  // mp4Item serves real avc1+mp4a fMP4 segments for both copy and h264 variants
  // on headless Linux Chromium without requiring an NVIDIA GPU.
  await execFileAsync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=640x360:rate=15:duration=${durationSeconds}`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${440 + colorSeed * 110}:sample_rate=48000:duration=${durationSeconds}`,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-profile:v",
    "baseline",
    "-pix_fmt",
    "yuv420p",
    "-g",
    "15",
    "-c:a",
    "aac",
    "-ar",
    "48000",
    "-ac",
    "1",
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
    "-y",
    targetPath,
  ]);
  const info = await stat(targetPath);
  return info.size;
}

async function generateRealJpeg(targetPath: string, size = "640x360"): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  await execFileAsync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${size}:rate=1`,
    "-frames:v",
    "1",
    "-y",
    targetPath,
  ]);
}

function buildGo2rtcConfig(params: {
  apiPort: number;
  rtspPort: number;
  udpPort: number;
  recordingsDir: string;
  thumbnailsDir: string;
  operaDir: string;
}): string {
  const relay = `rtsp://127.0.0.1:${params.rtspPort}/cam158`;
  return [
    "api:",
    `  listen: ${JSON.stringify(`127.0.0.1:${params.apiPort}`)}`,
    "rtsp:",
    `  listen: ${JSON.stringify(`127.0.0.1:${params.rtspPort}`)}`,
    "webrtc:",
    `  listen: ${JSON.stringify(`:${params.udpPort}/udp`)}`,
    "  ice_servers: []",
    "  filters:",
    "    loopback: true",
    "    networks: [udp4]",
    "streams:",
    "  cam158: []",
    "  cam158_hd:",
    `    - ${JSON.stringify(relay)}`,
    "  cam158_1080:",
    `    - ${JSON.stringify(relay)}`,
    "  cam158_720:",
    `    - ${JSON.stringify(relay)}`,
    "  cam158_480:",
    `    - ${JSON.stringify(relay)}`,
    "  cam158_nvenc:",
    `    - ${JSON.stringify(relay)}`,
    "datasession:",
    "  max_sessions: 8",
    "  image_cache_mb: 32",
    "  image_max_concurrent: 4",
    "  roots:",
    `    recordings: ${JSON.stringify(params.recordingsDir)}`,
    `    thumbnails: ${JSON.stringify(params.thumbnailsDir)}`,
    `    opera: ${JSON.stringify(params.operaDir)}`,
    "",
  ].join("\n");
}

function startFaultProxyPair(targetApiUrl: string): Promise<{ proxyServer: Server; controlServer: Server }> {
  const target = new URL(targetApiUrl);
  let rules: ActiveFaultRule[] = [];
  const requests: FaultProxyRequestEntry[] = [];

  const matchRule = (method: string, path: string): ActiveFaultRule | null => {
    for (const rule of rules) {
      if (rule.remaining !== undefined && rule.remaining <= 0) continue;
      if (rule.method && rule.method !== method) continue;
      if (rule.pathPrefix && !path.startsWith(rule.pathPrefix)) continue;
      if (rule.remaining !== undefined) rule.remaining -= 1;
      return rule;
    }
    return null;
  };

  const proxyServer = createServer((incoming, response) => {
    const method = (incoming.method ?? "GET").toUpperCase();
    const path = incoming.url ?? "/";
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(incoming.headers)) {
      if (typeof v === "string") headers[k.toLowerCase()] = v;
    }

    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const bodyBuffer = Buffer.concat(chunks);
      const bodyText = bodyBuffer.byteLength <= MAX_RECORDED_BODY_BYTES ? bodyBuffer.toString("utf8") : null;
      const entry: FaultProxyRequestEntry = {
        method,
        path,
        status: null,
        headers,
        body: bodyText,
        aborted: false,
        forwarded: false,
      };
      requests.push(entry);

      const matched = matchRule(method, path);

      const proceed = () => {
        if (response.destroyed || response.writableEnded) {
          entry.aborted = true;
          return;
        }
        if (matched && matched.status !== undefined) {
          entry.status = matched.status;
          entry.forwarded = false;
          response.writeHead(matched.status, { "Content-Type": "text/plain" });
          response.end(`fault proxy injected HTTP ${matched.status}`);
          return;
        }

        entry.forwarded = true;
        const forwardHeaders: Record<string, string> = { ...headers, host: target.host };
        delete forwardHeaders["content-length"];

        const upstreamReq = httpRequest(
          {
            hostname: target.hostname,
            port: target.port,
            method,
            path,
            headers: { ...forwardHeaders, "content-length": String(bodyBuffer.byteLength) },
          },
          (upstreamRes) => {
            const resChunks: Buffer[] = [];
            upstreamRes.on("data", (chunk: Buffer) => resChunks.push(chunk));
            upstreamRes.on("end", () => {
              if (response.destroyed || response.writableEnded) {
                entry.aborted = true;
                return;
              }
              const statusCode = upstreamRes.statusCode ?? 502;
              entry.status = statusCode;
              const resBuffer = Buffer.concat(resChunks);
              const outHeaders: Record<string, string> = {};
              for (const [k, v] of Object.entries(upstreamRes.headers)) {
                if (typeof v === "string") outHeaders[k.toLowerCase()] = v;
              }
              delete outHeaders["transfer-encoding"];
              outHeaders["content-length"] = String(resBuffer.byteLength);
              response.writeHead(statusCode, outHeaders);
              response.end(resBuffer);
            });
          },
        );

        response.on("close", () => {
          if (!response.writableEnded) {
            entry.aborted = true;
            upstreamReq.destroy();
          }
        });

        upstreamReq.on("error", () => {
          if (!response.destroyed && !response.writableEnded) {
            entry.status = 502;
            response.writeHead(502, { "Content-Type": "text/plain" });
            response.end("fault proxy upstream error");
          }
        });

        upstreamReq.end(bodyBuffer);
      };

      const delayMs = matched?.delayMs ?? 0;
      if (delayMs > 0) {
        const timer = setTimeout(proceed, delayMs);
        response.on("close", () => {
          if (!response.writableEnded) {
            clearTimeout(timer);
            entry.aborted = true;
          }
        });
      } else {
        proceed();
      }
    });
  });

  const controlServer = createServer(async (incoming, response) => {
    const method = (incoming.method ?? "GET").toUpperCase();
    const url = new URL(incoming.url ?? "/", "http://127.0.0.1");

    if (method === "GET" && url.pathname === "/requests") {
      writeJson(response, 200, { requests });
      return;
    }
    if (method === "POST" && url.pathname === "/reset") {
      rules = [];
      requests.length = 0;
      response.writeHead(204);
      response.end();
      return;
    }
    if (method === "POST" && url.pathname === "/config") {
      try {
        const raw = (await readBodyBuffer(incoming)).toString("utf8");
        const parsed = JSON.parse(raw) as { rules?: FaultProxyRule[] };
        const incomingRules = Array.isArray(parsed.rules) ? parsed.rules : [];
        rules = incomingRules.map((rule) => ({
          ...rule,
          remaining: rule.times !== undefined ? rule.times : undefined,
        }));
        response.writeHead(204);
        response.end();
      } catch {
        writeJson(response, 400, { error: "invalid fault proxy config" });
      }
      return;
    }
    response.writeHead(404);
    response.end();
  });

  return Promise.all([
    new Promise<void>((ready) => proxyServer.listen(FAULT_PROXY_PORT, "127.0.0.1", ready)),
    new Promise<void>((ready) => controlServer.listen(FAULT_CONTROL_PORT, "127.0.0.1", ready)),
  ]).then(() => ({ proxyServer, controlServer }));
}

function startAgentDvrPair(
  defaultEvents: readonly AgentDvrEventConfig[],
  grabJpegBytes: Buffer,
): Promise<{ dvrServer: Server; controlServer: Server }> {
  const expectedAuth = `Basic ${Buffer.from(`${DVR_USERNAME}:${DVR_PASSWORD}`).toString("base64")}`;

  const cloneDefault = (): AgentDvrState => ({
    events: defaultEvents.map((ev) => ({ ...ev })),
    online: true,
    recording: false,
    failStatus: null,
  });

  let state: AgentDvrState = cloneDefault();

  const dvrServer = createServer((incoming, response) => {
    if (incoming.headers.authorization !== expectedAuth) {
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="AgentDVR"' });
      response.end("Unauthorized");
      return;
    }
    if (state.failStatus !== null) {
      response.writeHead(state.failStatus, { "Content-Type": "text/plain" });
      response.end(`Agent DVR injected HTTP ${state.failStatus}`);
      return;
    }

    const url = new URL(incoming.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/q/getObjects" || (url.pathname === "/command.cgi" && url.searchParams.get("cmd") === "getObjects")) {
      writeJson(response, 200, {
        objectList: [
          {
            id: 2,
            typeID: 2,
            data: {
              connected: state.online,
              online: state.online,
              recording: state.recording,
              detected: false,
              width: 1280,
              height: 720,
            },
          },
        ],
      });
      return;
    }

    if (url.pathname === "/q/getEvents" || url.pathname === "/q.json") {
      const enddate = url.searchParams.get("enddate");
      const rows = [...state.events]
        .sort((a, b) => b.startMs - a.startMs)
        .map((ev) => ({
          ot: 2,
          oid: 2,
          fn: ev.filename,
          c: agentDvrTicks(ev.startMs),
          d: ev.durationSeconds,
          dd: ev.durationSeconds,
          sb: ev.sizeBytes ?? 512_000,
          ca: 0,
          ai: 0,
        }))
        .filter((row) => (enddate === null ? true : BigInt(row.c) < BigInt(enddate)));
      writeJson(response, 200, { events: rows });
      return;
    }

    if (url.pathname === "/grab.jpg") {
      response.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store" });
      response.end(grabJpegBytes);
      return;
    }

    response.writeHead(404);
    response.end("{}");
  });

  const controlServer = createServer(async (incoming, response) => {
    const method = (incoming.method ?? "GET").toUpperCase();
    const url = new URL(incoming.url ?? "/", "http://127.0.0.1");

    if (method === "GET" && url.pathname === "/state") {
      writeJson(response, 200, state);
      return;
    }
    if (method === "POST" && url.pathname === "/reset") {
      state = cloneDefault();
      response.writeHead(204);
      response.end();
      return;
    }
    if (method === "POST" && url.pathname === "/config") {
      try {
        const raw = (await readBodyBuffer(incoming)).toString("utf8");
        const patch = JSON.parse(raw) as Partial<AgentDvrState>;
        if (Array.isArray(patch.events)) state.events = patch.events.map((ev) => ({ ...ev }));
        if (typeof patch.online === "boolean") state.online = patch.online;
        if (typeof patch.recording === "boolean") state.recording = patch.recording;
        if (patch.failStatus === null || typeof patch.failStatus === "number") state.failStatus = patch.failStatus;
        response.writeHead(204);
        response.end();
      } catch {
        writeJson(response, 400, { error: "invalid agent dvr control config" });
      }
      return;
    }
    response.writeHead(404);
    response.end();
  });

  return Promise.all([
    new Promise<void>((ready) => dvrServer.listen(AGENT_DVR_PORT, "127.0.0.1", ready)),
    new Promise<void>((ready) => controlServer.listen(AGENT_DVR_CONTROL_PORT, "127.0.0.1", ready)),
  ]).then(() => ({ dvrServer, controlServer }));
}

async function stopProcess(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      done();
    }, 2_500);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      done();
    }
  });
}

async function main(): Promise<void> {
  const cwd = process.cwd();
  const runtimeDir = await mkdtemp(join(tmpdir(), "ci-real-e2e-"));
  const recordingsDir = join(runtimeDir, "recordings");
  const thumbnailsDir = join(runtimeDir, "thumbnails");
  const operaDir = join(runtimeDir, "opera");
  await Promise.all([mkdir(recordingsDir, { recursive: true }), mkdir(thumbnailsDir, { recursive: true }), mkdir(operaDir, { recursive: true })]);

  let coturnProc: ChildProcess | null = null;
  let go2rtcProc: ChildProcess | null = null;
  let ffmpegProc: ChildProcess | null = null;
  let nextProc: ChildProcess | null = null;
  const servers: Server[] = [];
  let shuttingDown = false;

  const cleanup = async (exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    await Promise.all([stopProcess(nextProc), stopProcess(ffmpegProc), stopProcess(go2rtcProc), stopProcess(coturnProc)]);
    await Promise.all(servers.map((server) => new Promise<void>((closed) => server.close(() => closed()))));
    await rm(runtimeDir, { recursive: true, force: true }).catch(() => undefined);
    process.exit(exitCode);
  };

  process.on("SIGINT", () => void cleanup(0));
  process.on("SIGTERM", () => void cleanup(0));

  try {
    // 1. Start real coturn on 127.0.0.1:3478 (if not already running).
    const alreadyListening = await probeStunServer("127.0.0.1", TURN_PORT, 300);
    if (!alreadyListening) {
      let coturnLog = "";
      coturnProc = spawn(
        "turnserver",
        [
          "-c",
          "/dev/null",
          "--use-auth-secret",
          `--static-auth-secret=${TURN_SECRET}`,
          "--listening-ip=127.0.0.1",
          "--relay-ip=127.0.0.1",
          `--listening-port=${TURN_PORT}`,
          "--min-port=49152",
          "--max-port=49600",
          "--allow-loopback-peers",
          "--no-tls",
          "--no-dtls",
          "--no-cli",
          "--realm=ci-e2e",
          "--log-file=stdout",
          `--pidfile=${join(runtimeDir, "coturn.pid")}`,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      coturnProc.stdout?.on("data", (chunk: Buffer) => {
        coturnLog += chunk.toString("utf8");
      });
      coturnProc.stderr?.on("data", (chunk: Buffer) => {
        coturnLog += chunk.toString("utf8");
      });

      const turnDeadline = Date.now() + 10_000;
      let turnReady = false;
      while (Date.now() < turnDeadline) {
        if (coturnProc.exitCode !== null) {
          throw new Error(`coturn exited early (${coturnProc.exitCode}):\n${coturnLog}`);
        }
        if (await probeStunServer("127.0.0.1", TURN_PORT, 300)) {
          turnReady = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!turnReady) {
        throw new Error(`coturn did not answer STUN on 127.0.0.1:${TURN_PORT} within 10s:\n${coturnLog}`);
      }
    }

    // 2. Generate real recordings (18s, 12s, plus a 12s recording with NO thumbnail file) and real JPEG thumbnails via ffmpeg.
    const rec1Name = "2_ci_recording_1.mkv";
    const rec2Name = "2_ci_recording_2.mkv";
    const recNoThumbName = "2_ci_recording_nothumb.mkv";
    const thumbnailFilename = "2_ci_thumb_1.jpg";
    const [rec1Size, rec2Size] = await Promise.all([
      generateRealRecording(join(recordingsDir, rec1Name), 18, 0),
      generateRealRecording(join(recordingsDir, rec2Name), 12, 1),
      generateRealRecording(join(recordingsDir, recNoThumbName), 12, 2),
      generateRealJpeg(join(recordingsDir, "thumbs", "2_ci_recording_1_large.jpg")),
      generateRealJpeg(join(recordingsDir, "thumbs", "2_ci_recording_2_large.jpg")),
      generateRealJpeg(join(thumbnailsDir, thumbnailFilename)),
      generateRealJpeg(join(thumbnailsDir, "2_ci_thumb_2.jpg")),
      generateRealJpeg(join(runtimeDir, "grab.jpg")),
    ]);
    const grabJpegBytes = await readFile(join(runtimeDir, "grab.jpg"));

    const nowMs = Date.now();
    const rec1StartMs = nowMs - 2 * 60 * 60 * 1000;
    const rec2StartMs = nowMs - 1 * 60 * 60 * 1000;
    const defaultEvents: AgentDvrEventConfig[] = [
      { filename: rec1Name, startMs: rec1StartMs, durationSeconds: 18, sizeBytes: rec1Size },
      { filename: rec2Name, startMs: rec2StartMs, durationSeconds: 12, sizeBytes: rec2Size },
    ];

    // 3. Write go2rtc.yaml and spawn real go2rtc.
    const go2rtcBin = resolveGo2rtcBinary(cwd);
    const go2rtcConfigPath = join(runtimeDir, "go2rtc.yaml");
    await writeFile(
      go2rtcConfigPath,
      buildGo2rtcConfig({
        apiPort: GO2RTC_API_PORT,
        rtspPort: GO2RTC_RTSP_PORT,
        udpPort: GO2RTC_UDP_PORT,
        recordingsDir,
        thumbnailsDir,
        operaDir,
      }),
      "utf8",
    );

    const go2rtcApiUrl = `http://127.0.0.1:${GO2RTC_API_PORT}`;
    let go2rtcLog = "";
    go2rtcProc = spawn(go2rtcBin, ["-config", go2rtcConfigPath], { stdio: ["ignore", "pipe", "pipe"] });
    go2rtcProc.stdout?.on("data", (chunk: Buffer) => {
      go2rtcLog += chunk.toString("utf8");
    });
    go2rtcProc.stderr?.on("data", (chunk: Buffer) => {
      go2rtcLog += chunk.toString("utf8");
    });
    await waitForHttp200(`${go2rtcApiUrl}/api/streams`, 15_000, () =>
      go2rtcProc?.exitCode !== null ? `go2rtc exited early (${go2rtcProc?.exitCode}):\n${go2rtcLog}` : null,
    );

    // 4. Spawn continuous real ffmpeg RTSP stream pushing H.264 + Opus into cam158.
    const startLivePublisher = () => {
      const proc = spawn(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "warning",
          "-re",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=640x360:rate=15",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=48000",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-tune",
          "zerolatency",
          "-profile:v",
          "baseline",
          "-pix_fmt",
          "yuv420p",
          "-g",
          "15",
          "-keyint_min",
          "15",
          "-c:a",
          "libopus",
          "-ar",
          "48000",
          "-ac",
          "2",
          "-f",
          "rtsp",
          "-rtsp_transport",
          "tcp",
          `rtsp://127.0.0.1:${GO2RTC_RTSP_PORT}/cam158`,
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      proc.on("exit", () => {
        if (!shuttingDown) {
          ffmpegProc = startLivePublisher();
        }
      });
      return proc;
    };
    ffmpegProc = startLivePublisher();

    const feedDeadline = Date.now() + 15_000;
    let feedReady = false;
    while (Date.now() < feedDeadline) {
      try {
        const res = await fetch(`${go2rtcApiUrl}/api/streams?src=cam158`, { signal: AbortSignal.timeout(1_500), cache: "no-store" });
        if (res.ok) {
          const json = (await res.json()) as { producers?: unknown[] };
          if (Array.isArray(json.producers) && json.producers.length > 0) {
            feedReady = true;
            break;
          }
        }
      } catch {
        // keep polling
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!feedReady) {
      throw new Error(`ffmpeg RTSP publisher never connected to go2rtc cam158:\n${go2rtcLog}`);
    }

    // 5. Start transparent fault proxy + control API.
    const { proxyServer, controlServer: faultControlServer } = await startFaultProxyPair(go2rtcApiUrl);
    servers.push(proxyServer, faultControlServer);

    // 6. Start real local Agent DVR HTTP server + control API.
    const { dvrServer, controlServer: dvrControlServer } = await startAgentDvrPair(defaultEvents, grabJpegBytes);
    servers.push(dvrServer, dvrControlServer);

    // 7. Prepare local example configs, secret files, fresh SQLite DB, and sessions.
    const configCopies: Array<[string, string]> = [
      ["config/entity-map.example.json", "config/entity-map.local.json"],
      ["config/solar-config.example.json", "config/solar-config.local.json"],
      ["config/weather-config.example.json", "config/weather-config.local.json"],
    ];
    for (const [src, dst] of configCopies) {
      if (!existsSync(resolve(cwd, dst))) {
        copyFileSync(resolve(cwd, src), resolve(cwd, dst));
      }
    }

    const sessionSecretFile = join(runtimeDir, "session-secret.txt");
    const cameraPasswordFile = join(runtimeDir, "camera-password.txt");
    const ingestTokenFile = join(runtimeDir, "ingest-token.txt");
    const turnSecretFile = join(runtimeDir, "turn-secret.txt");
    const dvrCredsFile = join(runtimeDir, "agent-dvr-creds.json");
    const dbPath = join(runtimeDir, "home-energy-ci-e2e.db");
    const obsDbPath = join(runtimeDir, "home-energy-ci-e2e-obs.db");
    const migrationsDir = resolve(cwd, "migrations");

    await Promise.all([
      writeFile(sessionSecretFile, `${SESSION_SECRET}\n`, { mode: 0o600 }),
      writeFile(cameraPasswordFile, `${CAMERA_PASSWORD}\n`, { mode: 0o600 }),
      writeFile(ingestTokenFile, `${INGEST_TOKEN}\n`, { mode: 0o600 }),
      writeFile(turnSecretFile, `${TURN_SECRET}\n`, { mode: 0o600 }),
      writeFile(dvrCredsFile, JSON.stringify({ username: DVR_USERNAME, password: DVR_PASSWORD }), { mode: 0o600 }),
    ]);

    const database = createDatabase(dbPath);
    let sessionToken = "";
    let managerSessionToken = "";
    let sessionExpiresAt = "";
    try {
      migrateDatabase(database, migrationsDir);
      const accessRepo = new DeviceAccessRepository(database, SESSION_SECRET);
      const viewer = accessRepo.createPasswordSession("CI Real E2E Viewer", new Date(nowMs));
      const manager = accessRepo.createPasswordSession("CI Real E2E Manager", new Date(nowMs));
      sessionToken = viewer.token;
      sessionExpiresAt = viewer.expiresAt;
      managerSessionToken = manager.token;

      const narrativeRepo = new CameraNarrativeRepository(database);
      narrativeRepo.upsertEvent({
        objectId: 2,
        eventStart: new Date(rec1StartMs).toISOString(),
        eventEnd: new Date(rec1StartMs + 18_000).toISOString(),
        summary: "门口有人经过",
        confidence: 0.92,
        thumbnailFilename,
        modelVersion: "ci-e2e",
        generatedAt: new Date(nowMs).toISOString(),
      });
    } finally {
      database.close();
    }

    const baseUrl = `http://127.0.0.1:${DASHBOARD_PORT}`;
    const faultProxyUrl = `http://127.0.0.1:${FAULT_PROXY_PORT}`;
    const faultControlUrl = `http://127.0.0.1:${FAULT_CONTROL_PORT}`;
    const agentDvrUrl = `http://127.0.0.1:${AGENT_DVR_PORT}`;
    const agentDvrControlUrl = `http://127.0.0.1:${AGENT_DVR_CONTROL_PORT}`;

    const envVars: Record<string, string> = {
      DASHBOARD_DB_PATH: dbPath,
      DASHBOARD_OBSERVABILITY_DB_PATH: obsDbPath,
      DASHBOARD_MIGRATIONS_DIR: migrationsDir,
      DASHBOARD_ENTITY_MAP_PATH: resolve(cwd, "config/entity-map.local.json"),
      DASHBOARD_SOLAR_CONFIG_PATH: resolve(cwd, "config/solar-config.local.json"),
      DASHBOARD_WEATHER_CONFIG_PATH: resolve(cwd, "config/weather-config.local.json"),
      DASHBOARD_PUBLIC_ORIGIN: baseUrl,
      DASHBOARD_SESSION_SECRET_FILE: sessionSecretFile,
      DASHBOARD_CAMERA_PASSWORD_FILE: cameraPasswordFile,
      CAMERA_NARRATIVE_INGEST_TOKEN_FILE: ingestTokenFile,
      CAMERA_SIGNAL_RUNG0_URL: `${faultProxyUrl}/api/webrtc?src=cam158`,
      CAMERA_SIGNAL_RUNG1_URL: `${faultProxyUrl}/api/webrtc?src=cam158_nvenc`,
      CAMERA_DATA_SIGNAL_URL: `${faultProxyUrl}/api/datasession`,
      CAMERA_SIGNAL_TIMEOUT_MS: "20000",
      CAMERA_TURN_URLS: TURN_URL,
      OPERA_TURN_SECRET_FILE: turnSecretFile,
      OPERA_TURN_TTL_SECONDS: "600",
      AGENT_DVR_BASE_URL: agentDvrUrl,
      AGENT_DVR_CREDENTIALS_FILE: dvrCredsFile,
      AGENT_DVR_TIMEOUT_MS: "5000",
      BROWSER_TELEMETRY_WRITE_LIMIT: "10000",
      REALTIME_ENABLED: "0",
      WEATHER_ENABLED: "0",
    };

    const envLocalText = `${Object.entries(envVars)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n")}\n`;
    await writeFile(resolve(cwd, ".env.local"), envLocalText, "utf8");

    // 7b. Seed the captured Home Assistant energy snapshot into the disposable
    // CI SQLite DB so `/` renders all homepage domain cards (including
    // `domain-card-camera`) instead of the uninitialized onboarding view.
    await execFileAsync(
      process.execPath,
      ["--conditions=react-server", "--import", "tsx", "scripts/seed-captured-cache.ts"],
      {
        cwd,
        env: {
          ...process.env,
          ...envVars,
          NODE_ENV: "development",
          DASHBOARD_SEED_CONFIRM: "seed-local-dev-db",
        },
      },
    );

    const runtimeJson = {
      baseUrl,
      go2rtcApiUrl,
      faultProxyUrl,
      faultControlUrl,
      agentDvrUrl,
      agentDvrControlUrl,
      dbPath,
      cameraPassword: CAMERA_PASSWORD,
      ingestToken: INGEST_TOKEN,
      sessionToken,
      managerSessionToken,
      turnUrl: TURN_URL,
      turnSecret: TURN_SECRET,
      recordingFilenames: [rec1Name, rec2Name],
      recordingWithoutThumbnailFilename: recNoThumbName,
      thumbnailFilename,
    };

    const legacySessionPath = resolve(cwd, ".local-secrets/e2e-camera-session.json");
    await mkdir(dirname(legacySessionPath), { recursive: true });
    await writeFile(legacySessionPath, `${JSON.stringify({ token: sessionToken, expiresAt: sessionExpiresAt }, null, 2)}\n`, "utf8");

    // 8. Start real `next start` directly via Node (no shell wrapper) and wait for readiness.
    const nextBin = resolve(cwd, "node_modules/next/dist/bin/next");
    nextProc = spawn(process.execPath, [nextBin, "start", "-p", String(DASHBOARD_PORT), "-H", "127.0.0.1"], {
      cwd,
      env: { ...process.env, ...envVars, NODE_ENV: "production" },
      stdio: "inherit",
    });
    nextProc.on("exit", (code) => {
      if (!shuttingDown) {
        process.stderr.write(`start-ci-real-e2e: next start exited unexpectedly with code ${code ?? 1}\n`);
        void cleanup(code ?? 1);
      }
    });

    await waitForHttp200(`${baseUrl}/api/v1/health/live`, 30_000, () =>
      nextProc?.exitCode !== null ? `next start exited early with code ${nextProc?.exitCode}` : null,
    );

    // Fail fast if `/` does not render the camera domain card.
    const homeRes = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(10_000), cache: "no-store" });
    const homeHtml = await homeRes.text();
    if (homeRes.status !== 200 || !homeHtml.includes("domain-card-camera")) {
      throw new Error(`start-ci-real-e2e: GET / answered ${homeRes.status} without domain-card-camera (length=${homeHtml.length})`);
    }

    const defaultRuntimePath = resolve(cwd, ".local-secrets/ci-e2e-runtime.json");
    const runtimePaths = new Set<string>([defaultRuntimePath]);
    if (process.env.CI_E2E_RUNTIME_FILE) {
      runtimePaths.add(resolve(cwd, process.env.CI_E2E_RUNTIME_FILE));
    }
    for (const filePath of runtimePaths) {
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, `${JSON.stringify(runtimeJson, null, 2)}\n`, "utf8");
    }

    process.stdout.write(`CI_REAL_E2E_READY ${baseUrl}\n`);
  } catch (error) {
    process.stderr.write(`start-ci-real-e2e failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    await cleanup(1);
  }
}

void main();
