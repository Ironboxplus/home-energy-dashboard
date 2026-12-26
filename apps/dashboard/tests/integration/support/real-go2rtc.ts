import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface RealGo2rtcDatasessionOptions {
  readonly recordingsDir?: string;
  readonly thumbnailsDir?: string;
  readonly operaDir?: string;
  readonly jellyfinUrl?: string;
  readonly maxSessions?: number;
}

export interface StartRealGo2rtcOptions {
  /** Custom stream definitions for go2rtc.yaml. Defaults to the full camera tier set. */
  readonly streams?: Readonly<Record<string, readonly string[]>>;
  /** When true (default), spawns real ffmpeg pushing H.264 + Opus RTSP into cam158. */
  readonly withMediaFeed?: boolean;
  /** Optional datasession roots / http_images configuration. */
  readonly withDatasession?: RealGo2rtcDatasessionOptions;
}

export interface RealGo2rtcHandle {
  readonly apiUrl: string;
  readonly rtspPort: number;
  readonly udpPort: number;
  readonly tempDir: string;
  getStreamSnapshot(src: string): Promise<{ producers?: unknown[]; consumers?: Array<{ id?: number; feedback?: { candidate_types?: { local?: string; remote?: string } } }> } | null>;
  deleteResource(locationPath: string): Promise<number>;
  getResource(locationPath: string): Promise<number>;
  stop(): Promise<void>;
}

export interface RecordedProxyCall {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly status: number;
  readonly responseHeaders: Readonly<Record<string, string>>;
}

export interface ObservingProxyFault {
  readonly postDelayMs?: number;
  readonly failNextStatus?: number | null;
  readonly stripLocation?: boolean;
}

export interface Go2rtcObservingProxy {
  readonly baseUrl: string;
  readonly calls: RecordedProxyCall[];
  setFault(fault: ObservingProxyFault): void;
  reset(): void;
  close(): Promise<void>;
}

export function resolveGo2rtcBinary(): string {
  const candidates = [
    process.env.CI_GO2RTC_BIN,
    resolve(process.cwd(), "../go2rtc/go2rtc"),
    resolve(process.cwd(), "../go2rtc/go2rtc.exe"),
  ].filter((value): value is string => Boolean(value && value.trim().length > 0));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Real go2rtc binary not found. Set CI_GO2RTC_BIN or build apps/go2rtc first (checked: ${candidates.join(", ")}).`,
  );
}

export function resolveCiTurnConfig(): { readonly url: string; readonly secret: string } {
  return {
    url: process.env.CI_TURN_URL?.trim() || "turn:127.0.0.1:3478?transport=udp",
    secret: process.env.CI_TURN_SECRET?.trim() || "ci-real-e2e-turn-secret",
  };
}

export async function findFreeTcpPort(): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const srv = createTcpServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

export async function findFreeUdpPort(): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const sock = createSocket("udp4");
    sock.on("error", reject);
    sock.bind(0, "127.0.0.1", () => {
      const port = sock.address().port;
      sock.close(() => resolvePort(port));
    });
  });
}

async function stopChildProcess(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    const forceTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already dead
      }
      done();
    }, 2_000);
    child.once("exit", () => {
      clearTimeout(forceTimer);
      done();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(forceTimer);
      done();
    }
  });
}

async function waitForHttpReady(url: string, timeoutMs: number, isDead: () => string | null): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const deadReason = isDead();
    if (deadReason) throw new Error(deadReason);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1_000), cache: "no-store" });
      if (res.ok) return;
    } catch {
      // keep polling
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${url} after ${timeoutMs}ms`);
}

