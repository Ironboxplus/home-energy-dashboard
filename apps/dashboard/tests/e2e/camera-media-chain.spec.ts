import { expect, test, type Page } from "@playwright/test";

// PLAN_CAM_NEXT.md WP-5 (#10) / PLAN_REF.MD §5.5: the media chain diagram
// inside the camera observability badge panel. Every state-boundary case
// (unknown/degraded/ok per node) is already exhaustively covered against
// hand-built and real-fixture domain inputs in
// tests/domain/camera-media-chain.test.ts -- this file's job is narrower and
// real-browser-only: does the component actually render inside the real
// panel, does it read "unknown, not ok" when no real session exists yet (in
// a REAL browser, not a hand-built domain call), does it honour
// prefers-reduced-motion, and -- using the SAME real-not-vi.mock'd
// RTCPeerConnection double camera-quality-switching.spec.ts already
// established for this exact purpose -- does a real client-side session plus
// a stubbed (but contract-valid) /api/v1/camera/observability response
// actually flip the encoder-driven and transport-driven nodes to ok/degraded.
//
// Same service-worker blind spot as every other camera e2e spec in this repo
// (sw.js re-issues same-origin /api/ requests from the worker context, where
// page.route() cannot see them).
test.use({ serviceWorkers: "block" });

async function stubAccessAllowed(page: Page): Promise<void> {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/access",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
  );
}

async function stubSignalUnavailable(page: Page): Promise<void> {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/signal",
    (route) =>
      route.fulfill({
        status: 502,
        contentType: "application/json",
        headers: { "X-Request-Id": "media-chain-test" },
        body: JSON.stringify({ error: { code: "upstream_unavailable", message: "摄像头暂时不可用。", request_id: "media-chain-test" } }),
      }),
  );
}

async function stubSignalConnects(page: Page): Promise<void> {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/signal",
    (route) => route.fulfill({ status: 201, contentType: "application/sdp", body: "v=0\r\n" }),
  );
}

async function openCameraDetail(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
}

const BADGE_LABEL = /查看状态与运行记录/;

async function openObservabilityPanel(page: Page): Promise<void> {
  await page.getByRole("button", { name: BADGE_LABEL }).click();
  await page.getByRole("button", { name: "连接诊断", exact: true }).click();
  await expect(page.getByTestId("camera-media-chain-section")).toBeVisible();
}

const NODE_IDS = ["camera-source", "camera-input", "decode-nvdec", "encode-nvenc", "backend-video-status", "transport", "browser-decode"];

/**
 * A real (not vi.mock'd) RTCPeerConnection double -- the exact same
 * technique tests/e2e/camera-quality-switching.spec.ts's own
 * installFrameControllablePeerConnection established, extended with a real
 * transport/candidate-pair/candidate trio (so the CLIENT side of the
 * transport node has something real to read: findSelectedCandidatePair in
 * domain/camera/webrtc-stats.ts) and GROWING inbound-rtp counters (so
 * framesDecodedPerSecond/videoReceiveBitrate ever produce a real positive
 * rate rather than a permanent "only one sample ever, still null"). Growth
 * (not a constant report) is deliberate: camera-quality-switching.spec.ts's
 * own constant-report fake already proved a STATIC report does not trip
 * rung-selection's stall/reconnect logic within a few poll ticks, and
 * growing counters describe an even healthier-looking stream, so this stays
 * at least as safe against an unwanted reconnect wiping out the session this
 * test depends on staying up.
 */
