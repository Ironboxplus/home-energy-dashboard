import { expect, test, type Page } from "@playwright/test";
import {
  applyCameraSessionCookie,
  configureFaultProxy,
  consumerUsesRelay,
  expectLivePicture,
  expectLivePictureAdvances,
  expectStrictlyIncreasingGenerations,
  fetchGo2rtcStreams,
  getFaultProxyRequests,
  isFlowingConsumer,
  loadRealE2eRuntime,
  openCameraDetail,
  openLiveSettings,
  recordSignalExchanges,
  resetFaultProxy,
  sleep,
  waitForConsumerCount,
  waitForOneFlowingConsumer,
  waitForZeroConsumers,
  webrtcConsumerCount,
  webrtcConsumers,
  type FaultProxyRequest,
  type RealE2eRuntime,
} from "../support/real-e2e-env";

// The live preview against the REAL stack (PLAN-2026-12-27 §3.1 item 3): real
// `next start`, real go2rtc fed by a live ffmpeg source, real coturn, real
// SQLite credentials, real Chromium RTCPeerConnection. Nothing in the page is
// intercepted or replaced. What a test asserts is read from real places only:
// the <video> element's own readyState/videoWidth, the requests the browser
// really sent, the fault proxy's log of what really reached go2rtc, and
// go2rtc's own /api/streams (a viewer that exists, flows, or -- after a
// teardown -- is really gone: zero zombies).
//
// The bug this file exists for (2026-12-27, "怎么就非得第二次才能成功"): the
// first attempt hit the browser's 20s offer timeout one tick before the
// server's own 20s, left a zombie consumer on go2rtc, and only the second
// attempt -- riding the zombie's hot producer -- connected. Every test below
// starts from a cold tier (afterEach waits until go2rtc has no viewer left)
// and asserts the FIRST signal request is the one that plays.

test.use({ serviceWorkers: "block" });

/** Default picker value in a fresh browser: 高清 1080p. */
const DEFAULT_STREAM = "cam158_1080";
const TIER_STREAMS = ["cam158_1080", "cam158_720", "cam158_480"] as const;
/** A cold tier: ffmpeg spin-up + its first GOP + ICE. Generous, but the point is that ONE attempt gets there. */
const FIRST_PICTURE_MS = 60_000;
const LOADING_OVERLAY = /正在准备直播…|正在连接直播…/;
const PASSWORD_FIELD = 'input[type="password"]';

let runtime: RealE2eRuntime;

test.beforeAll(() => {
  runtime = loadRealE2eRuntime();
});

test.beforeEach(async () => {
  await resetFaultProxy(runtime);
});

test.afterEach(async ({ page }) => {
  // Leaving the way a viewer does (pagehide), then proving the far end agrees: no viewer left on any tier.
  await page.goto("about:blank");
  await resetFaultProxy(runtime);
  for (const stream of TIER_STREAMS) await waitForZeroConsumers(runtime, stream, 30_000);
});

async function signIn(page: Page): Promise<void> {
  // A password session issued by the real stack -- the browser holds it exactly as it would after logging in once.
  await applyCameraSessionCookie(page.context(), runtime, runtime.managerSessionToken);
}

/** Marks the page hidden or visible and fires the real visibilitychange event, as a lock screen / unlock does. */
async function setVisibility(page: Page, visibility: "hidden" | "visible"): Promise<void> {
  await page.evaluate((next) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => next });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => next === "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, visibility);
}

/**
 * Keeps a handle on every real RTCPeerConnection the page constructs (a plain
 * subclass: every method and event is the browser's own), so a test can do
 * what the OS does to a backgrounded tab -- close the connection under the
 * component's feet.
 */
async function trackPeerConnections(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const Native = window.RTCPeerConnection;
    const constructed: RTCPeerConnection[] = [];
    class TrackedPeerConnection extends Native {
      constructor(configuration?: RTCConfiguration) {
        super(configuration);
        constructed.push(this);
      }
    }
    (window as unknown as { __realPeerConnections: RTCPeerConnection[] }).__realPeerConnections = constructed;
    window.RTCPeerConnection = TrackedPeerConnection as typeof RTCPeerConnection;
  });
}