function buildGo2rtcYaml(params: {
  apiPort: number;
  rtspPort: number;
  udpPort: number;
  streams: Readonly<Record<string, readonly string[]>>;
  datasession?: RealGo2rtcDatasessionOptions;
}): string {
  const lines: string[] = [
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
  ];

  const streamEntries = Object.entries(params.streams);
  if (streamEntries.length === 0) {
    lines.push("  _placeholder: []");
  } else {
    for (const [name, sources] of streamEntries) {
      if (sources.length === 0) {
        lines.push(`  ${name}: []`);
      } else {
        lines.push(`  ${name}:`);
        for (const source of sources) {
          lines.push(`    - ${JSON.stringify(source)}`);
        }
      }
    }
  }

  if (params.datasession) {
    lines.push("datasession:");
    lines.push(`  max_sessions: ${params.datasession.maxSessions ?? 8}`);
    lines.push("  image_cache_mb: 16");
    lines.push("  image_max_concurrent: 2");
    const roots: Array<[string, string]> = [];
    if (params.datasession.recordingsDir) roots.push(["recordings", params.datasession.recordingsDir]);
    if (params.datasession.thumbnailsDir) roots.push(["thumbnails", params.datasession.thumbnailsDir]);
    if (params.datasession.operaDir) roots.push(["opera", params.datasession.operaDir]);
    if (roots.length > 0) {
      lines.push("  roots:");
      for (const [key, dir] of roots) {
        lines.push(`    ${key}: ${JSON.stringify(dir)}`);
      }
    }
    if (params.datasession.jellyfinUrl) {
      lines.push("  http_images:");
      lines.push(`    jellyfin: ${JSON.stringify(params.datasession.jellyfinUrl)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export async function startRealGo2rtc(options: StartRealGo2rtcOptions = {}): Promise<RealGo2rtcHandle> {
  const bin = resolveGo2rtcBinary();
  const [apiPort, rtspPort, udpPort] = await Promise.all([findFreeTcpPort(), findFreeTcpPort(), findFreeUdpPort()]);
  const tempDir = await mkdtemp(join(tmpdir(), "real-go2rtc-"));
  const withMediaFeed = options.withMediaFeed ?? true;

  const defaultStreams: Record<string, string[]> = {
    cam158: [],
    cam158_hd: [`rtsp://127.0.0.1:${rtspPort}/cam158`],
    cam158_1080: [`rtsp://127.0.0.1:${rtspPort}/cam158`],
    cam158_720: [`rtsp://127.0.0.1:${rtspPort}/cam158`],
    cam158_480: [`rtsp://127.0.0.1:${rtspPort}/cam158`],
    cam158_nvenc: [`rtsp://127.0.0.1:${rtspPort}/cam158`],
  };

  const configPath = join(tempDir, "go2rtc.yaml");
  await writeFile(
    configPath,
    buildGo2rtcYaml({
      apiPort,
      rtspPort,
      udpPort,
      streams: options.streams ?? defaultStreams,
      datasession: options.withDatasession,
    }),
    "utf8",
  );

  let go2rtcStderr = "";
  const go2rtcProc = spawn(bin, ["-config", configPath], { stdio: ["ignore", "pipe", "pipe"] });
  go2rtcProc.stderr?.on("data", (chunk: Buffer) => {
    go2rtcStderr += chunk.toString("utf8");
  });
  go2rtcProc.stdout?.on("data", (chunk: Buffer) => {
    go2rtcStderr += chunk.toString("utf8");
  });

  const apiUrl = `http://127.0.0.1:${apiPort}`;
  let ffmpegProc: ChildProcess | null = null;

  try {
    await waitForHttpReady(`${apiUrl}/api/streams`, 10_000, () =>
      go2rtcProc.exitCode !== null ? `go2rtc exited early with code ${go2rtcProc.exitCode}:\n${go2rtcStderr}` : null,
    );

    if (withMediaFeed) {
      let ffmpegStderr = "";
      ffmpegProc = spawn(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "warning",
          "-re",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=320x180:rate=15",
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
          `rtsp://127.0.0.1:${rtspPort}/cam158`,
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      ffmpegProc.stderr?.on("data", (chunk: Buffer) => {
        ffmpegStderr += chunk.toString("utf8");
      });

      const feedDeadline = Date.now() + 12_000;
      let published = false;
      while (Date.now() < feedDeadline) {
        if (ffmpegProc.exitCode !== null) {
          throw new Error(`ffmpeg RTSP publisher exited early (${ffmpegProc.exitCode}):\n${ffmpegStderr}`);
        }
        try {
          const res = await fetch(`${apiUrl}/api/streams?src=cam158`, { signal: AbortSignal.timeout(1_000), cache: "no-store" });
          if (res.ok) {
            const json = (await res.json()) as { producers?: unknown[] };
            if (Array.isArray(json.producers) && json.producers.length > 0) {
              published = true;
              break;
            }
          }
        } catch {
          // keep polling
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!published) {
        throw new Error(`Timed out waiting for ffmpeg RTSP feed on cam158:\n${ffmpegStderr}\n${go2rtcStderr}`);
      }
    }
  } catch (error) {
    await stopChildProcess(ffmpegProc);
    await stopChildProcess(go2rtcProc);
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  return {
    apiUrl,
    rtspPort,
    udpPort,
    tempDir,
    async getStreamSnapshot(src: string) {
      const res = await fetch(`${apiUrl}/api/streams?src=${encodeURIComponent(src)}`, {
        signal: AbortSignal.timeout(2_000),
        cache: "no-store",
      });
      if (!res.ok) return null;
      return (await res.json()) as {
        producers?: unknown[];
        consumers?: Array<{ id?: number; feedback?: { candidate_types?: { local?: string; remote?: string } } }>;
      };
    },
    async deleteResource(locationPath: string): Promise<number> {
      const res = await fetch(new URL(locationPath, apiUrl), {
        method: "DELETE",
        signal: AbortSignal.timeout(3_000),
        cache: "no-store",
      });
      return res.status;
    },
    async getResource(locationPath: string): Promise<number> {
      const res = await fetch(new URL(locationPath, apiUrl), {
        method: "GET",
        signal: AbortSignal.timeout(3_000),
        cache: "no-store",
      });
      return res.status;
    },
    async stop() {
      await stopChildProcess(ffmpegProc);
      await stopChildProcess(go2rtcProc);
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

/**
 * Transparent HTTP reverse proxy sitting in front of a REAL go2rtc process.
 * It never fabricates SDP/WHEP/datasession responses: every request is
 * forwarded to real go2rtc unless an explicit transport fault is configured
 * for a fault-injection test, while recording the exact headers/bodies that
 * crossed the wire.
 */
export async function startGo2rtcObservingProxy(targetApiUrl: string): Promise<Go2rtcObservingProxy> {
  const target = new URL(targetApiUrl);
  const calls: RecordedProxyCall[] = [];
  let fault: ObservingProxyFault = {};

  const server: Server = createServer((incoming, response) => {
    const method = (incoming.method ?? "GET").toUpperCase();
    const rawUrl = incoming.url ?? "/";
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const bodyBuffer = Buffer.concat(chunks);
      const body = bodyBuffer.toString("utf8");
      const reqHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(incoming.headers)) {
        if (typeof value === "string") reqHeaders[key] = value;
      }

      if (method === "POST" && fault.failNextStatus != null) {
        const status = fault.failNextStatus;
        fault = { ...fault, failNextStatus: null };
        calls.push({ method, url: rawUrl, headers: reqHeaders, body, status, responseHeaders: {} });
        response.writeHead(status, { "Content-Type": "text/plain" });
        response.end(`injected HTTP ${status}`);
        return;
      }

      const forward = () => {
        if (response.destroyed || response.writableEnded) return;
        const forwardHeaders: Record<string, string> = { ...reqHeaders, host: target.host };
        delete forwardHeaders["content-length"];

        const upstreamReq = httpRequest(
          {
            hostname: target.hostname,
            port: target.port,
            method,
            path: rawUrl,
            headers: { ...forwardHeaders, "content-length": String(bodyBuffer.byteLength) },
          },
          (upstreamRes) => {
            const resChunks: Buffer[] = [];
            upstreamRes.on("data", (chunk: Buffer) => resChunks.push(chunk));
            upstreamRes.on("end", () => {
              const resBuffer = Buffer.concat(resChunks);
              const resHeaders: Record<string, string> = {};
              for (const [key, value] of Object.entries(upstreamRes.headers)) {
                if (typeof value === "string") resHeaders[key.toLowerCase()] = value;
              }
              delete resHeaders["transfer-encoding"];
              resHeaders["content-length"] = String(resBuffer.byteLength);
              if (fault.stripLocation) {
                delete resHeaders.location;
              }
              const status = upstreamRes.statusCode ?? 502;
              calls.push({ method, url: rawUrl, headers: reqHeaders, body, status, responseHeaders: resHeaders });
              if (!response.destroyed && !response.writableEnded) {
                response.writeHead(status, resHeaders);
                response.end(resBuffer);
              }
            });
          },
        );

        // Propagate premature client disconnect to real go2rtc so r.Context() cancels immediately.
        response.on("close", () => {
          if (!response.writableEnded) {
            upstreamReq.destroy();
          }
        });

        upstreamReq.on("error", () => {
          if (!response.destroyed && !response.writableEnded) {
            response.writeHead(502, { "Content-Type": "text/plain" });
            response.end("upstream error");
          }
        });

        upstreamReq.end(bodyBuffer);
      };

      const delayMs = method === "POST" ? (fault.postDelayMs ?? 0) : 0;
      if (delayMs > 0) {
        const timer = setTimeout(forward, delayMs);
        response.on("close", () => {
          if (!response.writableEnded) clearTimeout(timer);
        });
      } else {
        forward();
      }
    });
  });

  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    baseUrl,
    calls,
    setFault(next: ObservingProxyFault) {
      fault = { ...next };
    },
    reset() {
      calls.length = 0;
      fault = {};
    },
    async close() {
      await new Promise<void>((closed) => server.close(() => closed()));
    },
  };
}

function randomFingerprint(): string {
  const bytes = randomBytes(32);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0").toUpperCase()).join(":");
}

export function createValidWhepOfferSdp(options: { readonly withAudio?: boolean } = {}): string {
  const withAudio = options.withAudio ?? true;
  const ufrag = randomBytes(4).toString("hex");
  const pwd = randomBytes(12).toString("hex");
  const fp = randomFingerprint();
  const lines = [
    "v=0",
    "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    withAudio ? "a=group:BUNDLE 0 1" : "a=group:BUNDLE 0",
    "a=msid-semantic: WMS",
    "m=video 9 UDP/TLS/RTP/SAVPF 96",
    "c=IN IP4 0.0.0.0",
    "a=rtcp:9 IN IP4 0.0.0.0",
    `a=ice-ufrag:${ufrag}`,
    `a=ice-pwd:${pwd}`,
    "a=ice-options:trickle",
    `a=fingerprint:sha-256 ${fp}`,
    "a=setup:actpass",
    "a=mid:0",
    "a=recvonly",
    "a=rtcp-mux",
    "a=rtpmap:96 H264/90000",
    "a=rtcp-fb:96 nack",
    "a=rtcp-fb:96 nack pli",
    "a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
    "a=candidate:1 1 udp 2122260223 127.0.0.1 50000 typ host",
    "a=end-of-candidates",
  ];
  if (withAudio) {
    lines.push(
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "c=IN IP4 0.0.0.0",
      "a=rtcp:9 IN IP4 0.0.0.0",
      `a=ice-ufrag:${ufrag}`,
      `a=ice-pwd:${pwd}`,
      "a=ice-options:trickle",
      `a=fingerprint:sha-256 ${fp}`,
      "a=setup:actpass",
      "a=mid:1",
      "a=recvonly",
      "a=rtcp-mux",
      "a=rtpmap:111 opus/48000/2",
      "a=fmtp:111 minptime=10;useinbandfec=1",
      "a=end-of-candidates",
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}

export function createValidDataOfferSdp(): string {
  const ufrag = randomBytes(4).toString("hex");
  const pwd = randomBytes(12).toString("hex");
  const fp = randomFingerprint();
  return [
    "v=0",
    "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0",
    "a=msid-semantic: WMS",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    `a=ice-ufrag:${ufrag}`,
    `a=ice-pwd:${pwd}`,
    "a=ice-options:trickle",
    `a=fingerprint:sha-256 ${fp}`,
    "a=setup:actpass",
    "a=mid:0",
    "a=sctp-port:5000",
    "a=max-message-size:262144",
    "a=candidate:1 1 udp 2122260223 127.0.0.1 50001 typ host",
    "a=end-of-candidates",
    "",
  ].join("\r\n");
}

export function createValidTrickleFragment(options: { readonly media?: "video" | "application"; readonly port?: number } = {}): string {
  const mediaLine =
    options.media === "application"
      ? "m=application 9 UDP/DTLS/SCTP webrtc-datachannel"
      : "m=video 9 UDP/TLS/RTP/SAVPF 96";
  const port = options.port ?? 55555;
  return `${mediaLine}\r\na=mid:0\r\na=candidate:1 1 udp 2122260223 127.0.0.1 ${port} typ host\r\n`;
}

export async function generateRealTestJpg(targetPath: string): Promise<void> {
  await mkdir(resolve(targetPath, ".."), { recursive: true });
  await execFileAsync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=1",
    "-frames:v",
    "1",
    "-y",
    targetPath,
  ]);
}

export async function generateRealTestMp4(targetPath: string, durationSeconds = 2): Promise<void> {
  await mkdir(resolve(targetPath, ".."), { recursive: true });
  await execFileAsync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=320x180:rate=15:duration=${durationSeconds}`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:sample_rate=48000:duration=${durationSeconds}`,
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
}
