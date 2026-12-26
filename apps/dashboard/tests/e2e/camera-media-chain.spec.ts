import { expect, test, type Page } from "@playwright/test";
import {
  DATA_SIGNAL_PATH,
  applyCameraSessionCookie,
  bundleDashboardModules,
  expectLivePicture,
  expectLivePictureAdvances,
  loadRealE2eRuntime,
  openCameraDetail,
  recordSignalExchanges,
  resetFaultProxy,
  waitForZeroConsumers,
  type RealE2eRuntime,
} from "../support/real-e2e-env";

// The media chain against the REAL stack (PLAN-2026-12-27 §3.1 item 3): the
// data side (MediaDataSession's three SCTP channels to go2rtc's datasession,
// thumbnails over opra-image, a recording streamed over opra-media into a real
// MediaSource by MseStreamPlayer) and the live side (the observability panel's
// media chain reading a real session's getStats()), with nothing in the page
// intercepted or replaced.
//
// The data-side tests run the real dashboard modules in a real page on the
// dashboard's own origin -- bundled with esbuild and injected as a script, the
// same modules the camera timeline ships -- so the signal request carries the
// real session cookie to the real /api/v1/camera/data/signal, which builds its
// scope from the real Agent DVR and SQLite and hands it to the real go2rtc
// (runtime contract item 4 in tests/support/real-e2e-env.ts says what the
// stack seeds). The page-side code only drives the public API and records
// what comes back.

test.use({ serviceWorkers: "block" });

const TIER_STREAMS = ["cam158_1080", "cam158_720", "cam158_480"] as const;
const FIRST_PICTURE_MS = 60_000;

type MediaKit = typeof import("@/features/media/data-session") & typeof import("@/features/camera/playback/mse-stream-player");
// MediaDataSession's constructor is private, so InstanceType<> can't name it; take the type from connect() instead.
type MediaSession = Awaited<ReturnType<MediaKit["MediaDataSession"]["connect"]>>;
type MediaSessionEntry = MediaSession["entries"][number];

type ConnectOutcome = {
  phases: string[];
  entries: Array<{ key: string; kind: string; startMs?: number; durationMs?: number }>;
  connectionState: string;
  sctpState: string | null;
};
type ImageOutcome = { width: number; ok: boolean; size: number; type: string; magic: number[]; error: string | null };
type PlayerState = {
  mimes: string[];
  firstFrames: number;
  ended: number;
  errors: string[];
  parts: Array<{ index: number; sourceStartMs: number; mediaStartMs: number }>;
  readyState: number;
  currentTime: number;
  videoWidth: number;
  src: string | null;
};
type MediaPageApi = {
  connect(signalUrl: string): Promise<ConnectOutcome>;
  images(key: string, widths: readonly number[]): Promise<ImageOutcome[]>;
  sharesInFlight(key: string, width: number): Promise<boolean>;
  unknownImage(): Promise<string>;
  connectionState(): string;
  play(key: string, startMs: number): Promise<void>;
  player(): PlayerState;
  destroyPlayer(): void;
  close(): string;
};

let runtime: RealE2eRuntime;
let mediaBundle = "";

test.beforeAll(async () => {
  runtime = loadRealE2eRuntime();
  mediaBundle = await bundleDashboardModules(["@/features/media/data-session", "@/features/camera/playback/mse-stream-player"], "MediaKit");
});

test.beforeEach(async ({ page }) => {
  await resetFaultProxy(runtime);
  await applyCameraSessionCookie(page.context(), runtime, runtime.managerSessionToken);
});

test.afterEach(async ({ page }) => {
  await page.goto("about:blank");
  for (const stream of TIER_STREAMS) await waitForZeroConsumers(runtime, stream, 30_000);
});

/** The last 25 hours (the route caps a window at 26h): runtime contract item 4 puts the seeded recordings and thumbnail inside it. */
function dataSignalUrl(): string {
  const end = Date.now() + 30 * 60_000;
  const start = end - 25 * 60 * 60_000;
  return `${DATA_SIGNAL_PATH}?object_id=2&start=${encodeURIComponent(new Date(start).toISOString())}&end=${encodeURIComponent(new Date(end).toISOString())}`;
}

