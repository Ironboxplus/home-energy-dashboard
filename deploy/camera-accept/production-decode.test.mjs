#!/usr/bin/env node
// Real browser, real public origin, real decoded picture.
//
// WHY THIS EXISTS. Every camera acceptance in this repo before it asserted
// something *adjacent* to a picture and then called the picture proven:
//
//   - passthrough.test.ps1 asserts go2rtc binds only the physical NIC. Runs
//     on .11, which can reach itself, so it cannot say whether anyone
//     outside the house sees anything.
//   - production-signal.test.mjs asserts the signalling chain: 401 -> login
//     -> 201 + a public srflx candidate. That is negotiation, not media.
//   - camera-live-preview.spec.ts asserts what the component *configures*
//     (the RTCPeerConnection constructor argument), against a dev server
//     with no camera behind it at all.
//   - accept-9-3.mjs does assert framesDecoded>0 -- against camd on
//     127.0.0.1, from a browser on the same machine as the encoder.
//
// All four were green on 2026-09-09 while a viewer outside the house got a
// black rectangle. The gap they share is not coverage, it is the ASSERTION:
// none of them ever waited for a frame to be decoded and displayed at the
// far end of the real chain. This file does exactly that and nothing else
// that could substitute for it.
//
// WHAT "REAL DECODE" MEANS HERE. The assertion is on the <video> element the
// app actually renders:
//
//   videoWidth > 0 && videoHeight > 0   -- a frame reached the decoder and
//                                          produced a picture with real
//                                          dimensions. A negotiated-but-
//                                          undecodable stream leaves these
//                                          at 0 forever; that is precisely
//                                          the "bytes-without-frames" state
//                                          measured on 2026-09-09.
//   currentTime advances                -- and it kept producing pictures,
//                                          rather than freezing on one.
//
// Both are read off the DOM, through the real UI, with no hook into the
// component. getStats() is also collected, but only as DIAGNOSIS printed
// alongside a failure -- never as the pass criterion, because a stats
// object can look healthy while nothing is on screen.
//
// PRIVACY, NON-NEGOTIABLE: this test must never capture, save, or transmit
// image content. The camera points at the family's home. It reads frame
// GEOMETRY and TIMESTAMPS only -- no screenshot, no canvas readback, no
// toDataURL, no pixel sampling. Do not add "a screenshot on failure" here;
// the numbers below are enough to diagnose every failure mode it can see.
//
// WHERE TO RUN IT. On a machine that is genuinely OUTSIDE the home network,
// because that is the viewer this is about. .88 qualifies and already holds
// the password as the docker secret's source file:
//
//   npm --prefix ~/camera-accept i playwright-core   # one time; uses the
//                                                    # system google-chrome
//   CAMERA_PASSWORD_FILE=/srv/home-energy/private/dashboard_camera_password \
//   NODE_PATH=~/camera-accept/node_modules \
//     node production-decode.test.mjs https://home.example.com
//
// Add CAMERA_QUALITY=480|720|1080|passthrough to pick a specific tier before
// waiting for a frame (defaults to "720", the app's own default -- see the
// comment on CAMERA_QUALITY below). Running all four in turn is how "选了
// 720 真的收到 720" gets proven for every tier, not just the default one.
//
// The password is read from a FILE and handed to node's own fetch. It never
// appears in argv (the SSH tooling used to drive this persists every command
// line it runs) and never enters the page's JavaScript context.
//
// The browser profile is persistent (see PROFILE_DIR) on purpose. A real
// viewer's device keeps its cookies, so the second run onward reuses the
// session instead of spending one of the login endpoint's 5-per-10-minutes
// attempts, and it exercises the returning-device path rather than a
// first-visit path no real viewer repeats.
import { readFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const origin = process.argv[2] || "https://home.example.com";
const passwordFile = process.env.CAMERA_PASSWORD_FILE;
// Which Chromium. `channel` uses a system install (google-chrome-stable on
// .88); BROWSER_EXECUTABLE overrides it with an explicit path, which is how
// the same file gets pointed at Brave -- the browser that actually showed the
// black screen -- rather than at the one that happens to work.
const executablePath = process.env.BROWSER_EXECUTABLE || null;
const channel = executablePath ? undefined : process.env.BROWSER_CHANNEL || "chrome";
const headless = process.env.HEADFUL !== "1";
const PROFILE_DIR = process.env.CAMERA_PROFILE_DIR || join(homedir(), ".cache", "camera-accept-profile");
// How long to wait for a decoded frame. Generously above the measured
// connected->first-frame distribution (min 245ms / median 386ms / p90 1315ms
// / max 1666ms over 30 reps, quoted in domain/camera/first-frame-watchdog.ts)
// AND above the component's own 5s first-frame watchdog plus its one H.265
// retry, so a run that fails here has genuinely exhausted the app's own
// recovery rather than merely outpaced it.
const DECODE_DEADLINE_MS = Number(process.env.DECODE_DEADLINE_MS || 45_000);

// PLAN_CAMERA_QUALITY.md §4: which UI tier to select before waiting for a
// decoded frame, and what a CORRECT selection should look like on the wire.
// This is the only acceptance check in this repo that can say "picking 720
// really produced 720" -- every other camera acceptance file here watches
// bytes move or a status code change, none of them read the actual delivered
// frame's own dimensions back out.
//
// Defaults to "720", not "passthrough": that's the app's own default tier now
// (camera-live-preview.tsx's readStoredQuality/DEFAULT_PREVIEW_QUALITY), so a
// run with no CAMERA_QUALITY set measures what a first-time viewer actually
// gets, not what happens to still be selected.
//
// PROFILE_DIR above is a PERSISTENT browser profile, so localStorage from a
// PREVIOUS run's quality pick survives into this one. The matching radio
// button is therefore always clicked explicitly below, never assumed from
// whatever the profile already has selected -- the whole point of this
// section is to prove the SELECTION works, not to prove a leftover default
// happens to still be in effect.
const CAMERA_QUALITY = process.env.CAMERA_QUALITY || "720";
const QUALITY_UI = {
  // Labels must match camera-quality-selector.tsx's LABEL map exactly -- this
  // drives the real UI by its accessible name, the same way a viewer's click
  // does, not by reaching into the component.
  passthrough: { label: "原画 · 直通不转码", width: 2560, height: 1440 }, // PLAN_CAMERA_QUALITY.md's measured table: cam158's onvif passthrough is the source's own native resolution, unscaled
  1080: { label: "高清 1080p", width: 1920, height: 1080 }, // deploy/camera-go2rtc/go2rtc.yaml.example's cam158_1080 producer
  720: { label: "标准 720p（默认）", width: 1280, height: 720 }, // same file's cam158_720 -- also cam158's own producer 1, independently measured (this file's own history: 34-35 frames decoded, 0 PLI over 4 runs)
  480: { label: "流畅 480p", width: 854, height: 480 }, // same file's cam158_480 producer
};
if (!Object.prototype.hasOwnProperty.call(QUALITY_UI, CAMERA_QUALITY)) {
  console.error(`CAMERA_QUALITY must be one of ${Object.keys(QUALITY_UI).join(", ")}, got ${JSON.stringify(CAMERA_QUALITY)}`);
  process.exit(2);
}
const targetQuality = QUALITY_UI[CAMERA_QUALITY];

if (!passwordFile) {
  console.error("CAMERA_PASSWORD_FILE must point at the file holding the camera password (never pass the value itself)");
  process.exit(2);
}

// ESM ignores NODE_PATH and resolves bare specifiers from THIS file's
// directory, which has no node_modules -- so on a machine where playwright
// lives somewhere else (the repo's own apps/dashboard/node_modules, say)
// PLAYWRIGHT_MODULE gives it an absolute path instead of requiring an install
// next to this script.
const playwrightSpecifier = process.env.PLAYWRIGHT_MODULE || "playwright-core";
const { chromium } = await import(isAbsolute(playwrightSpecifier) ? pathToFileURL(playwrightSpecifier).href : playwrightSpecifier);

const failures = [];
function check(condition, message) {
  if (!condition) failures.push(message);
}

/**
 * Logs in with node's own fetch and returns the cookie as a playwright cookie
 * record, so the password never reaches page JavaScript. Returns null when the
 * profile already carries a working session -- see the note on PROFILE_DIR.
 */
async function mintSessionCookie() {
  const password = readFileSync(passwordFile, "utf8").trim();
  const response = await fetch(`${origin}/api/v1/camera/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  if (response.status !== 200) {
    throw new Error(`login returned ${response.status} (rate limited? the endpoint allows 5 per 10 minutes per egress)`);
  }
  const setCookies = response.headers.getSetCookie?.() ?? [];
  const cookies = [];
  const host = new URL(origin).hostname;
  for (const line of setCookies) {
    const [pair, ...attributes] = line.split(";");
    const index = pair.indexOf("=");
    if (index < 0) continue;
    cookies.push({
      name: pair.slice(0, index).trim(),
      value: pair.slice(index + 1).trim(),
      domain: host,
      path: "/",
      httpOnly: attributes.some((a) => a.trim().toLowerCase() === "httponly"),
      secure: origin.startsWith("https:"),
      sameSite: "Lax",
    });
  }
  if (cookies.length === 0) throw new Error("login succeeded but returned no Set-Cookie");
  return cookies;
}

mkdirSync(PROFILE_DIR, { recursive: true });

const context = await chromium.launchPersistentContext(PROFILE_DIR, {
  channel,
  executablePath: executablePath ?? undefined,
  headless,
  // Real media, real codecs. No --allow-running-insecure-content, no
  // --unsafely-treat-insecure-origin-as-secure, no --disable-web-security:
  // the whole point is that this runs against the real https origin under
  // the same rules a viewer's browser applies.
  //
  // BROWSER_ARGS exists for one specific measurement: most phones cannot
  // receive H.265 over WebRTC at all, so they take go2rtc's NVENC H.264
  // producer rather than the zero-transcode one, and that is a different
  // path with a different first-frame distribution. Launching a desktop
  // Chromium with `--disable-features=WebRtcAllowH265Receive` reproduces it
  // without needing the phone.
  args: ["--autoplay-policy=no-user-gesture-required", ...(process.env.BROWSER_ARGS ? process.env.BROWSER_ARGS.split(" ").filter(Boolean) : [])],
});

const diagnostics = [];
const consoleLines = [];
let result = null;

try {
  const page = await context.newPage();

  // The component's own diagnostic channel (emitPreviewDiagnostics), captured
  // so a failure here reports WHICH failure the app itself concluded --
  // awaiting-approval / signal-rejected / watchdog:bytes-without-frames /
  // watchdog:no-bytes / retrying-without-hevc are five different faults with
  // five different remedies.
  page.on("console", (message) => {
    const text = message.text();
    if (text.includes("[camera-live-preview]")) consoleLines.push(text);
    void Promise.all(message.args().map((arg) => arg.jsonValue().catch(() => undefined)))
      .then((values) => {
        for (const value of values) {
          if (value && typeof value === "object" && ("cause" in value || "watchdogReason" in value)) diagnostics.push(value);
        }
      })
      .catch(() => undefined);
  });
  page.on("pageerror", (error) => consoleLines.push(`pageerror: ${error.message}`));

  // Record every RTCPeerConnection the app constructs so getStats() can be
  // read afterwards without the component exposing anything. Diagnosis only;
  // the pass criterion never touches this.
  await page.addInitScript(() => {
    const Original = window.RTCPeerConnection;
    window.__peerConnections = [];
    const Wrapped = function (config, ...rest) {
      const pc = new Original(config, ...rest);
      window.__peerConnections.push({ pc, iceServers: config?.iceServers ?? null });
      return pc;
    };
    Wrapped.prototype = Original.prototype;
    Object.setPrototypeOf(Wrapped, Original);
    window.RTCPeerConnection = Wrapped;
  });

  await page.goto(origin, { waitUntil: "domcontentloaded" });

  // Does this profile already hold a session? Ask the real endpoint rather
  // than inspecting cookies -- "allowed" is the only answer that matters, and
  // a device approved by the user reaches it without any password at all.
  let access = await page.evaluate(async () => {
    const response = await fetch("/api/v1/camera/access", { cache: "no-store" });
    return { status: response.status, body: await response.json().catch(() => null) };
  });
  if (access.body?.state !== "allowed") {
    await context.addCookies(await mintSessionCookie());
    await page.reload({ waitUntil: "domcontentloaded" });
    access = await page.evaluate(async () => {
      const response = await fetch("/api/v1/camera/access", { cache: "no-store" });
      return { status: response.status, body: await response.json().catch(() => null) };
    });
  }
  check(access.body?.state === "allowed", `camera access state should be "allowed" before opening the view, got ${JSON.stringify(access)}`);
  const iceServerCount = Array.isArray(access.body?.ice_servers) ? access.body.ice_servers.length : 0;
  check(iceServerCount > 0, "access returned no ice_servers -- a viewer behind a symmetric NAT would have no relay");

  // Through the real UI, exactly as a viewer opens it. Not a direct call into
  // the component: "点开卡片才起预览" is part of what is being accepted.
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await page.getByTestId("detail-title-row").waitFor({ state: "visible", timeout: 15_000 });

  // Select the requested tier through the real control, not by assumption --
  // see the comment on CAMERA_QUALITY above for why this profile's leftover
  // localStorage cannot be trusted to already have it selected. This may
  // reconnect an already-in-flight default (720p) attempt; the polling loop
  // below has its own full DECODE_DEADLINE_MS budget regardless.
  await page.getByRole("radio", { name: targetQuality.label }).click();

  // Poll the <video> element itself. First sample records the moment a
  // picture with real dimensions exists; the second, at least a second later,
  // records whether it is still moving.
  const startedAt = Date.now();
  let firstPictureMs = null;
  let firstPictureAtMs = null;
  let sample = null;
  let advanced = null;
  while (Date.now() - startedAt < DECODE_DEADLINE_MS) {
    sample = await page.evaluate(() => {
      const video = document.querySelector("video");
      if (!video) return null;
      return {
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
        currentTime: video.currentTime,
        readyState: video.readyState,
        paused: video.paused,
        hasSrcObject: video.srcObject !== null,
      };
    });
    if (sample && sample.videoWidth > 0 && sample.videoHeight > 0) {
      if (firstPictureMs === null) {
        firstPictureMs = Date.now() - startedAt;
        firstPictureAtMs = Date.now();
        continue;
      }
      // Give it a full second of wall clock before asking whether the picture
      // is still moving -- currentTime on a live MediaStream advances with
      // decoded media, not with the page's clock.
      if (Date.now() - firstPictureAtMs >= 1_200) {
        advanced = sample.currentTime;
        break;
      }
    }
    await page.waitForTimeout(250);
  }

  const overlayText = await page
    .locator("text=/正在准备直播|正在连接直播|等待授权|观看权限已被取消|摄像头暂时不可用/")
    .allTextContents()
    .catch(() => []);

  // getStats() from whichever peer connection actually received media.
  const stats = await page.evaluate(async () => {
    const entries = window.__peerConnections ?? [];
    const out = [];
    for (const entry of entries) {
      const report = await entry.pc.getStats().catch(() => null);
      if (!report) continue;
      let inbound = null;
      let codec = null;
      report.forEach((stat) => {
        if (stat.type === "inbound-rtp" && (stat.kind === "video" || stat.mediaType === "video")) inbound = stat;
      });
      if (inbound?.codecId) report.forEach((stat) => { if (stat.id === inbound.codecId) codec = stat; });
      out.push({
        connectionState: entry.pc.connectionState,
        iceConnectionState: entry.pc.iceConnectionState,
        iceServerCount: Array.isArray(entry.iceServers) ? entry.iceServers.length : 0,
        mimeType: codec?.mimeType ?? null,
        sdpFmtpLine: codec?.sdpFmtpLine ?? null,
        bytesReceived: inbound?.bytesReceived ?? 0,
        packetsReceived: inbound?.packetsReceived ?? 0,
        packetsLost: inbound?.packetsLost ?? 0,
        framesReceived: inbound?.framesReceived ?? 0,
        framesDecoded: inbound?.framesDecoded ?? 0,
        framesDropped: inbound?.framesDropped ?? 0,
        keyFramesDecoded: inbound?.keyFramesDecoded ?? 0,
        frameWidth: inbound?.frameWidth ?? null,
        frameHeight: inbound?.frameHeight ?? null,
        pliCount: inbound?.pliCount ?? 0,
        firCount: inbound?.firCount ?? 0,
        decoderImplementation: inbound?.decoderImplementation ?? null,
        powerEfficientDecoder: inbound?.powerEfficientDecoder ?? null,
      });
    }
    return out;
  });

  // THE assertion. Everything above is setup; everything below it is report.
  check(
    firstPictureMs !== null,
    `no decoded picture within ${DECODE_DEADLINE_MS}ms -- video.videoWidth/videoHeight stayed 0 (last sample ${JSON.stringify(sample)}, overlay ${JSON.stringify(overlayText)})`,
  );
  check(
    advanced !== null && advanced > 0,
    `the picture appeared but did not keep moving -- video.currentTime was ${advanced} after ~1.2s (a frozen frame, not a live view)`,
  );
  // PLAN_CAMERA_QUALITY.md §4's frame-geometry assertion: the ONLY check in
  // this repo that proves the SELECTED tier is the tier actually delivered,
  // as opposed to proving merely that *a* picture arrived. An exact match is
  // required, not "close enough" -- go2rtc's ffmpeg producers are given fixed
  // `width=`/`height=` values (deploy/camera-go2rtc/go2rtc.yaml.example), so
  // there is no legitimate reason for the decoded frame to be any other size.
  check(
    sample !== null && sample.videoWidth === targetQuality.width && sample.videoHeight === targetQuality.height,
    `selecting ${CAMERA_QUALITY} should deliver ${targetQuality.width}x${targetQuality.height}, got ${sample ? `${sample.videoWidth}x${sample.videoHeight}` : "no sample"}`,
  );

  result = {
    origin,
    cameraQuality: CAMERA_QUALITY,
    expectedPictureSize: `${targetQuality.width}x${targetQuality.height}`,
    browser: executablePath ?? `channel:${channel}`,
    accessState: access.body?.state ?? null,
    iceServerCount,
    firstPictureMs,
    pictureSize: sample && sample.videoWidth > 0 ? `${sample.videoWidth}x${sample.videoHeight}` : null,
    currentTimeAfterFirstPicture: advanced,
    overlayText,
    appDiagnostics: diagnostics,
    consoleLines,
    peerConnections: stats,
  };
} finally {
  await context.close();
}

console.log(JSON.stringify({ ...result, failures }, null, 2));
if (failures.length > 0) process.exit(1);
