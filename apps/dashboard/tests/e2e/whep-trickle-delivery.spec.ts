import { expect, test, type Page } from "@playwright/test";
import {
  applyCameraSessionCookie,
  bundleDashboardModules,
  configureFaultProxy,
  getFaultProxyRequests,
  loadRealE2eRuntime,
  resetFaultProxy,
  sleep,
  waitForOneFlowingConsumer,
  waitForZeroConsumers,
  webrtcConsumerCount,
  type FaultProxyRequest,
  type RealE2eRuntime,
} from "../support/real-e2e-env";

// WhepSignaling (features/media/whep-signaling.ts) in a real Chromium with a
// real RTCPeerConnection, against the REAL go2rtc of the real-stack run
// (PLAN-2026-12-27 §3.1 item 3). The page is opened on the fault proxy's own
// origin, which forwards to go2rtc unchanged, so the WHEP endpoint is
// same-origin `/api/webrtc?src=...` exactly as go2rtc serves it. Nothing in
// the browser is intercepted or replaced; the only scripted part is the fault
// proxy in front of go2rtc (tests/support/real-e2e-env.ts, contract item 5),
// which holds or refuses a request the way a slow or broken path would.
//
// What each test proves is read back from two real places: the proxy's own
// request log (what really went over the wire, bodies included) and go2rtc's
// /api/streams (whether a viewer exists on the far end -- zero zombies).
//
// The `.88` forwarding routes are in the loop only for the data-channel test
// at the bottom, which goes through /api/v1/camera/data/signal to prove the
// `m=application` fragment reaches go2rtc.

test.describe.configure({ mode: "serial" });
test.use({ serviceWorkers: "block" });

/** The lightest tier: one cold start for the whole file. */
const STREAM = "cam158_480";
const WHEP_PATH = `/api/webrtc?src=${STREAM}`;

type WhepKit = typeof import("@/features/media/whep-signaling");
type WhepStartOptions = { readonly url: string; readonly offerTimeoutMs?: number };
type WhepResult = { negotiateError: string | null; answered: boolean; generated: string[]; trickleEnded: string | null; resourceUrl: string | null };
type WhepPageApi = {
  /** Builds pc + WhepSignaling (listener first), applies the local offer and starts negotiate() in the background. */
  start(options: WhepStartOptions): Promise<void>;
  /** Waits for negotiate() to settle and reports. */
  result(): Promise<WhepResult>;
  /** Applies the answer negotiate() returned; the tests that script trickle failures hold this back so ICE stays down. */
  applyAnswer(): Promise<void>;
  /** Resolves with the final ICE state: "connected"/"completed", or whatever it was at the deadline. */
  waitIceConnected(timeoutMs: number): Promise<string>;
  close(): void;
};

let runtime: RealE2eRuntime;
let whepBundle = "";
let dataBundle = "";

test.beforeAll(async () => {
  runtime = loadRealE2eRuntime();
  whepBundle = await bundleDashboardModules(["@/features/media/whep-signaling"], "WhepSignalingKit");
  dataBundle = await bundleDashboardModules(["@/features/media/data-session"], "MediaDataKit");
});

test.beforeEach(async () => {
  await resetFaultProxy(runtime);
});

test.afterEach(async ({ page }) => {
  // Leave the way a viewer does, so whatever the test left open is torn down by the page itself.
  await page.goto("about:blank");
  await resetFaultProxy(runtime);
  await waitForZeroConsumers(runtime, STREAM, 30_000);
});

