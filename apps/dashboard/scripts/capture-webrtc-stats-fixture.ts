// PLAN_REF.MD §7.6: domain/camera/webrtc-stats.ts's extraction layer
// (findSelectedCandidatePair, extractWebrtcStatsSnapshot, the video-report
// type/kind gate) must be verified against REAL getStats() output, not a
// hand-written Map that merely encodes this author's assumptions about what
// a browser reports -- that is exactly the mistake PLAN_REF.MD §10.9/§11
// spent a full day re-learning about Agent DVR's API. This script is the
// capture step, mirroring capture-ha-rest-fixture.ts's own
// provenance-stamped-JSON convention: run this occasionally (by hand, when
// the extraction layer's assumptions need re-checking against a real
// browser), commit the resulting fixture, and let the fast Vitest domain
// suite consume the frozen capture on every run without needing a browser at
// all.
//
// How the capture works, and why this counts as "real" rather than another
// invented shape:
//   - Two REAL RTCPeerConnection objects, in the SAME page, with NO
//     signalling server: the SDP offer/answer and ICE candidates are hand
//     carried between them via plain JS variables. This is the standard
//     "loopback" pattern browser vendors themselves use to test WebRTC --
//     the ICE agent, DTLS handshake, SRTP and RTCP feedback loop are all the
//     real browser implementation; only the network topology (both ends on
//     localhost) is simplified.
//   - A `canvas.captureStream()` video track feeds pc1, so pc2 (standing in
//     for the camera viewer) accumulates real inbound-rtp bytesReceived /
//     jitterBufferDelay / jitterBufferEmittedCount, not a synthetic data
//     channel with no media stats at all. captureStream() needs no OS camera
//     permission, unlike getUserMedia(), so this runs headless in CI.
//   - report1/report2 are ~1.5s apart, for real delta math.
//   - report3 follows a real `pc1.restartIce()` + full offer/answer
//     renegotiation -- an attempt to OBSERVE whether a genuine ICE restart
//     produces a new candidate-pair id in real getStats(), rather than
//     assuming §7.6 ⑥'s "re-selection changes ids" claim applies here too.
//     If it turns out not to (e.g. Chromium keeps the same id because
//     nothing about the path actually changed), that is itself the honest
//     result to record, not something to paper over.
//
// What this script deliberately does NOT attempt: a relay/TURN-selected
// pair. This project's real TURN access is minted, short-lived COTURN
// credentials (server/services/camera-ice.ts) that this script has no
// business holding, and standing up a throwaway local TURN server is a
// bigger and riskier addition than the fixture is worth. The relay branch of
// classifyTransportPath is therefore only verified as a pure function over
// literal candidateType strings (tests/domain/camera-webrtc-stats.test.ts),
// never against a real relay-shaped RTCStatsReport. Recorded as a known gap
// in the fixture's own provenance block, not silently absent.

import { chromium, firefox, type Browser, type Page } from "playwright";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

type RawStat = Record<string, unknown>;

interface LoopbackSamples {
  readonly report1: RawStat[];
  readonly report2: RawStat[];
  readonly report3: RawStat[];
}

// Passed to page.evaluate as a STRING, not a TS function reference. tsx/esbuild
// injects a `__name(...)` helper call into transformed function bodies for
// name-preservation; Playwright's function-form page.evaluate ships the
// function via `fn.toString()`, which carries the `__name(...)` call along
// but not the helper's own definition (that lives once at the top of the
// whole compiled module, not attached to this function) -- so the callback
// throws `ReferenceError: __name is not defined` the moment it runs inside
// the browser, before a single WebRTC API is touched. A plain string is never
// run through esbuild's transform at all, so no helper call is ever injected.
const BROWSER_SCRIPT = `
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const withTimeout = (promise, ms, label) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for: " + label)), ms)),
  ]);

  const pc1 = new RTCPeerConnection();
  const pc2 = new RTCPeerConnection();
  pc1.addEventListener("icecandidate", (event) => { if (event.candidate) void pc2.addIceCandidate(event.candidate); });
  pc2.addEventListener("icecandidate", (event) => { if (event.candidate) void pc1.addIceCandidate(event.candidate); });
  pc1.addEventListener("iceconnectionstatechange", () => console.log("[capture] pc1.iceConnectionState=" + pc1.iceConnectionState));
  pc2.addEventListener("iceconnectionstatechange", () => console.log("[capture] pc2.iceConnectionState=" + pc2.iceConnectionState));
  pc1.addEventListener("icegatheringstatechange", () => console.log("[capture] pc1.iceGatheringState=" + pc1.iceGatheringState));
  pc1.addEventListener("icecandidateerror", (event) => console.log("[capture] pc1 icecandidateerror " + event.errorText + " " + event.url));

  const canvas = document.createElement("canvas");
  canvas.width = 160;
  canvas.height = 120;
  const ctx = canvas.getContext("2d");
  let hue = 0;
  const paint = () => { hue = (hue + 12) % 360; ctx.fillStyle = "hsl(" + hue + ", 80%, 50%)"; ctx.fillRect(0, 0, canvas.width, canvas.height); };
  paint();
  const drawTimer = window.setInterval(paint, 66);
  const stream = canvas.captureStream(15);
  const track = stream.getVideoTracks()[0];
  pc1.addTrack(track, stream);

  const connected = new Promise((resolveConnected) => {
    pc2.addEventListener("iceconnectionstatechange", () => {
      if (pc2.iceConnectionState === "connected" || pc2.iceConnectionState === "completed") resolveConnected();
    });
  });

  console.log("[capture] creating offer");
  const offer = await pc1.createOffer();
  await pc1.setLocalDescription(offer);
  await pc2.setRemoteDescription(offer);
  const answer = await pc2.createAnswer();
  await pc2.setLocalDescription(answer);
  await pc1.setRemoteDescription(answer);
  console.log("[capture] offer/answer exchanged, waiting for ICE to connect");
  await withTimeout(connected, 15000, "pc2 iceConnectionState connected/completed");
  console.log("[capture] connected");

  await sleep(1500);
  const report1 = [...(await pc2.getStats()).values()];
  await sleep(1500);
  const report2 = [...(await pc2.getStats()).values()];

  // Real ICE restart: fresh ufrag/pwd, fresh candidate gathering, a full
  // renegotiation carried by hand exactly like the initial offer/answer.
  pc1.restartIce();
  const restartOffer = await pc1.createOffer();
  await pc1.setLocalDescription(restartOffer);
  await pc2.setRemoteDescription(restartOffer);
  const restartAnswer = await pc2.createAnswer();
  await pc2.setLocalDescription(restartAnswer);
  await pc1.setRemoteDescription(restartAnswer);
  await sleep(2000);
  const report3 = [...(await pc2.getStats()).values()];

  window.clearInterval(drawTimer);
  pc1.close();
  pc2.close();

  return { report1: report1, report2: report2, report3: report3 };
})()
`;