/** The live preview's own connection (the tracked one receiving video): its real configuration and selected local candidate type. */
async function livePeerConnectionFacts(page: Page): Promise<{ iceServerUrls: string[]; bundlePolicy: string | null; iceTransportPolicy: string | null; localCandidateType: string | null }> {
  return page.evaluate(async () => {
    const constructed = (window as unknown as { __realPeerConnections?: RTCPeerConnection[] }).__realPeerConnections ?? [];
    const live = constructed.filter((pc) => pc.signalingState !== "closed" && pc.getTransceivers().some((transceiver) => transceiver.receiver.track.kind === "video"));
    const pc = live[live.length - 1];
    if (!pc) return { iceServerUrls: [], bundlePolicy: null, iceTransportPolicy: null, localCandidateType: null };
    const configuration = pc.getConfiguration();
    const iceServerUrls = (configuration.iceServers ?? []).flatMap((server) => (Array.isArray(server.urls) ? server.urls : [server.urls]));
    const report = await pc.getStats();
    let pairId: string | null = null;
    for (const stat of report.values() as IterableIterator<{ type?: string; selectedCandidatePairId?: string }>) {
      if (stat.type === "transport" && stat.selectedCandidatePairId) pairId = stat.selectedCandidatePairId;
    }
    let localCandidateType: string | null = null;
    if (pairId !== null) {
      const pair = report.get(pairId) as { localCandidateId?: string } | undefined;
      const local = pair?.localCandidateId ? (report.get(pair.localCandidateId) as { candidateType?: string } | undefined) : undefined;
      localCandidateType = local?.candidateType ?? null;
    }
    return { iceServerUrls, bundlePolicy: configuration.bundlePolicy ?? null, iceTransportPolicy: configuration.iceTransportPolicy ?? null, localCandidateType };
  });
}

const isGo2rtcWhepPost = (request: FaultProxyRequest) => request.method === "POST" && request.path.startsWith("/api/webrtc");
const headerOf = (request: FaultProxyRequest, name: string) => request.headers[name.toLowerCase()] ?? null;

test("the home screen does not probe or signal for the camera before the card is opened", async ({ page }) => {
  await signIn(page);
  const cameraCalls: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/v1/camera/access") || path.startsWith("/api/v1/camera/signal")) cameraCalls.push(path);
  });
  await page.goto("/");
  await page.waitForTimeout(1_000);
  expect(cameraCalls).toEqual([]);
});

test("signalling stays on the dashboard's own origin: the browser never talks to go2rtc or the proxy in front of it", async ({ page, baseURL }) => {
  await signIn(page);
  const offOrigin: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (url.startsWith("data:") || url.startsWith("blob:")) return;
    if (baseURL === undefined || !url.startsWith(baseURL)) offOrigin.push(url);
  });
  await openCameraDetail(page);
  await expectLivePicture(page, FIRST_PICTURE_MS);
  const go2rtcOrigins = [new URL(runtime.go2rtcApiUrl).origin, new URL(runtime.faultProxyUrl).origin];
  expect(offOrigin.filter((url) => go2rtcOrigins.some((origin) => url.startsWith(origin)))).toEqual([]);
});