async function openMediaPage(page: Page): Promise<void> {
  await page.goto("/api/v1/health/live");
  await page.addScriptTag({ content: mediaBundle });
  await page.evaluate(() => {
    const kit = (window as unknown as { MediaKit: MediaKit }).MediaKit;
    let session: MediaSession | null = null;
    let player: InstanceType<MediaKit["MseStreamPlayer"]> | null = null;
    let video: HTMLVideoElement | null = null;
    const playerState: Omit<PlayerState, "readyState" | "currentTime" | "videoWidth" | "src"> = { mimes: [], firstFrames: 0, ended: 0, errors: [], parts: [] };
    const requireSession = () => {
      if (!session) throw new Error("no media data session");
      return session;
    };
    const api: MediaPageApi = {
      async connect(signalUrl) {
        const probe = await fetch("/api/v1/camera/access", { cache: "no-store" });
        const access = (await probe.json()) as { ice_servers?: RTCIceServer[] };
        const phases: string[] = [];
        session = await kit.MediaDataSession.connect({
          signalUrl,
          sessionId: `e2e-media-${Date.now()}`,
          route: "auto",
          iceServers: Array.isArray(access.ice_servers) ? access.ice_servers : [],
          onPhase: (phase) => phases.push(phase),
        });
        const sctp = session.pc.sctp;
        return {
          phases,
          entries: session.entries.map((entry: MediaSessionEntry) => ({ key: entry.key, kind: entry.kind, startMs: entry.startMs, durationMs: entry.durationMs })),
          connectionState: session.connectionState,
          sctpState: sctp ? sctp.state : null,
        };
      },
      async images(key, widths) {
        const current = requireSession();
        const settled = await Promise.allSettled(widths.map((width) => current.image(key, width)));
        return Promise.all(settled.map(async (result, index): Promise<ImageOutcome> => {
          const width = widths[index]!;
          if (result.status === "rejected") return { width, ok: false, size: 0, type: "", magic: [], error: String(result.reason) };
          const bytes = new Uint8Array(await result.value.arrayBuffer());
          return { width, ok: true, size: bytes.byteLength, type: result.value.type, magic: Array.from(bytes.slice(0, 3)), error: null };
        }));
      },
      async sharesInFlight(key, width) {
        // image() is async, so each call returns its own outer Promise even when the
        // underlying request is shared; check the shared result instead: the same Blob
        // object for both callers and exactly one wire round trip.
        const current = requireSession();
        let settledCount = 0;
        const unsubscribe = current.onImageSettled(() => { settledCount += 1; });
        try {
          const [firstBlob, secondBlob] = await Promise.all([current.image(key, width), current.image(key, width)]);
          return firstBlob === secondBlob && settledCount === 1;
        } finally {
          unsubscribe();
        }
      },
      async unknownImage() {
        try {
          await requireSession().image("thumb:1970-01-01T00:00:00.000Z", 240);
          return "resolved";
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
      connectionState() {
        return requireSession().connectionState;
      },
      async play(key, startMs) {
        const current = requireSession();
        if (!video) {
          video = document.createElement("video");
          video.muted = true;
          video.autoplay = true;
          video.playsInline = true;
          video.style.width = "320px";
          document.body.appendChild(video);
        }
        const element = video;
        if (!player) {
          player = new kit.MseStreamPlayer(element, current, {
            onMime: (mime) => playerState.mimes.push(mime),
            onPart: (part) => playerState.parts.push({ index: part.index, sourceStartMs: part.sourceStartMs, mediaStartMs: part.mediaStartMs }),
            onFirstFrame: () => {
              playerState.firstFrames += 1;
              void element.play().catch(() => undefined);
            },
            onEnded: () => { playerState.ended += 1; },
            onError: (code, message) => playerState.errors.push(`${code}${message ? `: ${message}` : ""}`),
          });
        }
        player.restart({ key, startMs, variant: await kit.preferredVariant(), speed: 1 });
      },
      player() {
        return {
          ...playerState,
          readyState: video ? video.readyState : -1,
          currentTime: video ? video.currentTime : -1,
          videoWidth: video ? video.videoWidth : 0,
          src: video ? video.getAttribute("src") : null,
        };
      },
      destroyPlayer() {
        player?.destroy();
        player = null;
      },
      close() {
        const current = requireSession();
        current.close();
        return current.pc.iceConnectionState;
      },
    };
    (window as unknown as { media: MediaPageApi }).media = api;
  });
}

const media = {
  connect: (page: Page, signalUrl: string) => page.evaluate((url) => (window as unknown as { media: MediaPageApi }).media.connect(url), signalUrl),
  images: (page: Page, key: string, widths: readonly number[]) => page.evaluate(([k, w]) => (window as unknown as { media: MediaPageApi }).media.images(k, w), [key, widths] as const),
  sharesInFlight: (page: Page, key: string, width: number) => page.evaluate(([k, w]) => (window as unknown as { media: MediaPageApi }).media.sharesInFlight(k, w), [key, width] as const),
  unknownImage: (page: Page) => page.evaluate(() => (window as unknown as { media: MediaPageApi }).media.unknownImage()),
  connectionState: (page: Page) => page.evaluate(() => (window as unknown as { media: MediaPageApi }).media.connectionState()),
  play: (page: Page, key: string, startMs: number) => page.evaluate(([k, s]) => (window as unknown as { media: MediaPageApi }).media.play(k, s), [key, startMs] as const),
  player: (page: Page) => page.evaluate(() => (window as unknown as { media: MediaPageApi }).media.player()),
  destroyPlayer: (page: Page) => page.evaluate(() => (window as unknown as { media: MediaPageApi }).media.destroyPlayer()),
  close: (page: Page) => page.evaluate(() => (window as unknown as { media: MediaPageApi }).media.close()),
};

test.describe("MediaDataSession over the real data signal route and go2rtc datasession", () => {
  test("HELLO arrives with all three channels open, eight thumbnails come back as real JPEGs in parallel, and an unknown key fails on its own without breaking the session", async ({ page }) => {
    await openMediaPage(page);
    const outcome = await media.connect(page, dataSignalUrl());
    expect(outcome.phases).toEqual(["signaling", "answered", "hello"]);
    expect(outcome.connectionState).toBe("connected");
    expect(outcome.sctpState).toBe("connected");

    const images = outcome.entries.filter((entry) => entry.kind === "image" && entry.key.startsWith("thumb:"));
    const recordings = outcome.entries.filter((entry) => entry.kind === "media" && entry.key.startsWith("rec:"));
    expect(images.length, `HELLO named no thumbnail (entries: ${JSON.stringify(outcome.entries)})`).toBeGreaterThan(0);
    expect(recordings.length, `HELLO named no recording (entries: ${JSON.stringify(outcome.entries)})`).toBeGreaterThan(0);
    // Opaque keys only: never a filename or path from the server's side.
    for (const entry of outcome.entries) {
      expect(entry.key).not.toContain(runtime.thumbnailFilename);
      for (const filename of runtime.recordingFilenames) expect(entry.key).not.toContain(filename);
    }

    // Eight distinct sizes of the same frame: eight real IMAGE round trips, at most four on the wire at a time.
    const widths = [96, 160, 240, 320, 400, 480, 640, 800];
    const results = await media.images(page, images[0]!.key, widths);
    expect(results.map((result) => result.width)).toEqual(widths);
    for (const result of results) {
      expect(result.error, `width ${result.width}`).toBeNull();
      expect(result.type).toBe("image/jpeg");
      expect(result.size).toBeGreaterThan(100);
      expect(result.magic, "a JPEG starts with FF D8 FF").toEqual([0xff, 0xd8, 0xff]);
    }
    // Two asks for the same (key, width) before either resolves share one round trip.
    expect(await media.sharesInFlight(page, images[0]!.key, 200)).toBe(true);

    const unknown = await media.unknownImage(page);
    expect(unknown).not.toBe("resolved");
    expect(unknown).toMatch(/image error|image request/);
    expect(await media.connectionState(page)).toBe("connected");
    const after = await media.images(page, images[0]!.key, [272]);
    expect(after[0]).toMatchObject({ ok: true, type: "image/jpeg" });

    expect(await media.close(page)).toBe("closed");
  });
});

test.describe("MseStreamPlayer playing a real recording from go2rtc's ondemand stream", () => {
  test("first frame, the playhead moving, a seek, the real end of the stream, and nothing left playing after destroy", async ({ page }) => {
    await openMediaPage(page);
    const outcome = await media.connect(page, dataSignalUrl());
    const recording = outcome.entries
      .filter((entry) => entry.kind === "media" && entry.key.startsWith("rec:") && (entry.durationMs ?? 0) >= 4_000)
      .sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0))[0];
    expect(recording, `HELLO named no recording of at least 4s (entries: ${JSON.stringify(outcome.entries)})`).toBeDefined();
    const durationMs = recording!.durationMs!;

    // From the start.
    await media.play(page, recording!.key, 0);
    await expect.poll(async () => (await media.player(page)).firstFrames, { timeout: 30_000 }).toBe(1);
    let state = await media.player(page);
    expect(state.errors).toEqual([]);
    expect(state.mimes[0]).toMatch(/^video\/mp4/);
    expect(state.readyState).toBeGreaterThanOrEqual(2);
    expect(state.videoWidth).toBeGreaterThan(0);
    const startedAt = state.currentTime;
    await expect.poll(async () => (await media.player(page)).currentTime, { timeout: 10_000, message: "the playhead never moved" }).toBeGreaterThan(startedAt + 0.5);

    // A seek is a new PLAY at the new offset: a second first frame, starting at (or at the keyframe before) the offset.
    const seekMs = Math.floor(durationMs / 2);
    const partsBefore = state.parts.length;
    await media.play(page, recording!.key, seekMs);
    await expect.poll(async () => (await media.player(page)).firstFrames, { timeout: 30_000 }).toBe(2);
    state = await media.player(page);
    expect(state.errors).toEqual([]);
    const seekPart = state.parts[partsBefore];
    expect(seekPart, "the seek's stream announced no part").toBeDefined();
    expect(seekPart!.sourceStartMs).toBeLessThanOrEqual(seekMs + 1_000);
    expect(seekPart!.sourceStartMs).toBeGreaterThanOrEqual(seekMs - 10_000);
    expect(state.readyState).toBeGreaterThanOrEqual(2);

    // Close to the end: the stream ends, endOfStream() runs, and the <video> really reports ended.
    await media.play(page, recording!.key, Math.max(0, durationMs - 2_500));
    await expect.poll(async () => (await media.player(page)).ended, { timeout: 30_000, message: "playback never reached the end of the stream" }).toBe(1);
    expect((await media.player(page)).errors).toEqual([]);

    // Released: no source left on the element, no more parts arriving, the session closes cleanly.
    await media.destroyPlayer(page);
    state = await media.player(page);
    expect(state.src).toBeNull();
    const partsAtDestroy = state.parts.length;
    await page.waitForTimeout(1_500);
    expect((await media.player(page)).parts.length).toBe(partsAtDestroy);
    expect(await media.connectionState(page)).toBe("connected");
    expect(await media.close(page)).toBe("closed");
  });
});

