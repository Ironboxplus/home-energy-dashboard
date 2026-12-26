import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * scripts/preflight-go2rtc-streams.ts (task #18, PLAN_GO2RTC.md §9) is meant
 * to run at deploy time against a real `.11`, which this test suite cannot
 * reach. What it CAN do -- and what team-lead asked for ("your job is that
 * it exists, is correct, and cannot pass vacuously") -- is prove the script
 * itself behaves correctly against a REAL local HTTP server standing in for
 * go2rtc's `/api/streams` endpoint, by actually spawning the script as a
 * subprocess (the same way a deployer would run it) and reading its real
 * exit code and stdout. Not a mock of the script's internals: the script
 * under test is never imported, only executed.
 */

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = "scripts/preflight-go2rtc-streams.ts";
// passthrough is cam158_hd since 2026-09-26 (cam158's picture + the Opus
// sound, PLAN_NATIVE_PLAYBACK.md); cam158 itself is no longer asked for.
const REQUIRED_RUNG0_STREAMS = ["cam158_hd", "cam158_1080", "cam158_720", "cam158_480"];

let go2rtc: Server | null = null;
let proxy: Server | null = null;

async function startFakeGo2rtc(statusFor: (streamName: string) => number): Promise<string> {
  go2rtc = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://placeholder");
    const src = url.searchParams.get("src") ?? "";
    res.writeHead(url.pathname === "/api/streams" ? statusFor(src) : 404);
    res.end();
  });
  await new Promise<void>((ready) => go2rtc!.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(go2rtc!.address() as AddressInfo).port}`;
}

/** A server standing in for a corporate/system proxy that answers EVERYTHING with 503, exactly the failure mode described in run-camera-playback-e2e.ps1's -NoProxy comment. If the script under test ever routed through this, every check would fail with "HTTP 503" instead of passing. */
async function startFakeCorporateProxy(): Promise<string> {
  proxy = createServer((_req, res) => {
    res.writeHead(503);
    res.end("blocked by corporate proxy");
  });
  await new Promise<void>((ready) => proxy!.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(proxy!.address() as AddressInfo).port}`;
}

function run(baseUrl: string, extraEnv: Record<string, string | undefined> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  return execFileAsync(process.execPath, ["--import", "tsx", SCRIPT_PATH, baseUrl], { env, cwd: process.cwd() }).catch(
    (error: { stdout?: string; stderr?: string; code?: number }) => error, // execFile rejects on nonzero exit; both branches carry stdout/stderr/code
  );
}

afterEach(async () => {
  if (go2rtc) await new Promise<void>((closed) => go2rtc!.close(() => closed()));
  if (proxy) await new Promise<void>((closed) => proxy!.close(() => closed()));
  go2rtc = null;
  proxy = null;
});

describe("preflight-go2rtc-streams.ts", () => {
  it("exits 0 and reports all four rung-0 streams ok when go2rtc serves all of them", async () => {
    const baseUrl = await startFakeGo2rtc(() => 200);
    const result = (await run(baseUrl, { CAMERA_SIGNAL_RUNG1_URL: "" })) as { stdout: string; code?: number };
    expect(result.code ?? 0).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.rung1Configured).toBe(false);
    expect(parsed.results.map((r: { stream: string }) => r.stream).sort()).toEqual([...REQUIRED_RUNG0_STREAMS].sort());
    expect(parsed.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
  });

  it("reproduces the exact PLAN_GO2RTC.md §9 finding: exits nonzero and names the missing streams when go2rtc still runs the old single-stream layout", async () => {
    // cam158 -> 200, the three quality-tier streams -> 404: exactly the
    // table §9.1 recorded from the real `.11`.
    const baseUrl = await startFakeGo2rtc((src) => (src === "cam158" ? 200 : 404));
    const result = (await run(baseUrl, { CAMERA_SIGNAL_RUNG1_URL: "" })) as { stdout: string; stderr: string; code?: number };
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout);
    const failing = parsed.results.filter((r: { ok: boolean }) => !r.ok).map((r: { stream: string }) => r.stream);
    // cam158_hd is missing from that layout too -- the same guard now stops
    // a dashboard that wants live sound from going out ahead of `.11`.
    expect(failing.sort()).toEqual(["cam158_1080", "cam158_480", "cam158_720", "cam158_hd"]);
    expect(result.stderr).toContain("cam158_720");
  });

  it("does not check rung 1 at all when CAMERA_SIGNAL_RUNG1_URL is unset -- production's real state today", async () => {
    const requestedSrcs: string[] = [];
    go2rtc = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://placeholder");
      requestedSrcs.push(url.searchParams.get("src") ?? "");
      res.writeHead(200);
      res.end();
    });
    await new Promise<void>((ready) => go2rtc!.listen(0, "127.0.0.1", ready));
    const baseUrl = `http://127.0.0.1:${(go2rtc.address() as AddressInfo).port}`;
    const result = (await run(baseUrl, { CAMERA_SIGNAL_RUNG1_URL: undefined })) as { stdout: string; code?: number };
    expect(result.code ?? 0).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.rung1Configured).toBe(false);
    expect(requestedSrcs.sort()).toEqual([...REQUIRED_RUNG0_STREAMS].sort());
  });

  it("checks rung 1's stream, derived from CAMERA_SIGNAL_RUNG1_URL's own ?src=, when it is set", async () => {
    const baseUrl = await startFakeGo2rtc((src) => (src === "cam158_nvenc" ? 200 : src === "cam158" || src.startsWith("cam158_") ? 200 : 404));
    const result = (await run(baseUrl, { CAMERA_SIGNAL_RUNG1_URL: `${baseUrl}/api/webrtc?src=cam158_nvenc` })) as { stdout: string; code?: number };
    expect(result.code ?? 0).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.rung1Configured).toBe(true);
    expect(parsed.results.some((r: { rung: number; stream: string; ok: boolean }) => r.rung === 1 && r.stream === "cam158_nvenc" && r.ok)).toBe(true);
  });

  it("fails on rung 1 without hiding the still-passing rung-0 results", async () => {
    const baseUrl = await startFakeGo2rtc((src) => (src === "cam158_nvenc" ? 404 : 200));
    const result = (await run(baseUrl, { CAMERA_SIGNAL_RUNG1_URL: `${baseUrl}/api/webrtc?src=cam158_nvenc` })) as { stdout: string; stderr: string; code?: number };
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout);
    const rung0Results = parsed.results.filter((r: { rung: number }) => r.rung === 0);
    expect(rung0Results.every((r: { ok: boolean }) => r.ok)).toBe(true);
    expect(result.stderr).toContain("cam158_nvenc");
  });

  it("bypasses a system/corporate proxy on a loopback probe -- the exact failure run-camera-playback-e2e.ps1's -NoProxy comment documents for Invoke-WebRequest, checked here for this script's own HTTP client", async () => {
    const go2rtcUrl = await startFakeGo2rtc(() => 200);
    const proxyUrl = await startFakeCorporateProxy();
    // If the script under test honoured these (the way many HTTP clients
    // do by convention, and the way a corporate machine's shell often has
    // them set globally), every probe would be answered by the 503 proxy
    // stub above instead of the real go2rtc stand-in, and this would fail.
    const result = (await run(go2rtcUrl, {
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

  it("exits 2, not 0, when the base URL is not a valid URL -- a config error must not read as a clean pass", async () => {
    const result = (await run("not-a-url", { CAMERA_SIGNAL_RUNG1_URL: "" })) as { code?: number };
    expect(result.code).toBe(2);
  });
});