test("unapproved: a real 401, a wrong password gets its own sentence, the real one connects in place on the FIRST attempt without a reload", async ({ page }) => {
  const accessStatuses: number[] = [];
  const loginStatuses: number[] = [];
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (path === "/api/v1/camera/access") accessStatuses.push(response.status());
    if (path === "/api/v1/camera/login") loginStatuses.push(response.status());
  });
  const exchanges = recordSignalExchanges(page);
  const navigations: string[] = [];
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) navigations.push(frame.url()); });

  await openCameraDetail(page);
  await expect(page.getByText("等待授权。已经通知家人，稍后会自动开始。")).toBeVisible();
  expect(accessStatuses).toContain(401);
  // Never asked to type anything until the viewer asks to.
  await expect(page.locator(PASSWORD_FIELD)).toHaveCount(0);
  expect(exchanges).toHaveLength(0);
  const navigationsBeforeLogin = navigations.length;

  await page.getByRole("button", { name: "我知道密码" }).click();
  const field = page.locator(PASSWORD_FIELD);
  await expect(field).toHaveCount(1);
  await expect(field).not.toBeFocused();
  await field.fill(`not-${runtime.cameraPassword}-${Date.now()}`);
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.getByText("密码不对，请再输入一次。")).toBeVisible();
  await expect(page.getByText("网络不通")).toHaveCount(0);
  expect(loginStatuses).toEqual([401]);

  await field.fill(runtime.cameraPassword);
  await page.getByRole("button", { name: "登录" }).click();
  await expectLivePicture(page, FIRST_PICTURE_MS);
  await expectLivePictureAdvances(page);

  expect(loginStatuses.slice(-1)).toEqual([200]);
  expect(navigations.length, "logging in must not reload the page").toBe(navigationsBeforeLogin);
  expect(exchanges.map((exchange) => exchange.status), "the first signal request after logging in is the one that plays").toEqual([201]);
  // A password session may approve devices: the management entry appears beside the playing picture.
  await expect(page.getByTestId("camera-device-management")).toBeVisible();
  await waitForOneFlowingConsumer(runtime, DEFAULT_STREAM, 20_000);
});

test("first connection always succeeds: one signal POST, 201, a real decoded picture, one flowing go2rtc viewer, generation 1 forwarded", async ({ page }) => {
  await signIn(page);
  const exchanges = recordSignalExchanges(page);
  await openCameraDetail(page);

  const picture = await expectLivePicture(page, FIRST_PICTURE_MS);
  expect(picture.videoWidth).toBeGreaterThan(0);
  expect(picture.videoHeight).toBeGreaterThan(0);
  await expectLivePictureAdvances(page);

  expect(exchanges).toHaveLength(1);
  expect(exchanges[0]).toMatchObject({ status: 201, failed: false, generation: "1" });
  expect(exchanges[0]!.url).toContain("quality=1080");
  await expect(page.getByTestId("camera-live-reconnect")).toHaveCount(0);

  const consumer = await waitForOneFlowingConsumer(runtime, DEFAULT_STREAM, 20_000);
  expect(isFlowingConsumer(consumer)).toBe(true);

  // What reached go2rtc: exactly one WHEP POST, carrying the session id and generation the browser sent.
  const posts = (await getFaultProxyRequests(runtime)).filter(isGo2rtcWhepPost);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ status: 201, forwarded: true, aborted: false });
  expect(headerOf(posts[0]!, "X-Go2rtc-Session-Id")).toBe(exchanges[0]!.sessionId);
  expect(headerOf(posts[0]!, "X-Go2rtc-Peer-Generation")).toBe("1");
});

test("the real peer connection gets the probe's coturn server and bundles everything on one transport (max-bundle)", async ({ page }) => {
  await trackPeerConnections(page);
  await signIn(page);
  await openCameraDetail(page);
  await expectLivePicture(page, FIRST_PICTURE_MS);
  const facts = await livePeerConnectionFacts(page);
  const turnHostPort = runtime.turnUrl.replace(/^turns?:/i, "").split("?")[0]!;
  expect(facts.iceServerUrls.some((url) => /^turns?:/i.test(url) && url.includes(turnHostPort)), `TURN ${turnHostPort} missing from ${JSON.stringify(facts.iceServerUrls)}`).toBe(true);
  expect(facts.bundlePolicy).toBe("max-bundle");
  expect(facts.iceTransportPolicy).toBe("all");
});