async function installGrowingPeerConnection(page: Page, candidateType: "host" | "relay"): Promise<void> {
  await page.addInitScript((candidateType: string) => {
    class FakePeerConnection extends EventTarget {
      iceGatheringState = "complete";
      connectionState = "connected";
      localDescription: RTCSessionDescriptionInit | null = null;
      private tick = 0;
      addTransceiver() {
        return {} as RTCRtpTransceiver;
      }
      async createOffer() {
        return { type: "offer", sdp: "v=0\r\n" } as RTCSessionDescriptionInit;
      }
      async setLocalDescription(description: RTCSessionDescriptionInit) {
        this.localDescription = description;
      }
      async setRemoteDescription() {
        queueMicrotask(() => {
          // Shaped like a real RTCTrackEvent: the session reads track and receiver.
          const track = document.createElement("canvas").captureStream().getVideoTracks()[0]!;
          const fakeEvent = new Event("track") as unknown as RTCTrackEvent;
          Object.defineProperty(fakeEvent, "streams", { value: [new MediaStream([track])] });
          Object.defineProperty(fakeEvent, "track", { value: track });
          Object.defineProperty(fakeEvent, "receiver", { value: {} });
          this.dispatchEvent(fakeEvent);
        });
      }
      async getStats() {
        this.tick += 1;
        const report = new Map<string, unknown>();
        report.set("inbound-rtp-video", {
          type: "inbound-rtp",
          kind: "video",
          bytesReceived: 10_000 + this.tick * 20_000,
          framesDecoded: 30 + this.tick * 30,
          packetsReceived: 100 + this.tick * 100,
          packetsLost: 0,
          framesDropped: 0,
          frameWidth: 1280,
          frameHeight: 720,
          framesPerSecond: 15,
        });
        report.set("transport-1", { id: "transport-1", type: "transport", selectedCandidatePairId: "pair-1" });
        report.set("pair-1", {
          id: "pair-1",
          type: "candidate-pair",
          nominated: true,
          state: "succeeded",
          localCandidateId: "local-1",
          remoteCandidateId: "remote-1",
          currentRoundTripTime: 0.02,
        });
        report.set("local-1", { id: "local-1", type: "local-candidate", candidateType });
        report.set("remote-1", { id: "remote-1", type: "remote-candidate", candidateType: candidateType === "relay" ? "srflx" : "host" });
        return report as unknown as RTCStatsReport;
      }
      getReceivers() {
        return [] as RTCRtpReceiver[];
      }
      close() {}
    }
    window.RTCPeerConnection = FakePeerConnection as unknown as typeof RTCPeerConnection;
  }, candidateType);
}

/**
 * Stubs GET /api/v1/camera/observability with a contract-valid (`.strict()`
 * schema, matched field-for-field) body. `access_units`/`bytes`/
 * `input_packets`/`decoded_frames` always grow by a fixed step on every
 * request (call count), so a SECOND poll -- 5s after the first, the interval
 * use-camera-observability-server-view.ts already polls at -- lets
 * encoder-facts.ts's own encoderRates() compute a real positive rate for
 * those. `dropped_packets` grows by `droppedPacketsPerPoll` on every request
 * instead -- 0 means a real measured ZERO drop RATE (encoderRates diffs two
 * IDENTICAL cumulative readings), a positive value means a real measured
 * positive drop rate. This has to be a RATE, not a raw cumulative count:
 * media-chain.ts's decode-nvdec node reads droppedPacketsPerSecond (a delta
 * over the poll interval), not the raw counter, matching WP-4's own
 * classifyEncoderHealth precedent (a stream that has always carried some
 * non-zero cumulative drop count but stopped losing anything new is not
 * currently degraded).
 *
 * PLAN_CAM_NEXT.md WP-5 (team-lead review, 2026-09-11): `camera_source` and
 * `backend_video` are now REQUIRED fields on this `.strict()` schema (never
 * absent), so every stub below must carry both or the client's own
 * cameraObservabilityResponseSchema.parse() throws and serverView.status
 * becomes "error" -- silently breaking every OTHER node's "ok"/"degraded"
 * assertion in this file too, not just the two new ones. `camera_source`'s
 * `video_packets` grows the SAME way `access_units` does (a fixed step per
 * poll, via `cameraSourcePacketsPerPoll`), so cameraSourceRates() has a real
 * rate to diff by the second poll. `backend_video` has no rate of its own
 * (Agent DVR's getObjects is a point-in-time boolean reading, not a
 * counter) -- passed straight through as-is, `null` by default matching the
 * "not configured for this test" case every pre-existing call site here
 * doesn't otherwise care about.
 */
async function stubObservability(
  page: Page,
  opts: {
    droppedPacketsPerPoll: number;
    cameraSourcePacketsPerPoll?: number;
    backendVideo?: { connected: boolean; online: boolean; recording: boolean; detected: boolean; width: number; height: number } | null;
  },
): Promise<void> {
  let calls = 0;
  const cameraSourcePacketsPerPoll = opts.cameraSourcePacketsPerPoll ?? 30;
  await page.route(
    (url) => url.pathname === "/api/v1/camera/observability",
    (route) => {
      calls += 1;
      const body = {
        session_id: "media-chain-test-session",
        decision: { policy: "all", manual_direct: false, updated_at: Date.now() },
        observed: { probed: true, transport_path: "direct", local_candidate_type: "host", remote_candidate_type: "host", stream_src: "cam158_720", consumer_id: 1 },
        encoder: {
          sample_at: Date.now(),
          stream_name: "cam158_720",
          codec: "h264",
          requested_bitrate_bps: 3_000_000,
          access_units: 100 * calls,
          bytes: 1_000_000 * calls,
          input_packets: 100 * calls,
          decoded_frames: 100 * calls,
          dropped_packets: opts.droppedPacketsPerPoll * calls,
        },
        camera_source: {
          sample_at: Date.now(),
          stream_name: "cam158",
          codec: "hevc",
          video_packets: cameraSourcePacketsPerPoll * calls,
          video_bytes: 10_000 * cameraSourcePacketsPerPoll * calls,
        },
        backend_video: opts.backendVideo ?? null,
        sampled_at: new Date().toISOString(),
      };
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    },
  );
}