async function openWhepPage(page: Page): Promise<void> {
  // go2rtc's own web UI, through the proxy: a real page on the origin the WHEP endpoint lives on.
  await page.goto(`${runtime.faultProxyUrl}/`);
  await page.addScriptTag({ content: whepBundle });
  await page.evaluate(() => {
    const kit = (window as unknown as { WhepSignalingKit: WhepKit }).WhepSignalingKit;
    const state: WhepResult = { negotiateError: null, answered: false, generated: [], trickleEnded: null, resourceUrl: null };
    let pc: RTCPeerConnection | null = null;
    let signaling: InstanceType<WhepKit["WhepSignaling"]> | null = null;
    let answerSdp: string | null = null;
    let negotiating: Promise<void> = Promise.resolve();
    const api: WhepPageApi = {
      async start(options) {
        // No ICE servers: host candidates only, gathered (and ended) within milliseconds.
        const connection = new RTCPeerConnection({ iceServers: [], bundlePolicy: "max-bundle" });
        pc = connection;
        connection.addTransceiver("video", { direction: "recvonly" });
        connection.addEventListener("icecandidate", (event) => {
          if (event.candidate?.candidate) state.generated.push(event.candidate.candidate);
        });
        const offer = await connection.createOffer();
        const created = new kit.WhepSignaling(connection, options.url, {}, {}, "application/sdp", {
          offerTimeoutMs: options.offerTimeoutMs,
          mediaType: "video",
          onTrickleEnded: (reason) => {
            state.trickleEnded = `${reason.kind}:${reason.kind === "rejected" ? reason.status : reason.failures}`;
          },
        });
        signaling = created;
        await connection.setLocalDescription(offer);
        negotiating = created.negotiate().then(
          (result) => {
            state.answered = true;
            state.resourceUrl = result.resourceUrl;
            answerSdp = result.answerSdp;
          },
          (error: Error) => {
            state.negotiateError = `${error.name}: ${error.message}`;
          },
        );
      },
      async result() {
        await negotiating;
        return state;
      },
      async applyAnswer() {
        await negotiating;
        if (!pc || answerSdp === null) throw new Error("no answer to apply");
        await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
      },
      async waitIceConnected(timeoutMs) {
        const deadline = performance.now() + timeoutMs;
        while (pc && performance.now() < deadline) {
          if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") return pc.iceConnectionState;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return pc ? pc.iceConnectionState : "no-peer-connection";
      },
      close() {
        signaling?.close();
        pc?.close();
      },
    };
    (window as unknown as { whep: WhepPageApi }).whep = api;
  });
}

function whepApi(page: Page) {
  return {
    start: (options: WhepStartOptions) => page.evaluate((opts) => (window as unknown as { whep: WhepPageApi }).whep.start(opts), options),
    result: () => page.evaluate(() => (window as unknown as { whep: WhepPageApi }).whep.result()),
    applyAnswer: () => page.evaluate(() => (window as unknown as { whep: WhepPageApi }).whep.applyAnswer()),
    waitIceConnected: (timeoutMs: number) => page.evaluate((ms) => (window as unknown as { whep: WhepPageApi }).whep.waitIceConnected(ms), timeoutMs),
    close: () => page.evaluate(() => (window as unknown as { whep: WhepPageApi }).whep.close()),
  };
}

const candidateLines = (body: string | null) => (body ?? "").split(/\r?\n/).filter((line) => line.startsWith("a=candidate:")).map((line) => line.slice(2));
const isWhepPatch = (request: FaultProxyRequest) => request.method === "PATCH" && request.path.startsWith("/api/webrtc/");
const isWhepPost = (request: FaultProxyRequest) => request.method === "POST" && request.path.startsWith("/api/webrtc");

test("a real offer gets go2rtc's 201, the picture flows, and close() DELETEs the resource so go2rtc drops the viewer", async ({ page }) => {
  await openWhepPage(page);
  const whep = whepApi(page);
  await whep.start({ url: WHEP_PATH });
  const result = await whep.result();
  expect(result.negotiateError).toBeNull();
  expect(result.answered).toBe(true);
  expect(result.resourceUrl).toContain("/api/webrtc/");

  await whep.applyAnswer();
  expect(await whep.waitIceConnected(20_000)).toMatch(/^(connected|completed)$/);
  await waitForOneFlowingConsumer(runtime, STREAM, 30_000);

  const posts = (await getFaultProxyRequests(runtime)).filter(isWhepPost);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ status: 201, forwarded: true, aborted: false });
  expect(posts[0]!.body ?? "").toContain("a=ice-ufrag:");

  await whep.close();
  const resourcePath = new URL(result.resourceUrl!).pathname;
  await expect
    .poll(async () => (await getFaultProxyRequests(runtime)).filter((request) => request.method === "DELETE").map((request) => request.path), { timeout: 10_000 })
    .toContain(resourcePath);
  await waitForZeroConsumers(runtime, STREAM, 20_000);
});

