import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type BrowserContext, type Page, type Request, type Response } from "@playwright/test";
import Database from "better-sqlite3";
import { build } from "esbuild";

// The real-stack e2e runtime (PLAN-2026-12-27 §3.1 item 3, §5 contract 3).
//
// scripts/start-ci-real-e2e.ts starts the whole stack for real -- coturn,
// go2rtc fed by ffmpeg, real .mkv recordings and .jpg thumbnails, a local
// Agent DVR HTTP service, a real SQLite database and `next start` -- and
// writes what a test needs to reach it into one JSON file. Every helper here
// talks to those real processes over real HTTP or sets real browser cookies;
// nothing in a page or in Node is intercepted or replaced.
//
// Contract with scripts/start-ci-real-e2e.ts beyond the JSON file itself
// (both sides must match; stated here because this file is the consumer):
//
//  1. CAMERA_SIGNAL_RUNG0_URL of the `next start` under test points THROUGH
//     the fault proxy (`${faultProxyUrl}/api/webrtc?src=cam158`), so both
//     /api/v1/camera/signal and /api/v1/camera/data/signal reach go2rtc via
//     it and the proxy's request log shows them.
//  2. go2rtc serves the quality tiers under the names in
//     src/domain/camera/go2rtc-quality-streams.ts (cam158_1080 / _720 / _480 /
//     _hd), each fed by a live ffmpeg source.
//  3. The access probe hands out the coturn server (turnUrl) as a TURN entry
//     in ice_servers, so the relay route is selectable and really relays.
//  4. Agent DVR (agentDvrUrl) reports one event per `recordingFilenames`
//     entry, and the SQLite database holds a thumbnail row for
//     `thumbnailFilename`, all starting within the 24 hours before the stack
//     started -- so a data session over the last 25 hours names them.
//  5. Fault proxy control API (faultControlUrl), JSON in and out:
//       POST /config   body FaultProxyConfig  -> 204 (replaces all rules)
//       POST /reset                            -> 204 (no rules, log cleared)
//       GET  /requests                         -> { requests: FaultProxyRequest[] }
//     (oldest first; one entry per request the proxy received, see the
//     FaultProxyRequest type below for the fields)
//     A rule with `delayMs` holds a matching request that long BEFORE it is
//     forwarded upstream; if the downstream client goes away meanwhile, the
//     request is never forwarded (logged `aborted: true`), and if it goes
//     away while the upstream exchange is in flight, the upstream request is
//     aborted too -- exactly what a closed TCP connection through frp does.
//     A rule with `status` answers that status itself without forwarding.
//     `times` limits a rule to its first N matches (default: every match).
//  6. Agent DVR control API (agentDvrControlUrl), JSON in and out:
//       POST /config   body AgentDvrControlConfig -> 204
//       POST /reset                               -> 204 (back to the seeded state)

export type RealE2eRuntime = {
  readonly baseUrl: string;
  readonly go2rtcApiUrl: string;
  readonly faultProxyUrl: string;
  readonly faultControlUrl: string;
  readonly agentDvrUrl: string;
  readonly agentDvrControlUrl: string;
  readonly dbPath: string;
  readonly cameraPassword: string;
  readonly ingestToken: string;
  readonly sessionToken: string;
  readonly managerSessionToken: string;
  readonly turnUrl: string;
  readonly turnSecret: string;
  readonly recordingFilenames: readonly string[];
  readonly thumbnailFilename: string;
  /** A real recording with no thumbnail file on disk at all (go2rtc finds no frame for it). */
  readonly recordingWithoutThumbnailFilename?: string;
};

const STRING_FIELDS = [
  "baseUrl",
  "go2rtcApiUrl",
  "faultProxyUrl",
  "faultControlUrl",
  "agentDvrUrl",
  "agentDvrControlUrl",
  "dbPath",
  "cameraPassword",
  "ingestToken",
  "sessionToken",
  "managerSessionToken",
  "turnUrl",
  "turnSecret",
  "thumbnailFilename",
] as const;

export const DEFAULT_REAL_E2E_RUNTIME_FILE = ".local-secrets/ci-e2e-runtime.json";

export function realE2eRuntimeFile(): string {
  return process.env.CI_E2E_RUNTIME_FILE ?? DEFAULT_REAL_E2E_RUNTIME_FILE;
}

/** Whether the real stack's runtime file is there (playwright.config.ts gates the real-stack project on it). */
export function realE2eRuntimeAvailable(): boolean {
  return existsSync(realE2eRuntimeFile());
}

let cachedRuntime: RealE2eRuntime | null = null;