test("connection route: relay really goes through coturn, direct and auto really connect, each a fresh session with its own picture", async ({ page }) => {
  await trackPeerConnections(page);
  await signIn(page);
  const exchanges = recordSignalExchanges(page);
  await openCameraDetail(page);
  await expectLivePicture(page, FIRST_PICTURE_MS);
  expect(exchanges).toHaveLength(1);
  expect(exchanges[0]).toMatchObject({ manualRelay: null, manualDirect: null, status: 201 });

  // 只走中转
  await openLiveSettings(page);
  await page.getByTestId("camera-route-relay").click();
  await expect.poll(() => exchanges.length).toBe(2);
  await expect.poll(() => exchanges[1]!.status, { timeout: 30_000 }).toBe(201);
  expect(exchanges[1]).toMatchObject({ manualRelay: "1", manualDirect: null });
  expect(exchanges[1]!.sessionId, "a route change starts a fresh ICE session").not.toBe(exchanges[0]!.sessionId);
  await expectLivePicture(page, FIRST_PICTURE_MS);
  await expectLivePictureAdvances(page);
  await waitForOneFlowingConsumer(runtime, DEFAULT_STREAM, 30_000);
  await expect
    .poll(async () => {
      const [consumer] = webrtcConsumers(await fetchGo2rtcStreams(runtime), DEFAULT_STREAM);
      return consumer ? consumerUsesRelay(consumer) : false;
    }, { timeout: 20_000, message: "the relay route's viewer must sit on a coturn relay candidate" })
    .toBe(true);
  // And from the browser's own side: relay-only policy, and the selected pair's local half is a coturn relay candidate.
  await expect.poll(async () => (await livePeerConnectionFacts(page)).localCandidateType, { timeout: 20_000 }).toBe("relay");
  expect((await livePeerConnectionFacts(page)).iceTransportPolicy).toBe("relay");
  await openLiveSettings(page);
  await expect(page.getByTestId("camera-route-relay")).toHaveAttribute("aria-checked", "true");

  // 只走直连
  await page.getByTestId("camera-route-direct").click();
  await expect.poll(() => exchanges.length).toBe(3);
  await expect.poll(() => exchanges[2]!.status, { timeout: 30_000 }).toBe(201);
  expect(exchanges[2]).toMatchObject({ manualRelay: null, manualDirect: "1" });
  await expectLivePicture(page, FIRST_PICTURE_MS);
  await expectLivePictureAdvances(page);
  const direct = await waitForOneFlowingConsumer(runtime, DEFAULT_STREAM, 30_000);
  expect(consumerUsesRelay(direct), "the direct route never relays").toBe(false);
  const directFacts = await livePeerConnectionFacts(page);
  expect(directFacts.iceServerUrls.some((url) => /^turns?:/i.test(url)), "the direct route hands the browser no TURN server").toBe(false);
  expect(directFacts.localCandidateType).not.toBe("relay");

  // 自动
  await openLiveSettings(page);
  await page.getByTestId("camera-route-auto").click();
  await expect.poll(() => exchanges.length).toBe(4);
  await expect.poll(() => exchanges[3]!.status, { timeout: 30_000 }).toBe(201);
  expect(exchanges[3]).toMatchObject({ manualRelay: null, manualDirect: null });
  await expectLivePicture(page, FIRST_PICTURE_MS);
  await waitForOneFlowingConsumer(runtime, DEFAULT_STREAM, 30_000);

  expect(new Set(exchanges.map((exchange) => exchange.sessionId)).size).toBe(4);
  expectStrictlyIncreasingGenerations(exchanges);
});