test("a PATCH that fails once (502) is sent again, and every candidate the browser made reaches go2rtc", async ({ page }) => {
  // Refused by the proxy itself, once; the retry goes through to go2rtc.
  await configureFaultProxy(runtime, { rules: [{ method: "PATCH", pathPrefix: "/api/webrtc/", status: 502, times: 1 }] });
  await openWhepPage(page);
  const whep = whepApi(page);
  await whep.start({ url: WHEP_PATH });
  const result = await whep.result();
  expect(result.negotiateError).toBeNull();

  // The answer is held back, so ICE cannot be up yet and the retry (0.5s after the 502) must happen.
  await expect
    .poll(async () => (await getFaultProxyRequests(runtime)).filter(isWhepPatch).some((request, index) => index > 0 && request.forwarded && (request.body ?? "").includes("a=end-of-candidates")), { timeout: 15_000 })
    .toBe(true);

  const patches = (await getFaultProxyRequests(runtime)).filter(isWhepPatch);
  expect(patches[0]).toMatchObject({ status: 502, forwarded: false });
  const acknowledged = patches.slice(1).filter((request) => request.forwarded && request.status !== null && request.status < 300);
  expect(acknowledged.length).toBeGreaterThan(0);
  const acknowledgedCandidates = acknowledged.flatMap((request) => candidateLines(request.body));
  const refreshed = await whep.result();
  expect(refreshed.generated.length).toBeGreaterThan(0);
  expect(new Set(acknowledgedCandidates)).toEqual(new Set(refreshed.generated));
  // The refused batch was resent, not skipped.
  for (const line of candidateLines(patches[0]!.body)) expect(acknowledgedCandidates).toContain(line);
  for (const request of patches) expect(request.body ?? "").toContain("m=video 9 UDP/TLS/RTP/SAVPF 0");
  expect(refreshed.trickleEnded).toBeNull();

  // The session is real all the way: apply the answer and the picture flows.
  await whep.applyAnswer();
  expect(await whep.waitIceConnected(20_000)).toMatch(/^(connected|completed)$/);
  await waitForOneFlowingConsumer(runtime, STREAM, 30_000);
  await whep.close();
  await waitForZeroConsumers(runtime, STREAM, 20_000);
});

test("a PATCH answered 404 ends delivery at once and says why, with no further PATCH", async ({ page }) => {
  await configureFaultProxy(runtime, { rules: [{ method: "PATCH", pathPrefix: "/api/webrtc/", status: 404 }] });
  await openWhepPage(page);
  const whep = whepApi(page);
  await whep.start({ url: WHEP_PATH });
  expect((await whep.result()).negotiateError).toBeNull();

  await expect.poll(async () => (await getFaultProxyRequests(runtime)).filter(isWhepPatch).length, { timeout: 10_000 }).toBe(1);
  // Longer than the first backoff step (0.5s): a retry would have shown up by now.
  await sleep(1_500);
  expect((await getFaultProxyRequests(runtime)).filter(isWhepPatch)).toHaveLength(1);
  expect((await whep.result()).trickleEnded).toBe("rejected:404");

  // The resource go2rtc created for the POST is released by close(), not left behind.
  expect(await webrtcConsumerCount(runtime, STREAM)).toBe(1);
  await whep.close();
  await waitForZeroConsumers(runtime, STREAM, 20_000);
});

test("closing while the offer is still on its way aborts the POST, and go2rtc never gets a viewer", async ({ page }) => {
  await configureFaultProxy(runtime, { rules: [{ method: "POST", pathPrefix: "/api/webrtc", delayMs: 3_000 }] });
  await openWhepPage(page);
  const whep = whepApi(page);
  await whep.start({ url: WHEP_PATH });
  await expect.poll(async () => (await getFaultProxyRequests(runtime)).filter(isWhepPost).length, { timeout: 5_000 }).toBe(1);
  await whep.close();

  const result = await whep.result();
  expect(result.negotiateError).toContain("WhepSignalingClosedError");
  // Past the proxy's hold: had the abort not reached it, the POST would be forwarded now.
  await sleep(3_500);
  const posts = (await getFaultProxyRequests(runtime)).filter(isWhepPost);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ aborted: true, forwarded: false });
  expect(await webrtcConsumerCount(runtime, STREAM)).toBe(0);
  expect((await getFaultProxyRequests(runtime)).filter(isWhepPatch)).toHaveLength(0);
});