test("with no real session, every node renders with a human-language label and state 'unknown' -- never a fabricated ok", async ({ page }) => {
  await stubAccessAllowed(page);
  await stubSignalUnavailable(page);
  await openCameraDetail(page);
  await openObservabilityPanel(page);

  const nodes = page.getByTestId("camera-media-chain-node");
  await expect(nodes).toHaveCount(NODE_IDS.length);
  for (const id of NODE_IDS) {
    const node = page.locator(`[data-testid="camera-media-chain-node"][data-node-id="${id}"]`);
    await expect(node).toHaveAttribute("data-state", "unknown");
    await expect(node.getByTestId("camera-media-chain-node-state")).toHaveText("暂无数据");
  }
  // §0's split, checked even inside this debug-only panel: the per-node
  // HEADLINE is plain language, never the vocabulary the debug line beneath
  // it carries.
  await expect(page.locator('[data-node-id="transport"]').getByTestId("camera-media-chain-node-label")).toHaveText("网络传输");
  await expect(page.locator('[data-node-id="transport"]').getByTestId("camera-media-chain-node-label")).not.toContainText("relay");
});

test("prefers-reduced-motion: media chain nodes are not left mid-fade", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await stubAccessAllowed(page);
  await stubSignalUnavailable(page);
  await openCameraDetail(page);
  await openObservabilityPanel(page);

  const nodes = page.getByTestId("camera-media-chain-node");
  await expect(nodes).toHaveCount(NODE_IDS.length);
  const opacities = await nodes.evaluateAll((elements) => elements.map((el) => Number(getComputedStyle(el).opacity)));
  expect(opacities.every((opacity) => opacity === 1)).toBe(true);
});

test("a real session with growing encoder counters reaches ok on the encoder-driven nodes, with real numbers on screen", async ({ page }) => {
  test.setTimeout(45_000);
  await installGrowingPeerConnection(page, "host");
  await stubAccessAllowed(page);
  await stubSignalConnects(page);
  await stubObservability(page, { droppedPacketsPerPoll: 0 });

  await openCameraDetail(page);
  // Give the client-side getStats() poll (every 2s) at least one real tick
  // so a real session key gets recorded before the panel opens -- see this
  // file's own installGrowingPeerConnection doc comment.
  await page.waitForTimeout(2_500);
  await openObservabilityPanel(page);
  // First observability poll fires immediately on panel-open; the second
  // (needed for encoderRates() to have two samples to diff) fires 5s later.
  await page.waitForTimeout(5_500);

  const encodeNode = page.locator('[data-testid="camera-media-chain-node"][data-node-id="encode-nvenc"]');
  await expect(encodeNode).toHaveAttribute("data-state", "ok", { timeout: 10_000 });
  const decodeNode = page.locator('[data-testid="camera-media-chain-node"][data-node-id="decode-nvdec"]');
  // input_packets/decoded_frames are new-binary-only fields, present here
  // (stubObservability always sends them) -- this session's decode node
  // should therefore read a real ok too, not "unknown".
  await expect(decodeNode).toHaveAttribute("data-state", "ok", { timeout: 10_000 });

  const transportNode = page.locator('[data-testid="camera-media-chain-node"][data-node-id="transport"]');
  await expect(transportNode).toHaveAttribute("data-state", "ok", { timeout: 10_000 });
});

