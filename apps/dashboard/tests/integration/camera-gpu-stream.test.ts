import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GET as gpuStream } from "@/app/api/v1/camera/gpu/stream/route";
import { GpuStreamHub, gpuUpstreamUrl, type GpuStreamEvent } from "@/server/services/camera-gpu-stream";
import { approveDevice, DEVICE_ID_COOKIE, exchangeApprovalForCredential, registerDevice, SESSION_COOKIE } from "@/server/services/device-access";

// A real node:http server speaks go2rtc's SSE framing (internal/gpustat's
// event.go) to the real hub and the real route; the real go2rtc is exercised
// by the e2e spec. Waiting is on events and on socket close, never on a delay.

const originalEnvironment = { ...process.env };
const ORIGIN = "http://127.0.0.1:3199";
const temporaryDirectories: string[] = [];

const line = (gpu: number, enc = 0, dec = 0) => `data: {"gpu":${gpu},"enc":${enc},"dec":${dec},"at":"2026-10-10T04:30:45.123Z"}\n\n`;

type Upstream = {
  url: string;
  server: Server;
  connections: ServerResponse[];
  closed: number;
  onConnect: (response: ServerResponse, request: IncomingMessage) => void;
};

async function startUpstream(): Promise<Upstream> {
  const upstream = {
    connections: [] as ServerResponse[],
    closed: 0,
    onConnect: (response: ServerResponse) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(line(5, 1, 2));
    },
  } as unknown as Upstream;
  upstream.server = createServer((request, response) => {
    if (request.url !== "/api/gpu/stream") {
      response.writeHead(404).end("404 page not found");
      return;
    }
    upstream.connections.push(response);
    response.on("close", () => { upstream.closed += 1; });
    upstream.onConnect(response, request);
  });
  await new Promise<void>((ready) => upstream.server.listen(0, "127.0.0.1", ready));
  upstream.url = `http://127.0.0.1:${(upstream.server.address() as AddressInfo).port}/api/webrtc`;
  return upstream;
}

/** Resolves with the first later event that satisfies `match`. */
function collector() {
  const seen: GpuStreamEvent[] = [];
  const waiting: Array<{ match: (event: GpuStreamEvent) => boolean; done: (event: GpuStreamEvent) => void }> = [];
  return {
    seen,
    listener: (event: GpuStreamEvent) => {
      seen.push(event);
      for (const waiter of [...waiting]) {
        if (waiter.match(event)) {
          waiting.splice(waiting.indexOf(waiter), 1);
          waiter.done(event);
        }
      }
    },
    next: (match: (event: GpuStreamEvent) => boolean) => new Promise<GpuStreamEvent>((done) => waiting.push({ match, done })),
  };
}

const isSample = (event: GpuStreamEvent) => event.kind === "sample";
const isUnavailable = (event: GpuStreamEvent) => event.kind === "unavailable";

/** Resolves once the upstream has seen `count` connections close. */
function upstreamClosed(count: number): Promise<void> {
  return new Promise((resolved) => {
    const check = () => {
      if (upstream.closed >= count) resolved();
      else upstream.connections[count - 1]?.once("close", () => setImmediate(check));
    };
    check();
  });
}

let upstream: Upstream;

beforeEach(async () => {
  upstream = await startUpstream();
});