/** Reads and checks the runtime file. Throws, naming the file and the field, when anything is missing. */
export function loadRealE2eRuntime(): RealE2eRuntime {
  if (cachedRuntime) return cachedRuntime;
  const file = realE2eRuntimeFile();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`loadRealE2eRuntime: cannot read ${file} -- start the real stack first (scripts/start-ci-real-e2e.ts): ${String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null) throw new Error(`loadRealE2eRuntime: ${file} is not a JSON object`);
  const record = parsed as Record<string, unknown>;
  for (const field of STRING_FIELDS) {
    if (typeof record[field] !== "string" || (record[field] as string).length === 0) {
      throw new Error(`loadRealE2eRuntime: ${file} has no non-empty string "${field}"`);
    }
  }
  const recordings = record.recordingFilenames;
  if (!Array.isArray(recordings) || recordings.length === 0 || !recordings.every((name) => typeof name === "string" && name.length > 0)) {
    throw new Error(`loadRealE2eRuntime: ${file} has no non-empty "recordingFilenames" string array`);
  }
  cachedRuntime = {
    baseUrl: trimSlash(record.baseUrl as string),
    go2rtcApiUrl: trimSlash(record.go2rtcApiUrl as string),
    faultProxyUrl: trimSlash(record.faultProxyUrl as string),
    faultControlUrl: trimSlash(record.faultControlUrl as string),
    agentDvrUrl: trimSlash(record.agentDvrUrl as string),
    agentDvrControlUrl: trimSlash(record.agentDvrControlUrl as string),
    dbPath: record.dbPath as string,
    cameraPassword: record.cameraPassword as string,
    ingestToken: record.ingestToken as string,
    sessionToken: record.sessionToken as string,
    managerSessionToken: record.managerSessionToken as string,
    turnUrl: record.turnUrl as string,
    turnSecret: record.turnSecret as string,
    recordingFilenames: recordings as string[],
    thumbnailFilename: record.thumbnailFilename as string,
    ...(typeof record.recordingWithoutThumbnailFilename === "string" && record.recordingWithoutThumbnailFilename.length > 0
      ? { recordingWithoutThumbnailFilename: record.recordingWithoutThumbnailFilename }
      : {}),
  };
  return cachedRuntime;
}

function trimSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

// --- Browser session ---------------------------------------------------------

/** The dashboard's camera credential cookie (src/server/services/device-access.ts SESSION_COOKIE). */
export const CAMERA_SESSION_COOKIE = "home_camera_session";
/** The device identity cookie an approval-issued credential is bound to (DEVICE_ID_COOKIE there). */
export const DEVICE_ID_COOKIE = "home_device_id";

/**
 * Puts a real credential into the browser context, exactly as a returning
 * household member's browser holds it after logging in once. `managerSessionToken`
 * is a password session (allowed on its own); `sessionToken`, if it was issued
 * by device approval, is only honoured together with the device id it was
 * approved for -- pass that as `deviceId`.
 */
export async function applyCameraSessionCookie(context: BrowserContext, runtime: RealE2eRuntime, token: string, deviceId?: string): Promise<void> {
  const domain = new URL(runtime.baseUrl).hostname;
  const cookies = [{ name: CAMERA_SESSION_COOKIE, value: token, domain, path: "/", httpOnly: true, sameSite: "Lax" as const }];
  if (deviceId) cookies.push({ name: DEVICE_ID_COOKIE, value: deviceId, domain, path: "/", httpOnly: true, sameSite: "Lax" as const });
  await context.addCookies(cookies);
}

// --- go2rtc ------------------------------------------------------------------

export type Go2rtcConsumer = {
  readonly id?: number;
  readonly format_name?: string;
  readonly protocol?: string;
  readonly remote_addr?: string;
  readonly user_agent?: string;
  readonly bytes_send?: number;
  readonly bytes_recv?: number;
  readonly feedback?: { readonly candidate_types?: { readonly local?: string; readonly remote?: string } };
};

export type Go2rtcStream = {
  readonly producers?: ReadonlyArray<Record<string, unknown>> | null;
  readonly consumers?: ReadonlyArray<Go2rtcConsumer> | null;
};

export type Go2rtcStreams = Readonly<Record<string, Go2rtcStream>>;

/** Real `GET {go2rtc}/api/streams`. */
export async function fetchGo2rtcStreams(runtime: RealE2eRuntime): Promise<Go2rtcStreams> {
  const response = await fetch(`${runtime.go2rtcApiUrl}/api/streams`, { cache: "no-store" });
  if (!response.ok) throw new Error(`go2rtc /api/streams answered ${response.status}`);
  return (await response.json()) as Go2rtcStreams;
}

/** A stream's WebRTC viewers (WHEP and go2rtc's own WebRTC API); internal RTSP/ffmpeg pulls are not viewers. */
export function webrtcConsumers(streams: Go2rtcStreams, streamName: string): Go2rtcConsumer[] {
  const consumers = streams[streamName]?.consumers ?? [];
  return consumers.filter((consumer) => (consumer.format_name ?? "").startsWith("webrtc"));
}

/** A viewer that ICE-connected and is actually being sent media (the 2026-12-27 zombie had bytes_send 0, no pair). */
export function isFlowingConsumer(consumer: Go2rtcConsumer): boolean {
  return (consumer.bytes_send ?? 0) > 0;
}

export async function webrtcConsumerCount(runtime: RealE2eRuntime, streamName: string): Promise<number> {
  return webrtcConsumers(await fetchGo2rtcStreams(runtime), streamName).length;
}

/** Polls go2rtc until `streamName` has exactly `count` WebRTC viewers; throws with the last listing otherwise. */
export async function waitForConsumerCount(runtime: RealE2eRuntime, streamName: string, count: number, timeoutMs: number): Promise<Go2rtcConsumer[]> {
  const deadline = Date.now() + timeoutMs;
  let last: Go2rtcConsumer[] = [];
  for (;;) {
    last = webrtcConsumers(await fetchGo2rtcStreams(runtime), streamName);
    if (last.length === count) return last;
    if (Date.now() >= deadline) {
      throw new Error(`go2rtc stream ${streamName} has ${last.length} WebRTC consumers after ${timeoutMs}ms, wanted ${count}: ${JSON.stringify(last)}`);
    }
    await sleep(250);
  }
}

/** Zero zombies: polls go2rtc until `streamName` has no WebRTC viewer left. */
export async function waitForZeroConsumers(runtime: RealE2eRuntime, streamName: string, timeoutMs: number): Promise<void> {
  await waitForConsumerCount(runtime, streamName, 0, timeoutMs);
}

/** Polls until `streamName` has exactly one viewer and it is being sent media; returns it. */
export async function waitForOneFlowingConsumer(runtime: RealE2eRuntime, streamName: string, timeoutMs: number): Promise<Go2rtcConsumer> {
  const deadline = Date.now() + timeoutMs;
  let last: Go2rtcConsumer[] = [];
  for (;;) {
    last = webrtcConsumers(await fetchGo2rtcStreams(runtime), streamName);
    if (last.length === 1 && isFlowingConsumer(last[0]!)) return last[0]!;
    if (Date.now() >= deadline) {
      throw new Error(`go2rtc stream ${streamName}: wanted exactly one flowing WebRTC consumer within ${timeoutMs}ms, saw ${JSON.stringify(last)}`);
    }
    await sleep(250);
  }
}

/** Whether either half of the consumer's selected ICE pair is a TURN relay candidate. */
export function consumerUsesRelay(consumer: Go2rtcConsumer): boolean {
  const types = consumer.feedback?.candidate_types;
  return types?.local === "relay" || types?.remote === "relay";
}

// --- Fault proxy -------------------------------------------------------------

export type FaultProxyRule = {
  readonly method?: "GET" | "POST" | "PATCH" | "DELETE";
  /** Matched against the request path (pathname + search) with startsWith. */
  readonly pathPrefix?: string;
  /** Held this long before forwarding; never forwarded if the client leaves meanwhile. */
  readonly delayMs?: number;
  /** Answered by the proxy itself with this status, not forwarded. */
  readonly status?: number;
  /** Applies to the first N matching requests only. */
  readonly times?: number;
};

export type FaultProxyConfig = { readonly rules: readonly FaultProxyRule[] };

export type FaultProxyRequest = {
  readonly method: string;
  readonly path: string;
  /** What the client got; null if it left before an answer. */
  readonly status: number | null;
  /** Request headers as received, names lower-cased. */
  readonly headers: Readonly<Record<string, string>>;
  /** The request body as UTF-8 when it was text of at most 64 KiB (SDP, trickle fragments), else null. */
  readonly body: string | null;
  /** True when the client went away first (and the proxy therefore did not forward, or aborted upstream). */
  readonly aborted: boolean;
  /** Whether the request reached go2rtc at all. */
  readonly forwarded: boolean;
};

async function controlCall(url: string, method: "GET" | "POST", body?: unknown): Promise<globalThis.Response> {
  const response = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`${method} ${url} answered ${response.status}: ${await response.text().catch(() => "")}`);
  return response;
}

export async function configureFaultProxy(runtime: RealE2eRuntime, config: FaultProxyConfig): Promise<void> {
  await controlCall(`${runtime.faultControlUrl}/config`, "POST", config);
}

export async function resetFaultProxy(runtime: RealE2eRuntime): Promise<void> {
  await controlCall(`${runtime.faultControlUrl}/reset`, "POST");
}

export async function getFaultProxyRequests(runtime: RealE2eRuntime): Promise<FaultProxyRequest[]> {
  const response = await controlCall(`${runtime.faultControlUrl}/requests`, "GET");
  const body = (await response.json()) as { requests?: FaultProxyRequest[] };
  return Array.isArray(body.requests) ? body.requests : [];
}

// --- Agent DVR -----------------------------------------------------------------

export type AgentDvrEvent = {
  readonly filename: string;
  readonly startMs: number;
  readonly durationSeconds: number;
  readonly sizeBytes?: number;
};

export type AgentDvrControlConfig = {
  /** Replaces the events /q/getEvents reports. */
  readonly events?: readonly AgentDvrEvent[];
  /** false: the camera reports itself offline. */
  readonly online?: boolean;
  /** true: /q/getObjects reports the camera as recording right now. */
  readonly recording?: boolean;
  /** Answer every request with this status instead (an unreachable/broken Agent DVR). */
  readonly failStatus?: number | null;
};

export async function configureAgentDvr(runtime: RealE2eRuntime, config: AgentDvrControlConfig): Promise<void> {
  await controlCall(`${runtime.agentDvrControlUrl}/config`, "POST", config);
}

export async function resetAgentDvr(runtime: RealE2eRuntime): Promise<void> {
  await controlCall(`${runtime.agentDvrControlUrl}/reset`, "POST");
}

// --- Camera page -----------------------------------------------------------------

export const LIVE_SIGNAL_PATH = "/api/v1/camera/signal";
export const DATA_SIGNAL_PATH = "/api/v1/camera/data/signal";

/** The go2rtc quality tiers a camera page can open (runtime contract item 2). */
export const TIER_STREAMS = ["cam158_1080", "cam158_720", "cam158_480"] as const;

/**
 * Leaves the camera page the way a viewer does (pagehide) and waits until
 * go2rtc agrees: no WebRTC viewer left on any tier. Every spec that opens the
 * camera detail calls this after each test, so the next test -- in any spec of
 * this serial project -- starts from a cold tier with zero zombies.
 */
export async function leaveCameraPage(page: Page, runtime: RealE2eRuntime): Promise<void> {
  if (!page.isClosed()) await page.goto("about:blank");
  for (const stream of TIER_STREAMS) await waitForZeroConsumers(runtime, stream, 30_000);
}

/** Opens the real home page and the camera detail the way a viewer does. */
export async function openCameraDetail(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
}

/**
 * Opens the camera status sheet from its badge and expands its 连接诊断
 * section (collapsed by default; the observability panel content, device
 * info and event log all live inside it).
 */
export async function openDiagnosticsPanel(page: Page): Promise<void> {
  const panel = page.getByTestId("camera-observability-panel");
  if (!(await panel.isVisible())) await page.getByTestId("camera-observability-badge").click();
  await expect(panel).toBeVisible();
  // The toggle's own name flips to 收起连接诊断 once expanded
  // (camera-observability-badge.tsx), so the exact 连接诊断 button only
  // exists while the section is collapsed.
  const expand = panel.getByRole("button", { name: "连接诊断", exact: true });
  if ((await expand.count()) > 0 && (await expand.first().getAttribute("aria-expanded")) !== "true") {
    await expand.first().click();
  }
  await expect(panel.getByRole("button", { name: "收起连接诊断", exact: true })).toHaveAttribute("aria-expanded", "true");
  await expect(panel.locator("#camera-connection-diagnostics")).toBeVisible();
}

/** 画质/连接线路 sit behind the picture's top-left button, and every pick closes it again. */
export async function openLiveSettings(page: Page): Promise<void> {
  const toggle = page.getByTestId("camera-live-settings-toggle");
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
}

export type LiveVideoState = { readyState: number; videoWidth: number; videoHeight: number; currentTime: number; status: string | null };

export async function liveVideoState(page: Page): Promise<LiveVideoState> {
  return page.getByTestId("camera-live-video").evaluate((element) => {
    const video = element as HTMLVideoElement;
    return { readyState: video.readyState, videoWidth: video.videoWidth, videoHeight: video.videoHeight, currentTime: video.currentTime, status: video.getAttribute("data-preview-status") };
  });
}

/** Waits for a real decoded picture in the live <video>: HAVE_CURRENT_DATA or better, real dimensions, status playing. */
export async function expectLivePicture(page: Page, timeoutMs: number): Promise<LiveVideoState> {
  await expect
    .poll(async () => {
      const state = await liveVideoState(page);
      return state.readyState >= 2 && state.videoWidth > 0 && state.videoHeight > 0 && state.status === "playing";
    }, { timeout: timeoutMs, message: "the live <video> never showed a real decoded picture" })
    .toBe(true);
  return liveVideoState(page);
}

/** Real decoded frames a live picture must gain to count as moving. */
const MIN_ADVANCED_FRAMES = 5;
/** The longest a moving picture is given to show those frames. */
const MAX_ADVANCE_WAIT_MS = 4_000;

type DecodedFrameReading = { totalVideoFrames: number | null; presentedFrames: number; readyState: number; videoWidth: number };

/**
 * Reads the live <video>'s monotonic decoded-frame counters. Starts (once per
 * element) a requestVideoFrameCallback loop counting presented frames, kept
 * as a fallback for an engine whose getVideoPlaybackQuality is missing.
 */
async function readDecodedFrames(page: Page): Promise<DecodedFrameReading> {
  return page.getByTestId("camera-live-video").evaluate((element) => {
    const video = element as HTMLVideoElement & { __e2ePresentedFrames?: number };
    const requestFrame = (video as unknown as { requestVideoFrameCallback?: (callback: () => void) => number }).requestVideoFrameCallback;
    if (video.__e2ePresentedFrames === undefined && typeof requestFrame === "function") {
      video.__e2ePresentedFrames = 0;
      const tick = () => {
        video.__e2ePresentedFrames = (video.__e2ePresentedFrames ?? 0) + 1;
        requestFrame.call(video, tick);
      };
      requestFrame.call(video, tick);
    }
    const quality = typeof video.getVideoPlaybackQuality === "function" ? video.getVideoPlaybackQuality() : null;
    return {
      totalVideoFrames: quality ? quality.totalVideoFrames : null,
      presentedFrames: video.__e2ePresentedFrames ?? 0,
      readyState: video.readyState,
      videoWidth: video.videoWidth,
    };
  });
}

/**
 * The picture keeps moving: the real decoded-frame count grows by at least
 * MIN_ADVANCED_FRAMES within `waitMs` (at least MAX_ADVANCE_WAIT_MS), while
 * the element still holds a real picture.
 *
 * Not `currentTime`: CI traces showed one single WHEP session (one 201
 * signal, no reconnect) whose `currentTime` stepped BACK (1.663 -> 0.969)
 * when Chromium re-based a live MediaStream's clock on the Opus track joining
 * it. A decoded-frame counter only ever goes up while frames really decode.
 */
export async function expectLivePictureAdvances(page: Page, waitMs = 1_500): Promise<void> {
  const before = await readDecodedFrames(page);
  const timeout = Math.max(waitMs, MAX_ADVANCE_WAIT_MS);
  await expect
    .poll(async () => {
      const now = await readDecodedFrames(page);
      const decoded = before.totalVideoFrames !== null && now.totalVideoFrames !== null ? now.totalVideoFrames - before.totalVideoFrames : 0;
      const presented = now.presentedFrames - before.presentedFrames;
      return now.readyState >= 2 && now.videoWidth > 0 && Math.max(decoded, presented) >= MIN_ADVANCED_FRAMES;
    }, { timeout, intervals: [200], message: `the live picture froze (fewer than ${MIN_ADVANCED_FRAMES} new decoded frames within ${timeout}ms)` })
    .toBe(true);
}

export type SignalExchange = {
  readonly path: string;
  readonly url: string;
  readonly sessionId: string | null;
  readonly generation: string | null;
  readonly manualRelay: string | null;
  readonly manualDirect: string | null;
  /** null while the response has not arrived (or never will). */
  status: number | null;
  failed: boolean;
};

/**
 * Records every POST to one of the camera signal routes as it really happens
 * on the wire, request headers and response status included. Observation only.
 */
export function recordSignalExchanges(page: Page, path: string = LIVE_SIGNAL_PATH): SignalExchange[] {
  const exchanges: SignalExchange[] = [];
  const byRequest = new Map<Request, SignalExchange>();
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const url = new URL(request.url());
    if (url.pathname !== path) return;
    const headers = request.headers();
    const exchange: SignalExchange = {
      path: url.pathname,
      url: request.url(),
      sessionId: headers["x-camera-session-id"] ?? null,
      generation: headers["x-camera-peer-generation"] ?? null,
      manualRelay: headers["x-camera-manual-relay"] ?? null,
      manualDirect: headers["x-camera-manual-direct"] ?? null,
      status: null,
      failed: false,
    };
    byRequest.set(request, exchange);
    exchanges.push(exchange);
  });
  page.on("response", (response: Response) => {
    const exchange = byRequest.get(response.request());
    if (exchange) exchange.status = response.status();
  });
  page.on("requestfailed", (request) => {
    const exchange = byRequest.get(request);
    if (exchange) exchange.failed = true;
  });
  return exchanges;
}

/** Each session id's generations are positive integers that strictly increase in send order. */
export function expectStrictlyIncreasingGenerations(exchanges: readonly SignalExchange[]): void {
  const lastBySession = new Map<string, number>();
  for (const exchange of exchanges) {
    expect(exchange.sessionId, "every signal request carries X-Camera-Session-ID").not.toBeNull();
    expect(exchange.generation, "every signal request carries X-Camera-Peer-Generation").toMatch(/^[1-9]\d*$/);
    const generation = Number(exchange.generation);
    const previous = lastBySession.get(exchange.sessionId!);
    if (previous !== undefined) expect(generation, `generation for session ${exchange.sessionId} must increase`).toBeGreaterThan(previous);
    lastBySession.set(exchange.sessionId!, generation);
  }
}

// --- Real data: the ingest API, the recordings route and the SQLite file ---------
//
// Everything a camera spec needs on screen is written the way production
// writes it: narrative, live-status, YOLO marks and the YOLO heartbeat through
// the real ingest routes with the real ingest token (exactly what `.11`'s
// narrator and marker do), recordings through the Agent DVR control API (what
// the recorder itself reports). The SQLite file is touched for one thing only:
// putting it back between tests, which no API exists for.

/** Camera object id (PLAN_CAMERA.md §2.2), same constant every camera route defaults to. */
export const CAMERA_OBJECT_ID = 2;
/** model_version on every row a spec writes; resetRealCameraTables deletes by it, so seeded rows survive. */
export const E2E_MODEL_VERSION = "e2e-real-stack";
/** A fault day has no model_version (the model never ran), so its summary carries this instead. */
export const E2E_FAULT_MARK = "[e2e]";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** Asia/Shanghai has no daylight saving: a fixed +8 h is exact. Specs that read dates run the browser in that zone too. */
export const SHANGHAI_OFFSET_MS = 8 * HOUR_MS;
export const SHANGHAI_TIMEZONE = "Asia/Shanghai";

/** Shanghai midnight at or before `ms`. */
export function shanghaiMidnight(ms: number): number {
  return Math.floor((ms + SHANGHAI_OFFSET_MS) / DAY_MS) * DAY_MS - SHANGHAI_OFFSET_MS;
}

/** YYYY-MM-DD of `ms` in Shanghai -- the key the timeline and the daily narrative use in a Shanghai browser. */
export function shanghaiDateKey(ms: number): string {
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

async function ingestCall(runtime: RealE2eRuntime, method: "POST" | "PUT", path: string, body: unknown): Promise<void> {
  const response = await fetch(`${runtime.baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${runtime.ingestToken}` },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${await response.text().catch(() => "")}`);
}