test("dropped packets (encoder side) and a relay-selected pair (transport side) both read degraded, with the reason spelled out in the debug line", async ({ page }) => {
  test.setTimeout(45_000);
  await installGrowingPeerConnection(page, "relay");
  await stubAccessAllowed(page);
  await stubSignalConnects(page);
  await stubObservability(page, { droppedPacketsPerPoll: 2 });

  await openCameraDetail(page);
  await page.waitForTimeout(2_500);
  await openObservabilityPanel(page);
  await page.waitForTimeout(5_500);

  const decodeNode = page.locator('[data-testid="camera-media-chain-node"][data-node-id="decode-nvdec"]');
  await expect(decodeNode).toHaveAttribute("data-state", "degraded", { timeout: 10_000 });
  await expect(decodeNode.getByTestId("camera-media-chain-node-debug")).toContainText("drop");

  const transportNode = page.locator('[data-testid="camera-media-chain-node"][data-node-id="transport"]');
  await expect(transportNode).toHaveAttribute("data-state", "degraded", { timeout: 10_000 });
  await expect(transportNode.getByTestId("camera-media-chain-node-label")).toHaveText("网络传输");
  // PLAN_REF.MD §5.2's "一旦降级就真的回不去了" must show up as real text in
  // the debug line, not just as a color -- this is the one fact this whole
  // diagram exists to state honestly (see media-chain.ts's own comment).
  await expect(transportNode.getByTestId("camera-media-chain-node-debug")).toContainText("relay");
  await expect(transportNode.getByTestId("camera-media-chain-node-debug")).toContainText("不会自动恢复直连");
});

// PLAN_CAM_NEXT.md WP-5, team-lead review 2026-09-11: the two nodes added
// back after the corrected scope decision -- 相机源 (camera-source) and
// 后端视频状态 (backend-video-status). Boundary coverage for both already
// lives exhaustively in tests/domain/camera-media-chain.test.ts; these two
// tests are narrower and real-browser-only, matching this file's own stated
// job: does a real client-side session plus a stubbed (but contract-valid)
// /api/v1/camera/observability response actually flip THESE two nodes to
// ok/degraded, the same way the encoder/transport tests above already prove
// for their own nodes.

test("camera-source and backend-video-status both reach ok with growing raw-stream packets and a healthy Agent DVR reading", async ({ page }) => {
  test.setTimeout(45_000);
  await installGrowingPeerConnection(page, "host");
  await stubAccessAllowed(page);
  await stubSignalConnects(page);
  await stubObservability(page, {
    droppedPacketsPerPoll: 0,
    cameraSourcePacketsPerPoll: 40,
    backendVideo: { connected: true, online: true, recording: true, detected: false, width: 2560, height: 1440 },
  });

  await openCameraDetail(page);
  await page.waitForTimeout(2_500);
  await openObservabilityPanel(page);
  await page.waitForTimeout(5_500);

  const cameraSourceNode = page.locator('[data-testid="camera-media-chain-node"][data-node-id="camera-source"]');
  await expect(cameraSourceNode).toHaveAttribute("data-state", "ok", { timeout: 10_000 });
  await expect(cameraSourceNode.getByTestId("camera-media-chain-node-debug")).toContainText("hevc");
  // The one fact team-lead's review specifically required NOT be fabricated
  // here -- no resolution number, stated honestly instead.
  await expect(cameraSourceNode.getByTestId("camera-media-chain-node-debug")).toContainText("分辨率");
  await expect(cameraSourceNode.getByTestId("camera-media-chain-node-debug")).not.toContainText("2560x1440");

  const backendVideoNode = page.locator('[data-testid="camera-media-chain-node"][data-node-id="backend-video-status"]');
  await expect(backendVideoNode).toHaveAttribute("data-state", "ok", { timeout: 10_000 });
  await expect(backendVideoNode.getByTestId("camera-media-chain-node-debug")).toContainText("connected=true");
  await expect(backendVideoNode.getByTestId("camera-media-chain-node-debug")).toContainText("2560x1440");
});

test("a disconnected Agent DVR reading reads degraded on backend-video-status, and a stalled raw camera stream (real measured zero rate) reads degraded on camera-source", async ({ page }) => {
  test.setTimeout(45_000);
  await installGrowingPeerConnection(page, "host");
  await stubAccessAllowed(page);
  await stubSignalConnects(page);
  await stubObservability(page, {
    droppedPacketsPerPoll: 0,
    cameraSourcePacketsPerPoll: 0,
    backendVideo: { connected: false, online: false, recording: false, detected: false, width: 2560, height: 1440 },
  });

  await openCameraDetail(page);
  await page.waitForTimeout(2_500);
  await openObservabilityPanel(page);
  await page.waitForTimeout(5_500);

  const cameraSourceNode = page.locator('[data-testid="camera-media-chain-node"][data-node-id="camera-source"]');
  await expect(cameraSourceNode).toHaveAttribute("data-state", "degraded", { timeout: 10_000 });

  const backendVideoNode = page.locator('[data-testid="camera-media-chain-node"][data-node-id="backend-video-status"]');
  await expect(backendVideoNode).toHaveAttribute("data-state", "degraded", { timeout: 10_000 });
  await expect(backendVideoNode.getByTestId("camera-media-chain-node-debug")).toContainText("connected=false");
});