test.describe("background and lock screen", () => {
  test("a sub-second hidden->visible blip (notification shade) does not reconnect; the picture never stops", async ({ page }) => {
    await signIn(page);
    const exchanges = recordSignalExchanges(page);
    await openCameraDetail(page);
    await expectLivePicture(page, FIRST_PICTURE_MS);
    expect(exchanges).toHaveLength(1);

    await setVisibility(page, "hidden");
    await setVisibility(page, "visible");

    await page.waitForTimeout(1_500);
    await expect(page.getByText(LOADING_OVERLAY)).toHaveCount(0);
    await expectLivePictureAdvances(page);
    expect(exchanges, "a blip must not trigger a second signal request").toHaveLength(1);
    await waitForOneFlowingConsumer(runtime, DEFAULT_STREAM, 10_000);
  });

  test("hidden past the grace period: the session is torn down on go2rtc too, and unlocking reconnects on the same ICE session with the next generation", async ({ page }) => {
    await signIn(page);
    const exchanges = recordSignalExchanges(page);
    await openCameraDetail(page);
    await expectLivePicture(page, FIRST_PICTURE_MS);
    await waitForOneFlowingConsumer(runtime, DEFAULT_STREAM, 20_000);

    await setVisibility(page, "hidden");
    // HIDDEN_TEARDOWN_GRACE_MS is 8s; the far end must really let go, not just the page.
    await waitForZeroConsumers(runtime, DEFAULT_STREAM, 20_000);
    expect(exchanges).toHaveLength(1);

    await setVisibility(page, "visible");
    await expect(page.getByText(LOADING_OVERLAY)).toBeVisible({ timeout: 5_000 });
    await expectLivePicture(page, FIRST_PICTURE_MS);
    await expectLivePictureAdvances(page);

    expect(exchanges.map((exchange) => exchange.status)).toEqual([201, 201]);
    expect(exchanges[1]!.sessionId, "a lock screen is the same viewing session").toBe(exchanges[0]!.sessionId);
    expectStrictlyIncreasingGenerations(exchanges);
    await waitForOneFlowingConsumer(runtime, DEFAULT_STREAM, 20_000);
  });

  test("the OS kills the connection while hidden: unlocking tears the dead session down (its WHEP resource DELETEd) before reconnecting, leaving exactly one viewer", async ({ page }) => {
    await trackPeerConnections(page);
    await signIn(page);
    const exchanges = recordSignalExchanges(page);
    await openCameraDetail(page);
    await expectLivePicture(page, FIRST_PICTURE_MS);
    await waitForOneFlowingConsumer(runtime, DEFAULT_STREAM, 20_000);
    const liveDeletes = async () => (await getFaultProxyRequests(runtime)).filter((request) => request.method === "DELETE" && request.forwarded && request.path.startsWith("/api/webrtc/")).length;
    const deletesBefore = await liveDeletes();

    await setVisibility(page, "hidden");
    // Well inside the 8s grace: the component's own teardown has not run, the OS just closed the transport.
    // Only the live preview's connection (the one receiving video); the day's data session is left alone.
    const closed = await page.evaluate(() => {
      const constructed = (window as unknown as { __realPeerConnections?: RTCPeerConnection[] }).__realPeerConnections ?? [];
      let count = 0;
      for (const pc of constructed) {
        const receivesVideo = pc.getTransceivers().some((transceiver) => transceiver.receiver.track.kind === "video");
        if (pc.signalingState !== "closed" && receivesVideo) {
          pc.close();
          count += 1;
        }
      }
      return count;
    });
    expect(closed).toBe(1);
    await setVisibility(page, "visible");

    await expectLivePicture(page, FIRST_PICTURE_MS);
    expect(exchanges.map((exchange) => exchange.status)).toEqual([201, 201]);
    expect(exchanges[1]!.sessionId).toBe(exchanges[0]!.sessionId);
    expectStrictlyIncreasingGenerations(exchanges);
    // stop() ran for the dead session: its resource was released on go2rtc, not left to time out.
    await expect.poll(liveDeletes, { timeout: 10_000 }).toBeGreaterThan(deletesBefore);
    await waitForOneFlowingConsumer(runtime, DEFAULT_STREAM, 20_000);
    // And it stays at one: no second connection racing the first.
    await sleep(3_000);
    expect(await webrtcConsumerCount(runtime, DEFAULT_STREAM)).toBe(1);
    expect(exchanges).toHaveLength(2);
  });
});