/** Real `POST /api/v1/camera/narrative/daily`. A fault row's summary gets E2E_FAULT_MARK appended (the UI never shows it). */
export async function seedDailyNarrative(runtime: RealE2eRuntime, narrative: { date: string; status: "reported" | "fault"; summary: string }): Promise<void> {
  await ingestCall(runtime, "POST", "/api/v1/camera/narrative/daily", {
    object_id: CAMERA_OBJECT_ID,
    date: narrative.date,
    status: narrative.status,
    summary: narrative.status === "fault" ? `${narrative.summary} ${E2E_FAULT_MARK}` : narrative.summary,
    model_version: narrative.status === "reported" ? E2E_MODEL_VERSION : null,
    generated_at: new Date().toISOString(),
  });
}

export type NarrativeEventSeed = { readonly start: number; readonly end: number; readonly summary: string | null; readonly confidence?: number | null };

/** Real `POST /api/v1/camera/narrative/events`, one request per event (the ingest route takes one row at a time). */
export async function seedNarrativeEvents(runtime: RealE2eRuntime, events: readonly NarrativeEventSeed[]): Promise<void> {
  for (const event of events) {
    await ingestCall(runtime, "POST", "/api/v1/camera/narrative/events", {
      object_id: CAMERA_OBJECT_ID,
      event_start: new Date(event.start).toISOString(),
      event_end: new Date(event.end).toISOString(),
      summary: event.summary,
      confidence: event.confidence === undefined ? 0.8 : event.confidence,
      thumbnail_filename: null,
      model_version: E2E_MODEL_VERSION,
      generated_at: new Date(event.end).toISOString(),
    });
  }
}

