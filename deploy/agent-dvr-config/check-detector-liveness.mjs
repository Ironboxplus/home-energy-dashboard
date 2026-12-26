#!/usr/bin/env node
// Real-time liveness check for Agent DVR's detection pipeline -- the signal
// PLAN_CAMERA.md section 5.7 asks for beyond "did any recording file exist
// today": a per-day recording count can't tell "genuinely quiet" from
// "detector silently died", because both look like zero files. This script
// asks the live, running process directly instead.
//
// Fields checked (all from the real, authenticated getObject/getStatus API,
// PLAN_CAMERA.md section 2.2's documented endpoints -- no mocks):
//   - detectorActive: the frame-analysis loop is running at all. If this
//     ever reads false while Agent DVR itself is up, the detector thread
//     died independently of the whole process (a real, distinct failure
//     mode from a process crash, and the daily-narrative-status.ts /
//     Get-DailyNarrativeDecision "zero recordings" check cannot see it on a
//     day that still has SOME other recording, e.g. a manual test).
//   - alertsActive: whether a detection will actually be tagged
//     ContainsAlert in fileDB.db3 (see enable-camera-alerts.mjs's header --
//     this is a SEPARATE switch from recordondetect, and was found off).
//   - online / connected: the camera stream itself, upstream of detection.
//   - detected / alerted / recording: live, instantaneous state -- expected
//     to be false/false/false on a quiet scene, and to flip during real
//     motion. Poll mode (--watch-seconds) exists to observe that transition
//     over time instead of a single instant.
//
// This does NOT (and cannot, from this vantage point -- PLAN_CAMERA.md's own
// stated limitation) prove the detector's sensitivity/thresholds are tuned
// correctly for real-world motion; a physical walk-by test on site is the
// only way to close that out. What it DOES prove is whether the pipeline is
// alive and wired up right now, which is a real, useful, and previously
// missing signal.
//
// Usage:
//   AGENT_DVR_BASE_URL=http://10.10.10.11:8090 node check-detector-liveness.mjs [--watch-seconds 240] [--oid 2]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.AGENT_DVR_BASE_URL ?? "http://10.10.10.11:8090";
const CRED_PATH = process.env.AGENT_DVR_CREDENTIALS_FILE
  ?? path.resolve(__dirname, "../../apps/dashboard/.local-secrets/agentdvr-api-credentials.json");
const { username, password } = JSON.parse(fs.readFileSync(CRED_PATH, "utf8"));
const auth = "Basic " + Buffer.from(`${username}:${password}`).toString("base64");

const oidArgIndex = process.argv.indexOf("--oid");
const OID = oidArgIndex >= 0 ? process.argv[oidArgIndex + 1] : (process.env.AGENT_DVR_CAMERA_OID ?? "2");
const watchArgIndex = process.argv.indexOf("--watch-seconds");
const WATCH_SECONDS = watchArgIndex >= 0 ? Number(process.argv[watchArgIndex + 1]) : 0;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function snapshot() {
  const [statusRes, objectRes] = await Promise.all([
    fetch(`${BASE}/command.cgi?cmd=getStatus`, { headers: { Authorization: auth } }),
    fetch(`${BASE}/command.cgi?cmd=getObject&oid=${OID}&ot=2`, { headers: { Authorization: auth } }),
  ]);
  const status = await statusRes.json();
  const object = await objectRes.json();
  const d = object.data ?? {};
  return {
    t: new Date().toISOString(),
    armed: status.armed,
    online: d.online,
    connected: d.connected,
    detectorActive: d.detectorActive,
    alertsActive: d.alertsActive,
    detected: d.detected,
    alerted: d.alerted,
    recording: d.recording,
  };
}

async function main() {
  const first = await snapshot();
  console.log(JSON.stringify(first));

  const healthy = first.armed === true && first.online === true && first.detectorActive === true && first.alertsActive === true;
  console.log(healthy
    ? "PASS  pipeline liveness: armed, online, detector running, alerts will be tagged"
    : "FAIL  pipeline liveness: one or more of armed/online/detectorActive/alertsActive is not true");

  if (WATCH_SECONDS > 0) {
    const samples = [first];
    const intervalMs = 10_000;
    const iterations = Math.max(1, Math.floor((WATCH_SECONDS * 1000) / intervalMs));
    for (let i = 0; i < iterations; i++) {
      await sleep(intervalMs);
      const s = await snapshot();
      samples.push(s);
      console.log(JSON.stringify(s));
    }
    const anyChange = (key) => new Set(samples.map((s) => s[key])).size > 1;
    console.log("=== watch summary ===");
    console.log(`detected ever changed: ${anyChange("detected")}`);
    console.log(`alerted ever changed: ${anyChange("alerted")}`);
    console.log(`recording ever changed: ${anyChange("recording")}`);
    console.log(`detectorActive stayed true throughout: ${samples.every((s) => s.detectorActive === true)}`);
    console.log("NOTE: no change over the watch window is CONSISTENT with either \"genuinely no motion\" or \"detector stuck\" -- it does not by itself distinguish them. A visual snapshot compare (grab.jpg at start/end) alongside this is the practical mitigation used during the 2026-09-08 investigation.");
  }

  if (!healthy) process.exit(1);
}

await main();