afterEach(async () => {
  for (const connection of upstream.connections) connection.destroy();
  await new Promise<void>((closed) => upstream.server.close(() => closed()));
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

describe("gpuUpstreamUrl", () => {
  it("is the gpu stream at the origin of the configured go2rtc url", () => {
    expect(gpuUpstreamUrl("http://127.0.0.1:1984/api/webrtc?src=x")).toBe("http://127.0.0.1:1984/api/gpu/stream");
    expect(gpuUpstreamUrl("")).toBeNull();
  });
});

describe("GpuStreamHub", () => {
  const hubFor = (extra: Partial<ConstructorParameters<typeof GpuStreamHub>[0]> = {}) =>
    new GpuStreamHub({ upstreamUrl: () => gpuUpstreamUrl(upstream.url), firstRetryMs: 10, maxRetryMs: 40, ...extra });

  it("opens nothing until the first browser arrives, shares one fetch, and aborts it when the last leaves", async () => {
    const hub = hubFor();
    expect(hub.upstreamOpens).toBe(0);
    const first = collector();
    const second = collector();
    const firstSample = first.next(isSample);
    const secondSample = second.next(isSample);
    const leaveFirst = hub.subscribe(first.listener);
    const leaveSecond = hub.subscribe(second.listener);
    expect(hub.upstreamOpens).toBe(1);
    expect(await firstSample).toEqual({ kind: "sample", sample: { gpu: 5, enc: 1, dec: 2, at: "2026-10-10T04:30:45.123Z" } });
    await secondSample;
    expect(upstream.connections).toHaveLength(1);

    leaveFirst();
    leaveFirst(); // leaving twice is harmless
    expect(hub.upstreamOpen).toBe(true);
    expect(upstream.closed).toBe(0);
    leaveSecond();
    expect(hub.upstreamOpen).toBe(false);
    await upstreamClosed(1);
    expect(upstream.closed).toBe(1);

    // A later browser opens a fresh one.
    const again = collector();
    const againSample = again.next(isSample);
    const leave = hub.subscribe(again.listener);
    await againSample;
    expect(hub.upstreamOpens).toBe(2);
    leave();
  });

  it("drops damaged and out-of-range lines and keeps reading, including lines split across reads", async () => {
    upstream.onConnect = (response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write("data: not json\n\n");
      response.write(`data: {"gpu":101,"enc":0,"dec":0,"at":"2026-10-10T04:30:45.123Z"}\n\n`);
      response.write(`data: {"gpu":1,"enc":"x","dec":0,"at":"2026-10-10T04:30:45.123Z"}\n\n`);
      response.write(`data: {"gpu":1,"enc":0}\n\n`);
      response.write('data: {"gpu":42,"enc":');
      setTimeout(() => response.write('7,"dec":9,"at":"2026-10-10T04:30:45.123Z"}\n\n'), 0);
    };
    const hub = hubFor();
    const watcher = collector();
    const sample = watcher.next(isSample);
    const leave = hub.subscribe(watcher.listener);
    expect(await sample).toEqual({ kind: "sample", sample: { gpu: 42, enc: 7, dec: 9, at: "2026-10-10T04:30:45.123Z" } });
    expect(watcher.seen.filter(isSample)).toHaveLength(1);
    leave();
  });

  it("reports unavailable when go2rtc has no such stream, and again when a live one drops, then recovers", async () => {
    let refuse = true;
    upstream.onConnect = (response) => {
      if (refuse) {
        response.writeHead(404).end("404 page not found");
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(line(33));
    };
    const hub = hubFor();
    const watcher = collector();
    const unavailable = watcher.next(isUnavailable);
    const leave = hub.subscribe(watcher.listener);
    await unavailable;
    refuse = false;
    const sample = watcher.next(isSample);
    expect((await sample).kind).toBe("sample");
    const dropped = watcher.next(isUnavailable);
    upstream.connections.at(-1)!.destroy();
    await dropped;
    const recovered = watcher.next(isSample);
    await recovered;
    expect(hub.upstreamOpens).toBeGreaterThanOrEqual(3);
    leave();
  });

  it("gives up on an upstream that stops talking and reconnects", async () => {
    let silent = true;
    upstream.onConnect = (response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (!silent) response.write(line(8));
      silent = false;
    };
    const hub = hubFor({ silenceMs: 60 });
    const watcher = collector();
    const unavailable = watcher.next(isUnavailable);
    const leave = hub.subscribe(watcher.listener);
    await unavailable;
    const sample = watcher.next(isSample);
    expect((await sample).kind).toBe("sample");
    leave();
  });

  it("reports unavailable at once where no go2rtc is configured", () => {
    const hub = hubFor({ upstreamUrl: () => null });
    const watcher = collector();
    const leave = hub.subscribe(watcher.listener);
    expect(watcher.seen).toEqual([{ kind: "unavailable" }]);
    expect(hub.upstreamOpens).toBe(0);
    leave();
  });
});

describe("GET /api/v1/camera/gpu/stream", () => {
  async function configure() {
    const directory = await mkdtemp(join(tmpdir(), "camera-gpu-stream-"));
    temporaryDirectories.push(directory);
    const secretPath = join(directory, "session-secret");
    await writeFile(secretPath, "a-test-only-hmac-key", "utf8");
    process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
    process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
    process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
    process.env.DASHBOARD_PUBLIC_ORIGIN = ORIGIN;
    process.env.DASHBOARD_SESSION_SECRET_FILE = secretPath;
  }

  function approvedDeviceCookie(): string {
    const deviceId = `device-${Math.random().toString(36).slice(2, 12)}`;
    registerDevice(deviceId, "vitest", "elsewhere");
    approveDevice(deviceId);
    const credential = exchangeApprovalForCredential(deviceId);
    if (!credential) throw new Error("device approval did not yield a credential");
    return `${DEVICE_ID_COOKIE}=${deviceId}; ${SESSION_COOKIE}=${credential.token}`;
  }

  it("refuses a browser that is not approved", async () => {
    await configure();
    process.env.CAMERA_SIGNAL_RUNG0_URL = upstream.url;
    const response = await gpuStream(new Request(`${ORIGIN}/api/v1/camera/gpu/stream`));
    expect(response.status).toBe(401);
    expect(upstream.connections).toHaveLength(0);
  });

  it("answers 404 where go2rtc is not configured", async () => {
    await configure();
    delete process.env.CAMERA_SIGNAL_RUNG0_URL;
    const response = await gpuStream(new Request(`${ORIGIN}/api/v1/camera/gpu/stream`, { headers: { Cookie: approvedDeviceCookie() } }));
    expect(response.status).toBe(404);
  });

  it("relays the readings as `gpu` events and lets go of the upstream when the browser leaves", async () => {
    await configure();
    process.env.CAMERA_SIGNAL_RUNG0_URL = upstream.url;
    const abort = new AbortController();
    const response = await gpuStream(new Request(`${ORIGIN}/api/v1/camera/gpu/stream`, { headers: { Cookie: approvedDeviceCookie() }, signal: abort.signal }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: gpu")) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    expect(text).toContain("retry: 3000");
    expect(text).toContain('event: gpu\ndata: {"gpu":5,"enc":1,"dec":2,"at":"2026-10-10T04:30:45.123Z"}\n\n');
    expect(upstream.connections).toHaveLength(1);

    abort.abort();
    await upstreamClosed(1);
    expect(upstream.closed).toBe(1);
  });
});