export type LiveVisitSeed = { readonly start: number; readonly end: number };
export type LiveStatusSeed = {
  /** The payload's own clock; the server's `online` verdict reads its receive time, never this. */
  readonly updatedAtMs?: number;
  readonly server?: "ready" | "starting" | "restarting";
  readonly paused?: "encoding" | "memory" | "vram" | null;
  readonly current?: (LiveVisitSeed & { readonly startedAtMs: number }) | null;
  readonly queued?: readonly LiveVisitSeed[];
  readonly backlog?: number;
};

/** Real `POST /api/v1/camera/narrative/live-status` -- one heartbeat of the live narrator. */
export async function seedLiveStatus(runtime: RealE2eRuntime, seed: LiveStatusSeed = {}): Promise<void> {
  await ingestCall(runtime, "POST", "/api/v1/camera/narrative/live-status", {
    object_id: CAMERA_OBJECT_ID,
    updated_at: new Date(seed.updatedAtMs ?? Date.now()).toISOString(),
    server: seed.server ?? "ready",
    paused: seed.paused ?? null,
    current: seed.current
      ? { visit_start: new Date(seed.current.start).toISOString(), visit_end: new Date(seed.current.end).toISOString(), started_at: new Date(seed.current.startedAtMs).toISOString() }
      : null,
    queued: (seed.queued ?? []).map((visit) => ({ visit_start: new Date(visit.start).toISOString(), visit_end: new Date(visit.end).toISOString() })),
    backlog: seed.backlog ?? 0,
  });
}