test.describe("slow upstream and leaving", () => {
  test("leaving while the offer is held upstream aborts it all the way: go2rtc never gets a viewer (zero zombies)", async ({ page }) => {
    await configureFaultProxy(runtime, { rules: [{ method: "POST", pathPrefix: "/api/webrtc", delayMs: 6_000 }] });
    await signIn(page);
    const exchanges = recordSignalExchanges(page);
    await openCameraDetail(page);
    await expect.poll(() => exchanges.length, { timeout: 20_000 }).toBe(1);
    await expect.poll(async () => (await getFaultProxyRequests(runtime)).filter(isGo2rtcWhepPost).length, { timeout: 10_000 }).toBe(1);

    await page.goto("about:blank");
    // Past the proxy's hold: a request the abort did not reach would be forwarded by now.
    await sleep(7_000);
    const posts = (await getFaultProxyRequests(runtime)).filter(isGo2rtcWhepPost);
    expect(posts).toHaveLength(1);
    expect(posts[0], "the dashboard must cancel its upstream request when the browser goes away").toMatchObject({ aborted: true, forwarded: false });
    expect(await webrtcConsumerCount(runtime, DEFAULT_STREAM)).toBe(0);
  });

  test("a go2rtc slower than the server's 20s budget comes back as the server's own 502 (the browser's 25s offer budget never fires first), with nothing left behind; 重新连接 then plays", async ({ page }) => {
    await configureFaultProxy(runtime, { rules: [{ method: "POST", pathPrefix: "/api/webrtc", delayMs: 22_000, times: 1 }] });
    await signIn(page);
    const exchanges = recordSignalExchanges(page);
    await openCameraDetail(page);
    await expect.poll(() => exchanges.length, { timeout: 20_000 }).toBe(1);

    await expect.poll(() => exchanges[0]!.status, { timeout: 24_000, message: "the server's own timeout must answer before the browser's" }).toBe(502);
    expect(exchanges[0]!.failed, "the browser did not abort the offer itself").toBe(false);
    const reconnect = page.getByTestId("camera-live-reconnect");
    await expect(reconnect).toBeVisible();

    await sleep(3_000);
    const held = (await getFaultProxyRequests(runtime)).filter(isGo2rtcWhepPost);
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ aborted: true, forwarded: false });
    expect(await webrtcConsumerCount(runtime, DEFAULT_STREAM)).toBe(0);

    await reconnect.click();
    await expectLivePicture(page, FIRST_PICTURE_MS);
    expect(exchanges.map((exchange) => exchange.status)).toEqual([502, 201]);
    await waitForOneFlowingConsumer(runtime, DEFAULT_STREAM, 20_000);
  });
});

test.describe("Chrome 74 (荣耀 9X): no RTCPeerConnection.connectionState", () => {
  test.beforeEach(async ({ page }) => {
    // Only the property Chrome 74 lacks is taken away; the connection itself is the real one.
    await page.addInitScript(() => {
      Object.defineProperty(RTCPeerConnection.prototype, "connectionState", { configurable: true, get: () => undefined });
    });
  });

  test("a real connection still reaches a decoded picture and 'playing' on iceConnectionState alone", async ({ page }) => {
    await signIn(page);
    const exchanges = recordSignalExchanges(page);
    await openCameraDetail(page);
    expect(await page.evaluate(() => {
      const probe = new RTCPeerConnection();
      const state = (probe as unknown as { connectionState: unknown }).connectionState;
      probe.close();
      return state === undefined;
    })).toBe(true);

    await expectLivePicture(page, FIRST_PICTURE_MS);
    await expectLivePictureAdvances(page);
    expect(exchanges.map((exchange) => exchange.status)).toEqual([201]);
    await waitForOneFlowingConsumer(runtime, DEFAULT_STREAM, 20_000);

    // A blip still does nothing: the alive check falls back to ICE instead of calling every session dead.
    await setVisibility(page, "hidden");
    await setVisibility(page, "visible");
    await page.waitForTimeout(1_500);
    expect(exchanges).toHaveLength(1);
    await waitForConsumerCount(runtime, DEFAULT_STREAM, 1, 5_000);
  });
});
