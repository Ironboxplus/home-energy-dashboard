import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  startGo2rtcObservingProxy,
  startRealGo2rtc,
  type Go2rtcObservingProxy,
  type RealGo2rtcHandle,
} from "./support/real-go2rtc";

// Exercises scripts/preflight-go2rtc-streams.ts as a real subprocess against
// REAL compiled go2rtc instances configured with real YAML stream layouts.

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = "scripts/preflight-go2rtc-streams.ts";
const REQUIRED_RUNG0_STREAMS = ["cam158_hd", "cam158_1080", "cam158_720", "cam158_480"];

let fullGo2rtc: RealGo2rtcHandle;
let fullProxy: Go2rtcObservingProxy;
let legacyGo2rtc: RealGo2rtcHandle;
let rung0OnlyGo2rtc: RealGo2rtcHandle;
let rejectProxy: Server | null = null;

beforeAll(async () => {
  [fullGo2rtc, legacyGo2rtc, rung0OnlyGo2rtc] = await Promise.all([
    startRealGo2rtc({
      withMediaFeed: false,
      streams: {
        cam158: [],
        cam158_hd: [],
        cam158_1080: [],
        cam158_720: [],
        cam158_480: [],
        cam158_nvenc: [],
      },
    }),
    startRealGo2rtc({
      withMediaFeed: false,
      streams: { cam158: [] },
    }),
    startRealGo2rtc({
      withMediaFeed: false,
      streams: {
        cam158_hd: [],
        cam158_1080: [],
        cam158_720: [],
        cam158_480: [],
      },
    }),
  ]);
  fullProxy = await startGo2rtcObservingProxy(fullGo2rtc.apiUrl);
}, 30_000);

afterAll(async () => {
  if (fullProxy) await fullProxy.close();
  await Promise.all([fullGo2rtc?.stop(), legacyGo2rtc?.stop(), rung0OnlyGo2rtc?.stop()]);
});

async function startRejectingProxyServer(): Promise<string> {
  rejectProxy = createServer((_req, res) => {
    res.writeHead(503);
    res.end("blocked by corporate proxy");
  });
  await new Promise<void>((ready) => rejectProxy!.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(rejectProxy.address() as AddressInfo).port}`;
}

function run(baseUrl: string, extraEnv: Record<string, string | undefined> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  return execFileAsync(process.execPath, ["--import", "tsx", SCRIPT_PATH, baseUrl], { env, cwd: process.cwd() }).catch(
    (error: { stdout?: string; stderr?: string; code?: number }) => error,
  );
}

afterEach(async () => {
  fullProxy.reset();
  if (rejectProxy) {
    await new Promise<void>((closed) => rejectProxy!.close(() => closed()));
    rejectProxy = null;
  }
});

describe("preflight-go2rtc-streams.ts against real go2rtc", () => {
  it("exits 0 and reports all four rung-0 streams ok when real go2rtc serves all of them", async () => {
    const result = (await run(fullGo2rtc.apiUrl, { CAMERA_SIGNAL_RUNG1_URL: "" })) as { stdout: string; code?: number };
    expect(result.code ?? 0).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.rung1Configured).toBe(false);
    expect(parsed.results.map((r: { stream: string }) => r.stream).sort()).toEqual([...REQUIRED_RUNG0_STREAMS].sort());
    expect(parsed.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
  });

  it("exits nonzero and names the missing streams when real go2rtc runs the legacy single-stream layout", async () => {
    const result = (await run(legacyGo2rtc.apiUrl, { CAMERA_SIGNAL_RUNG1_URL: "" })) as {
      stdout: string;
      stderr: string;
      code?: number;
    };
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout);
    const failing = parsed.results.filter((r: { ok: boolean }) => !r.ok).map((r: { stream: string }) => r.stream);
    expect(failing.sort()).toEqual(["cam158_1080", "cam158_480", "cam158_720", "cam158_hd"]);
    expect(result.stderr).toContain("cam158_720");
  });

  it("does not check rung 1 at all when CAMERA_SIGNAL_RUNG1_URL is unset", async () => {
    const result = (await run(fullProxy.baseUrl, { CAMERA_SIGNAL_RUNG1_URL: undefined })) as { stdout: string; code?: number };
    expect(result.code ?? 0).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.rung1Configured).toBe(false);
    const requestedSrcs = fullProxy.calls.map((c) => new URL(c.url, fullProxy.baseUrl).searchParams.get("src") ?? "");
    expect(requestedSrcs.sort()).toEqual([...REQUIRED_RUNG0_STREAMS].sort());
  });

  it("checks rung 1's stream, derived from CAMERA_SIGNAL_RUNG1_URL's own ?src=, when it is set", async () => {
    const result = (await run(fullGo2rtc.apiUrl, {
      CAMERA_SIGNAL_RUNG1_URL: `${fullGo2rtc.apiUrl}/api/webrtc?src=cam158_nvenc`,
    })) as { stdout: string; code?: number };
    expect(result.code ?? 0).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.rung1Configured).toBe(true);
    expect(
      parsed.results.some((r: { rung: number; stream: string; ok: boolean }) => r.rung === 1 && r.stream === "cam158_nvenc" && r.ok),
    ).toBe(true);
  });

  it("fails on missing rung 1 stream without hiding the passing rung-0 results", async () => {
    const result = (await run(rung0OnlyGo2rtc.apiUrl, {
      CAMERA_SIGNAL_RUNG1_URL: `${rung0OnlyGo2rtc.apiUrl}/api/webrtc?src=cam158_nvenc`,
    })) as { stdout: string; stderr: string; code?: number };
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout);
    const rung0Results = parsed.results.filter((r: { rung: number }) => r.rung === 0);
    expect(rung0Results.every((r: { ok: boolean }) => r.ok)).toBe(true);
    expect(result.stderr).toContain("cam158_nvenc");
  });

  it("bypasses a system/corporate proxy on a loopback probe", async () => {
    const proxyUrl = await startRejectingProxyServer();
    const result = (await run(fullGo2rtc.apiUrl, {
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      CAMERA_SIGNAL_RUNG1_URL: "",
    })) as { stdout: string; code?: number };
    expect(result.code ?? 0).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
  });

  it("exits 2, not 0, when the base URL is not a valid URL", async () => {
    const result = (await run("not-a-url", { CAMERA_SIGNAL_RUNG1_URL: "" })) as { code?: number };
    expect(result.code).toBe(2);
  });
});