export type DetectionMarkSeed = {
  readonly start: number;
  readonly end: number;
  readonly instant: number;
  readonly patterns: readonly ("person" | "person_linger" | "person_night")[];
  readonly reason: string;
  readonly confidence: number;
};

/** A mark inside `visit`: 2 s after its start, 10 s long, its best frame in the middle. */
export function markIn(visit: { readonly start: number }, reason = "有人出现"): DetectionMarkSeed {
  const start = visit.start + 2_000;
  return { start, end: start + 10_000, instant: start + 5_000, patterns: ["person"], reason, confidence: 0.9 };
}

/**
 * Real `PUT /api/v1/camera/detections` for one Shanghai day: replaces every
 * mark starting inside it, exactly as the YOLO marker writes a day. Every
 * mark's frame is the stack's real thumbnail file (runtime contract item 4).
 */
export async function seedDetections(runtime: RealE2eRuntime, dayMidnightMs: number, marks: readonly DetectionMarkSeed[]): Promise<void> {
  await ingestCall(runtime, "PUT", "/api/v1/camera/detections", {
    object_id: CAMERA_OBJECT_ID,
    day_start: new Date(dayMidnightMs).toISOString(),
    day_end: new Date(dayMidnightMs + DAY_MS).toISOString(),
    model_version: E2E_MODEL_VERSION,
    marks: marks.map((mark) => ({
      start: new Date(mark.start).toISOString(),
      end: new Date(mark.end).toISOString(),
      instant: new Date(mark.instant).toISOString(),
      patterns: [...mark.patterns],
      reason: mark.reason,
      confidence: mark.confidence,
      frame_filename: runtime.thumbnailFilename,
    })),
  });
}