test.describe("on the real camera page", () => {
  test("the live picture and the day's data session run side by side, and the media chain reads the real session", async ({ page }) => {
    const liveExchanges = recordSignalExchanges(page);
    const dataExchanges = recordSignalExchanges(page, DATA_SIGNAL_PATH);
    await openCameraDetail(page);
    await expectLivePicture(page, FIRST_PICTURE_MS);
    await expect.poll(() => dataExchanges.some((exchange) => exchange.status === 201), { timeout: 30_000, message: "the camera view never opened its day data session" }).toBe(true);
    // The live picture is unaffected by the data session beside it.
    await expectLivePictureAdvances(page);
    expect(liveExchanges.map((exchange) => exchange.status)).toEqual([201]);

    await page.getByRole("button", { name: /查看状态与运行记录/ }).click();
    await page.getByRole("button", { name: "连接诊断", exact: true }).click();
    await expect(page.getByTestId("camera-media-chain-section")).toBeVisible();
    await expect(page.getByTestId("camera-media-chain-node")).toHaveCount(7);

    const transport = page.locator('[data-testid="camera-media-chain-node"][data-node-id="transport"]');
    await expect(transport).toHaveAttribute("data-state", "ok", { timeout: 20_000 });
    await expect(transport.getByTestId("camera-media-chain-node-label")).toHaveText("网络传输");
    await expect(transport.getByTestId("camera-media-chain-node-debug")).toContainText("local=");
    await expect(transport.getByTestId("camera-media-chain-node-debug")).not.toContainText("不会自动恢复直连");

    const browserDecode = page.locator('[data-testid="camera-media-chain-node"][data-node-id="browser-decode"]');
    await expect(browserDecode).toHaveAttribute("data-state", "ok", { timeout: 20_000 });
    await expect(browserDecode.getByTestId("camera-media-chain-node-debug")).toContainText("recv");
    await expect(browserDecode.getByTestId("camera-media-chain-node-debug")).toContainText("fps");
  });

  test("prefers-reduced-motion: media chain nodes are not left mid-fade", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openCameraDetail(page);
    await expectLivePicture(page, FIRST_PICTURE_MS);
    await page.getByRole("button", { name: /查看状态与运行记录/ }).click();
    await page.getByRole("button", { name: "连接诊断", exact: true }).click();
    const nodes = page.getByTestId("camera-media-chain-node");
    await expect(nodes).toHaveCount(7);
    const opacities = await nodes.evaluateAll((elements) => elements.map((element) => Number(getComputedStyle(element).opacity)));
    expect(opacities.every((opacity) => opacity === 1)).toBe(true);
  });
});