test("an offer that outlives offerTimeoutMs fails with WhepSignalingTimeoutError, and nothing is left on go2rtc", async ({ page }) => {
  await configureFaultProxy(runtime, { rules: [{ method: "POST", pathPrefix: "/api/webrtc", delayMs: 4_000 }] });
  await openWhepPage(page);
  const whep = whepApi(page);
  await whep.start({ url: WHEP_PATH, offerTimeoutMs: 1_000 });

  const result = await whep.result();
  expect(result.negotiateError).toBe("WhepSignalingTimeoutError: WHEP offer timed out after 1000ms");
  await sleep(4_500);
  const posts = (await getFaultProxyRequests(runtime)).filter(isWhepPost);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ aborted: true, forwarded: false });
  expect(await webrtcConsumerCount(runtime, STREAM)).toBe(0);
});

test("a data-channel session trickles RFC 8840 m=application fragments through the real data signal route to go2rtc", async ({ page, context }) => {
  await applyCameraSessionCookie(context, runtime, runtime.managerSessionToken);
  // Any real page on the dashboard's origin: the data signal route is same-origin and cookie-gated.
  // Not /offline (online, its recovery script sends the page back to /, mid-evaluate), not /status
  // (a server redirect to /), not /dev/playback-speed (404 unless its harness env is set): the
  // public liveness probe is a plain same-origin document that stays put and opens nothing.
  await page.goto("/api/v1/health/live");
  await page.addScriptTag({ content: dataBundle });
  const outcome = await page.evaluate(async () => {
    const kit = (window as unknown as { MediaDataKit: typeof import("@/features/media/data-session") }).MediaDataKit;
    const probe = await fetch("/api/v1/camera/access", { cache: "no-store" });
    const body = (await probe.json()) as { ice_servers?: RTCIceServer[] };
    const end = Date.now() + 30 * 60_000;
    const start = end - 25 * 60 * 60_000;
    const session = await kit.MediaDataSession.connect({
      signalUrl: `/api/v1/camera/data/signal?object_id=2&start=${encodeURIComponent(new Date(start).toISOString())}&end=${encodeURIComponent(new Date(end).toISOString())}`,
      sessionId: `e2e-trickle-${Date.now()}`,
      route: "auto",
      iceServers: Array.isArray(body.ice_servers) ? body.ice_servers : [],
    });
    // connect() resolves when the three channels open; Chromium may update
    // pc.connectionState to "connected" a task later, so wait (up to 5 s) for it.
    const deadline = Date.now() + 5_000;
    while (session.connectionState !== "connected" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const state = session.connectionState;
    session.close();
    return { state, entries: session.entries.length };
  });
  expect(outcome.state).toBe("connected");

  await expect
    .poll(async () => (await getFaultProxyRequests(runtime)).filter((request) => request.method === "PATCH" && request.path.startsWith("/api/datasession/")).length, { timeout: 10_000 })
    .toBeGreaterThan(0);
  const patches = (await getFaultProxyRequests(runtime)).filter((request) => request.method === "PATCH" && request.path.startsWith("/api/datasession/"));
  for (const request of patches) {
    expect(request.body ?? "").toContain("m=application 9 UDP/DTLS/SCTP webrtc-datachannel");
    expect(request.body ?? "").not.toContain("m=video");
  }
  const posts = (await getFaultProxyRequests(runtime)).filter((request) => request.method === "POST" && request.path.startsWith("/api/datasession"));
  expect(posts.length).toBeGreaterThan(0);
  expect(posts[posts.length - 1]).toMatchObject({ status: 201, forwarded: true });
});