export type DetectionStatusSeed = {
  readonly updatedAtMs?: number;
  readonly state?: "running" | "paused" | "idle";
  readonly pausedReason?: string | null;
  readonly mode?: "head" | "backlog";
  readonly fps?: number;
  readonly realtimeX?: number | null;
};

/** Real `PUT /api/v1/camera/detections/status` -- one heartbeat of the YOLO marker. */
export async function seedDetectionStatus(runtime: RealE2eRuntime, seed: DetectionStatusSeed = {}): Promise<void> {
  const state = seed.state ?? "running";
  await ingestCall(runtime, "PUT", "/api/v1/camera/detections/status", {
    object_id: CAMERA_OBJECT_ID,
    updated_at: new Date(seed.updatedAtMs ?? Date.now()).toISOString(),
    state,
    paused_reason: state === "paused" ? (seed.pausedReason ?? "直播优先") : null,
    mode: seed.mode ?? "head",
    backlog: { oldest_instant: null, remaining: 0 },
    fps: seed.fps ?? 2,
    realtime_x: seed.realtimeX === undefined ? 3.1 : seed.realtimeX,
  });
}

/**
 * Repeats a heartbeat the way the real narrator / marker do (every ~10 s), so
 * the server's own 45 s `online` window stays satisfied for as long as a test
 * runs. The first beat is the caller's to await; this only keeps it going.
 */