async function captureLoopbackSamples(page: Page): Promise<LoopbackSamples> {
  return page.evaluate(BROWSER_SCRIPT) as Promise<LoopbackSamples>;
}

async function captureFromBrowser(name: string, launcher: { launch(options?: { headless?: boolean }): Promise<Browser> }): Promise<{ userAgent: string; version: string; samples: LoopbackSamples }> {
  const browser = await launcher.launch();
  try {
    const page = await browser.newPage();
    page.on("console", (message) => process.stdout.write(`[${name}:console] ${message.text()}\n`));
    page.on("pageerror", (error) => process.stdout.write(`[${name}:pageerror] ${error.message}\n`));
    const userAgent = await page.evaluate<string>("navigator.userAgent");
    const samples = await captureLoopbackSamples(page);
    return { userAgent, version: browser.version(), samples };
  } finally {
    await browser.close();
  }
}

async function main(): Promise<void> {
  process.stdout.write("[capture] launching chromium\n");
  const chromiumCapture = await captureFromBrowser("chromium", chromium);
  process.stdout.write(`[capture] chromium done: ${chromiumCapture.version}\n`);
  let firefoxCapture: Awaited<ReturnType<typeof captureFromBrowser>> | null = null;
  try {
    process.stdout.write("[capture] launching firefox\n");
    firefoxCapture = await captureFromBrowser("firefox", firefox);
    process.stdout.write(`[capture] firefox done: ${firefoxCapture.version}\n`);
  } catch (error) {
    // Measured, not assumed: real Firefox in this sandboxed Windows
    // environment fails ICE on the identical loopback offer/answer that
    // Chromium completes without issue ("ICE failed, add a STUN server",
    // then "add a TURN server" once one was configured but its DNS lookup
    // itself failed). Two real, standard remedies were tried and ruled out
    // before giving up: adding a public STUN server, and disabling
    // Firefox's mDNS host-candidate obfuscation
    // (media.peerconnection.ice.obfuscate_host_addresses) -- the usual fix
    // for exactly this failure mode in CI, per e.g. karma-firefox-launcher.
    // Neither changed the outcome, so the root cause is left as "this
    // sandbox's networking, not this script's WebRTC usage", and recorded
    // rather than papered over: the fixture ships chromium-only, and any
    // test that needs real Firefox evidence must skip itself and say why,
    // never fall back to a hand-built "Firefox-shaped" guess.
    console.error("Firefox capture failed; fixture will ship without Firefox evidence:", error);
  }

  const fixture = {
    provenance: {
      captured_at: new Date().toISOString(),
      method: "Two real RTCPeerConnections in one page, no signalling server -- SDP/ICE hand-carried via JS, real STUN-free host-candidate ICE, real DTLS/SRTP, a real canvas.captureStream() video track. pc2 (the receiving side) called the real RTCPeerConnection.prototype.getStats(). report1/report2 are ~1.5s apart for delta metrics; report3 follows a real pc1.restartIce() + renegotiation.",
      topology: "loopback-host-candidates-only -- proves the DIRECT transport path and the extraction/type-gating logic, NOT a relay/TURN-selected pair.",
      known_gap: "No relay-selected pair was captured: this project's real TURN access requires minted COTURN credentials this script does not hold, and standing up a throwaway TURN server was judged out of scope. classifyTransportPath's relay branch is verified only as a pure function over literal candidateType strings.",
      chromium: chromiumCapture ? { userAgent: chromiumCapture.userAgent, version: chromiumCapture.version } : null,
      firefox: firefoxCapture ? { userAgent: firefoxCapture.userAgent, version: firefoxCapture.version } : null,
    },
    chromium: chromiumCapture.samples,
    firefox: firefoxCapture?.samples ?? null,
  };

  const outPath = resolve("tests/fixtures/webrtc-stats-real-capture.json");
  await writeFile(outPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  process.stdout.write(`Wrote ${outPath} (chromium=${chromiumCapture.version}, firefox=${firefoxCapture?.version ?? "unavailable"})\n`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