export function startHeartbeat(beat: () => Promise<void>, intervalMs = 10_000): { stop(): void } {
  let stopped = false;
  const timer = setInterval(() => {
    if (!stopped) void beat().catch(() => undefined);
  }, intervalMs);
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/**
 * Puts the real SQLite database back to what the stack seeded, then resets
 * the fault proxy and Agent DVR. Deleted: every narrative / mark row a spec
 * wrote (by E2E_MODEL_VERSION / E2E_FAULT_MARK -- the stack's own seeded
 * thumbnail row stays), both single-row heartbeats, home-egress observations,
 * every still-pending device registration, and revoked devices with their
 * (already dead) credentials. Never deleted: any live credential -- the
 * managerSessionToken and sessionToken rows stay exactly as they are.
 */
export async function resetRealCameraTables(runtime: RealE2eRuntime): Promise<void> {
  const database = new Database(runtime.dbPath, { timeout: 10_000 });
  try {
    database.transaction(() => {
      database.prepare("DELETE FROM camera_event_narrative WHERE model_version = ?").run(E2E_MODEL_VERSION);
      database.prepare("DELETE FROM camera_daily_narrative WHERE model_version = ? OR (model_version IS NULL AND summary LIKE ?)").run(E2E_MODEL_VERSION, `%${E2E_FAULT_MARK}%`);
      database.prepare("DELETE FROM camera_detection_mark WHERE model_version = ?").run(E2E_MODEL_VERSION);
      database.prepare("DELETE FROM camera_narrative_live_status").run();
      database.prepare("DELETE FROM camera_detection_status").run();
      database.prepare("DELETE FROM home_egress_observations").run();
      database
        .prepare("DELETE FROM device_sessions WHERE device_id IS NOT NULL AND device_id IN (SELECT device_id FROM device_registrations WHERE revoked_at IS NOT NULL)")
        .run();
      database.prepare("DELETE FROM device_registrations WHERE approved_at IS NULL OR revoked_at IS NOT NULL").run();
    })();
  } finally {
    database.close();
  }
  await resetFaultProxy(runtime);
  await resetAgentDvr(runtime);
}

// --- Recordings as the server sees them -------------------------------------------

export type RecordedSegment = { readonly start: number; readonly end: number; readonly containsAlert: boolean; readonly containsAiAlert: boolean };

/** Real `GET /api/v1/camera/recordings` from Node, holding the manager credential. */
export async function fetchRecordedSegments(runtime: RealE2eRuntime, startMs: number, endMs: number): Promise<RecordedSegment[]> {
  const query = `object_id=${CAMERA_OBJECT_ID}&start=${encodeURIComponent(new Date(startMs).toISOString())}&end=${encodeURIComponent(new Date(endMs).toISOString())}`;
  const response = await fetch(`${runtime.baseUrl}/api/v1/camera/recordings?${query}`, {
    headers: { Cookie: `${CAMERA_SESSION_COOKIE}=${runtime.managerSessionToken}` },
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`GET /api/v1/camera/recordings answered ${response.status}: ${await response.text().catch(() => "")}`);
  const body = (await response.json()) as { segments?: Array<{ start: string; end: string; contains_alert: boolean; contains_ai_alert: boolean }> };
  return (body.segments ?? []).map((segment) => ({ start: Date.parse(segment.start), end: Date.parse(segment.end), containsAlert: segment.contains_alert, containsAiAlert: segment.contains_ai_alert }));
}

/**
 * Waits until the server's own recordings index lists every event in
 * `events`. The server keeps one in-process index of Agent DVR's events
 * (agent-dvr-event-index.ts) that re-reads Agent DVR's head at most every
 * 20 s and only when a request reaches "now" -- so each round asks once for
 * the last hour (which is what makes it re-read) and then checks the events'
 * own days. A test never opens the page before the server can answer it.
 */
export async function waitForServerToListEvents(runtime: RealE2eRuntime, events: readonly AgentDvrEvent[], timeoutMs = 60_000): Promise<void> {
  const wanted = [...new Set(events.map((event) => event.startMs))].sort((a, b) => a - b);
  const days = [...new Set(wanted.map((start) => shanghaiMidnight(start)))];
  const deadline = Date.now() + timeoutMs;
  let missing: number[] = wanted;
  for (;;) {
    const now = Date.now();
    await fetchRecordedSegments(runtime, now - HOUR_MS, now);
    const listed = new Set<number>();
    for (const day of days) for (const segment of await fetchRecordedSegments(runtime, day, day + DAY_MS)) listed.add(segment.start);
    missing = wanted.filter((start) => !listed.has(start));
    if (missing.length === 0) return;
    if (Date.now() >= deadline) {
      throw new Error(`the server's recordings index still lacks ${missing.length} configured Agent DVR event(s) after ${timeoutMs}ms: ${missing.map((start) => new Date(start).toISOString()).join(", ")}`);
    }
    await sleep(1_000);
  }
}

let seededSecondsCache: number | null = null;

/**
 * The shortest real recording the stack seeded (runtime contract item 4), in
 * whole seconds, read back through the real recordings route. A spec's own
 * events reuse those real .mkv files, so a visit never claims to be longer
 * than the file go2rtc will actually stream for it.
 */
export async function seededRecordingSeconds(runtime: RealE2eRuntime): Promise<number> {
  if (seededSecondsCache !== null) return seededSecondsCache;
  const deadline = Date.now() + 60_000;
  for (;;) {
    const now = Date.now();
    const segments = await fetchRecordedSegments(runtime, now - 2 * DAY_MS, now);
    if (segments.length > 0) {
      seededSecondsCache = Math.max(1, Math.floor(Math.min(...segments.map((segment) => (segment.end - segment.start) / 1_000))));
      return seededSecondsCache;
    }
    if (Date.now() >= deadline) throw new Error("the recordings route lists none of the stack's seeded recordings from the last 48 hours");
    await sleep(1_000);
  }
}

// --- A day of the camera's own, per test ---------------------------------------------

/**
 * One past Shanghai day that belongs to one test. The server's event index
 * only ever ADDS rows (agent-dvr-event-index.ts), so events a spec configures
 * stay on the server for the rest of the run; giving every test its own day,
 * with an empty day either side, is what keeps one test's visits out of
 * another test's timeline. A spec freezes the browser's clock on that day
 * (freezeClockAt in camera-timeline-fixtures.ts) -- the server and every
 * request stay real.
 */
export type TestDay = { readonly midnightMs: number; readonly dateKey: string; readonly daysAgo: number };

export function testDay(daysAgo: number): TestDay {
  const midnightMs = shanghaiMidnight(Date.now()) - daysAgo * DAY_MS;
  return { midnightMs, dateKey: shanghaiDateKey(midnightMs + HOUR_MS), daysAgo };
}

/** Slots 4 days apart from 5 days back: each test's 3-day window [day-2, day] plus a buffer day never meets another's. */
const FIRST_TEST_DAY_AGO = 5;
const TEST_DAY_SPACING = 4;
const TEST_DAY_SLOTS = 80;
/** One event older than every slot, so the index's `indexed_from` precedes every test day (no "unknown" stretch). */
const ANCHOR_DAYS_AGO = 390;

/** The nearest slot whose [day-2, day+1) the server's real recordings route reports as empty. */
export async function allocateTestDay(runtime: RealE2eRuntime): Promise<TestDay> {
  for (let slot = 0; slot < TEST_DAY_SLOTS; slot += 1) {
    const day = testDay(FIRST_TEST_DAY_AGO + slot * TEST_DAY_SPACING);
    const segments = await fetchRecordedSegments(runtime, day.midnightMs - 2 * DAY_MS, day.midnightMs + DAY_MS);
    if (segments.length === 0) return day;
  }
  throw new Error(`allocateTestDay: all ${TEST_DAY_SLOTS} test-day slots already hold recordings on this stack`);
}

export type Span = { readonly start: number; readonly end: number };

/** `count` visit starts on `day`, `spacingMinutes` apart from `firstOffsetMinutes` after its midnight. */
export function visitStartsOn(day: TestDay, options: { count: number; spacingMinutes: number; firstOffsetMinutes: number }): number[] {
  return Array.from({ length: options.count }, (_, index) => day.midnightMs + (options.firstOffsetMinutes + index * options.spacingMinutes) * 60_000);
}

export type ApprovedDayOptions = {
  /** Each visit's length; capped at the shortest seeded real recording. Default 20 s. */
  readonly seconds?: number;
  /** Write a described narrative row per visit through the real ingest route. */
  readonly described?: boolean | ((index: number) => string);
  /** Which credential the browser holds; default the manager session. */
  readonly token?: string;
  /**
   * The real seeded recording every visit names, instead of cycling through
   * `recordingFilenames` -- e.g. `recordingWithoutThumbnailFilename`, whose
   * thumbnail file does not exist on disk.
   */
  readonly filename?: string;
};

/**
 * Everything the camera timeline needs for an approved viewer on `day`, all of
 * it real: the browser holds a real credential cookie, Agent DVR reports one
 * real recording (a seeded .mkv) per visit start plus the anchor event, the
 * server's own index has picked them up, and -- if asked -- the real ingest
 * route holds a described narrative per visit. Returns the visits as the
 * server lists them.
 */
export async function seedApprovedDay(runtime: RealE2eRuntime, context: BrowserContext, day: TestDay, starts: readonly number[], options: ApprovedDayOptions = {}): Promise<Span[]> {
  await applyCameraSessionCookie(context, runtime, options.token ?? runtime.managerSessionToken);
  const seconds = Math.min(options.seconds ?? 20, await seededRecordingSeconds(runtime));
  const visits = starts.map((start) => ({ start, end: start + seconds * 1_000 }));
  const events: AgentDvrEvent[] = [
    { filename: runtime.recordingFilenames[0]!, startMs: shanghaiMidnight(Date.now()) - ANCHOR_DAYS_AGO * DAY_MS + 12 * HOUR_MS, durationSeconds: seconds, sizeBytes: 1_000_000 },
    ...visits.map((visit, index) => ({
      filename: options.filename ?? runtime.recordingFilenames[index % runtime.recordingFilenames.length]!,
      startMs: visit.start,
      durationSeconds: seconds,
      sizeBytes: 1_000_000,
    })),
  ];
  await configureAgentDvr(runtime, { events });
  await waitForServerToListEvents(runtime, events);
  if (options.described) {
    const summary = typeof options.described === "function" ? options.described : (index: number) => `第 ${index + 1} 次来访经过。`;
    await seedNarrativeEvents(runtime, visits.map((visit, index) => ({ start: visit.start, end: visit.end, summary: summary(index) })));
  }
  return visits;
}

// --- Real dashboard modules in the browser ---------------------------------------

/**
 * Bundles real dashboard modules (no stand-ins) for the browser with esbuild
 * and exposes their exports as `window[globalName]`. `modules` are "@/..."
 * import paths; inject the result with page.addScriptTag({ content }).
 */
export async function bundleDashboardModules(modules: readonly string[], globalName: string): Promise<string> {
  const src = join(process.cwd(), "src");
  const built = await build({
    stdin: { contents: modules.map((module) => `export * from ${JSON.stringify(module)};`).join("\n"), resolveDir: src, loader: "ts" },
    bundle: true,
    write: false,
    format: "iife",
    globalName,
    alias: { "@": src },
    target: "es2022",
    logLevel: "error",
  });
  return built.outputFiles[0]!.text;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
