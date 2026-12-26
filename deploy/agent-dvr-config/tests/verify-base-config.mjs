#!/usr/bin/env node
// Real, network-based verification that apply-base-config.mjs's changes are
// live -- no mocks. Run this from anywhere on the LAN/overlay that can reach
// Agent DVR's HTTP port; run it a second time immediately after a real
// restart of the `Agent` Windows service (`Restart-Service -Name Agent
// -Force` on .11, NOT a machine reboot -- that's explicitly out of scope)
// to prove the settings survive process restart and are not just an
// in-memory artifact of the browser session that applied them.
//
// What this CAN verify over HTTP alone:
//   - APIPassword: command.cgi requires auth once "Protect API" is on, and
//     the stored credential authenticates while a wrong one doesn't.
// What this CANNOT verify over HTTP (Agent DVR exposes no read endpoint for
// them): StorageRunGC and the directory's MaxSize. Those only ever show up
// in Media\XML\config.xml, which requires filesystem/SSH access to `.11` --
// pass --config-xml <path> when running this ON `.11` (or over a mapped
// drive) to check those too; otherwise this script only checks what HTTP can
// see and says so.
//
// Usage:
//   AGENT_DVR_BASE_URL=http://10.10.10.11:8090 \
//   AGENT_DVR_CREDENTIALS_FILE=../../../apps/dashboard/.local-secrets/agentdvr-api-credentials.json \
//   node verify-base-config.mjs [--config-xml "D:\cctv\AgentDVR\Media\XML\config.xml"] \
//     [--objects-xml "D:\cctv\AgentDVR\Media\XML\objects.xml"]
//
// When run ON .11 with no --config-xml/--objects-xml flags, both paths are
// auto-discovered from their fixed, known location (DEFAULT_CONFIG_XML /
// DEFAULT_OBJECTS_XML below) so the file-based checks run by default instead
// of silently skipping. Skips are then a genuine exceptional case (running
// remotely, off .11, with no filesystem/SSH access to those files) rather
// than the default outcome -- see 2026-09-08 postmortem: this script used to
// print "All checks passed" with exit code 0 while silently SKIPping the
// StorageRunGC/MaxSize and recordondetect checks, which are exactly the two
// checks a caller most needs (they cover the once-real 300GB storage-cap
// regression and the daily-narrative fault-detection precondition). A SKIP
// now always means the exit code is non-zero and the summary line says so
// explicitly -- never "All checks passed".
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.AGENT_DVR_BASE_URL ?? "http://10.10.10.11:8090";
const CRED_PATH = process.env.AGENT_DVR_CREDENTIALS_FILE
  ?? path.resolve(__dirname, "../../../apps/dashboard/.local-secrets/agentdvr-api-credentials.json");
const CAMERA_OID = process.env.AGENT_DVR_CAMERA_OID ?? "2";

// Fixed, known-in-advance location of the two XML files on .11 itself.
// Auto-discovering from here means a run ON .11 never has to SKIP the
// file-based checks just because someone forgot the flags.
const DEFAULT_XML_DIR = "D:\\cctv\\AgentDVR\\Media\\XML";
const DEFAULT_CONFIG_XML = path.join(DEFAULT_XML_DIR, "config.xml");
const DEFAULT_OBJECTS_XML = path.join(DEFAULT_XML_DIR, "objects.xml");

const configXmlArgIndex = process.argv.indexOf("--config-xml");
let CONFIG_XML_PATH = configXmlArgIndex >= 0 ? process.argv[configXmlArgIndex + 1] : undefined;
if (!CONFIG_XML_PATH && fs.existsSync(DEFAULT_CONFIG_XML)) {
  CONFIG_XML_PATH = DEFAULT_CONFIG_XML;
  console.log(`(auto-discovered config.xml at ${DEFAULT_CONFIG_XML})`);
}

const objectsXmlArgIndex = process.argv.indexOf("--objects-xml");
let OBJECTS_XML_PATH = objectsXmlArgIndex >= 0 ? process.argv[objectsXmlArgIndex + 1] : undefined;
if (!OBJECTS_XML_PATH && fs.existsSync(DEFAULT_OBJECTS_XML)) {
  OBJECTS_XML_PATH = DEFAULT_OBJECTS_XML;
  console.log(`(auto-discovered objects.xml at ${DEFAULT_OBJECTS_XML})`);
}

let passCount = 0;
let skipCount = 0;
const failures = [];
function check(label, condition) {
  console.log(`${condition ? "PASS" : "FAIL"}  ${label}`);
  if (condition) passCount++;
  else failures.push(label);
}
function skip(label, howToInclude) {
  console.log(`SKIP  ${label} (${howToInclude})`);
  skipCount++;
}

function basicAuthHeader(username, password) {
  return "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
}

async function main() {
  const { username, password } = JSON.parse(fs.readFileSync(CRED_PATH, "utf8"));

  const noAuth = await fetch(`${BASE}/command.cgi?cmd=getStatus`);
  check("command.cgi rejects requests with no credential (401)", noAuth.status === 401);

  const wrongAuth = await fetch(`${BASE}/command.cgi?cmd=getStatus`, {
    headers: { Authorization: basicAuthHeader(username, "definitely-wrong-password") },
  });
  check("command.cgi rejects the wrong password (401)", wrongAuth.status === 401);

  const rightAuth = await fetch(`${BASE}/command.cgi?cmd=getStatus`, {
    headers: { Authorization: basicAuthHeader(username, password) },
  });
  check("command.cgi accepts the stored credential (200)", rightAuth.status === 200);
  if (rightAuth.status === 200) {
    const status = await rightAuth.json();
    check("getStatus response has the expected shape", typeof status.armed === "boolean" && typeof status.devices === "number");
    // 2026-09-08: if the system is disarmed, detection is gated off
    // regardless of every per-camera setting below -- an away/night
    // schedule flipping this is a distinct failure mode from any of the
    // three per-camera settings that follow, and would look identical on
    // screen (zero events) without this check to point at it specifically.
    check("system is armed (getStatus.armed) -- disarmed silently gates off all detection regardless of per-camera settings", status.armed === true);
  }

  // Real-time liveness/config signals for "is the detection pipeline
  // actually wired up right now" -- deliberately read live via the API, not
  // from config.xml/objects.xml on disk, because PLAN_CAMERA.md section 2.9
  // established the file is not runtime truth: Agent DVR flushes its own
  // in-memory state back over out-of-band file edits (confirmed for
  // config.xml directly, and for at least one objects.xml field -- the
  // camera's <alerts> node -- during this same investigation). All three
  // settings below were fixed via the real Web UI, meaning any of them can
  // just as easily be clicked back to a broken value by a human in that
  // same UI, with a symptom (zero events, "今天没有活动" on screen) visually
  // indistinguishable from a genuinely quiet day. That is exactly the
  // silent-regression risk this block exists to catch.
  const cameraObject = await fetch(`${BASE}/command.cgi?cmd=getObject&oid=${CAMERA_OID}&ot=2`, {
    headers: { Authorization: basicAuthHeader(username, password) },
  });
  if (cameraObject.status === 200) {
    const body = await cameraObject.json();
    const data = body.data ?? {};
    check(
      `camera object ${CAMERA_OID} detectorActive is true -- if false, the frame-analysis loop itself is not running and nothing downstream (alerts, recording) can ever fire, independent of every other setting`,
      data.detectorActive === true,
    );
    // "Record on Detect" (recordondetect="true", checked below via
    // --objects-xml) and "Alerts" are two INDEPENDENT Agent DVR features --
    // confirmed via Agent DVR's own docs and localization strings (see
    // enable-camera-alerts.mjs's header). fileDB.db3's ContainsAlert column
    // (the signal apps/dashboard/src/domain/camera/daily-narrative-status.ts
    // and deploy/camera-vlm/lib/daily-decision.ps1 use) is set by the Alerts
    // subsystem, NOT by Record on Detect -- found OFF on this exact camera
    // on 2026-09-08 (enable-camera-alerts.mjs fixed it; confirmed to persist
    // across a real `Restart-Service -Name Agent -Force`).
    check(
      `camera object ${CAMERA_OID} alertsActive is true -- if false, real detections still record to disk but are NEVER tagged ContainsAlert, so an active day is silently indistinguishable from a quiet one downstream (this was found OFF on 2026-09-08, independent of and in addition to the recordMode bug below)`,
      data.alertsActive === true,
    );
    // The actual root cause found 2026-09-08: the camera's Recording tab has
    // its own "Mode" dropdown (config key `recordmode`, live API field
    // `recordMode`) -- a DIFFERENT, higher-level gate than the <detector>
    // node's recordondetect/recordonalert flags. Its own tooltip says
    // outright "Use Detect or Alert to record on events. Use Manual for
    // manual recording only. Use Disabled to block all recording." Found set
    // to Manual (2), which is the actual, complete explanation for 36+ hours
    // of zero real recordings despite armed/detectorActive/alertsActive all
    // being true: confirmed by watching REAL motion (a household member
    // walking through frame) flip detected/alerted true twice live while
    // `recording` never moved off false. Fixed to Detect (0) via
    // set-recording-mode-detect.mjs, matching recordondetect="true" already
    // being on (Alert (1) would contradict the detector's own
    // recordonalert="false"). Enum below is read from the live dropdown's
    // own <option> list, not guessed.
    const RECORD_MODE_ENUM = { 0: "Detect", 1: "Alert", 2: "Manual", 3: "Disabled", 4: "Group Alert", 5: "Group Detect", 6: "Constant" };
    const recordModeName = RECORD_MODE_ENUM[data.recordMode] ?? `unknown(${data.recordMode})`;
    check(
      `camera object ${CAMERA_OID} recordMode is 0/Detect (got ${data.recordMode}/${recordModeName}) -- full enum {0:Detect,1:Alert,2:Manual,3:Disabled,4:Group Alert,5:Group Detect,6:Constant}; Manual/Disabled/etc mean the detector can be working perfectly and STILL produce zero recordings, which is exactly what caused two full days of zero events before 2026-09-08`,
      data.recordMode === 0,
    );
  } else {
    check(`camera object ${CAMERA_OID} getObject succeeded (200)`, false);
  }

  if (CONFIG_XML_PATH) {
    const configXml = fs.readFileSync(CONFIG_XML_PATH, "utf8");
    check("StorageRunGC is true in config.xml", /<StorageRunGC>true<\/StorageRunGC>/.test(configXml));
    check("APIPassword is true in config.xml", /<APIPassword>true<\/APIPassword>/.test(configXml));
    // MaxSize is in MB (Agent's own log prints "Storage Target: 214748364800"
    // for MaxSize="204800"). An absent attribute means the default, 200 MB --
    // and with EnableManagement on, that deletes nearly every recording.
    const maxSizeMatch = configXml.match(/<Directory[^>]*MaxSize="(\d+)"/);
    check(
      "recording directory MaxSize is 200 GB (204800 MB), not a GB number misread as MB",
      !!maxSizeMatch && Number(maxSizeMatch[1]) === 204800,
    );
    check(
      "recording directory has EnableManagement=true (without it Agent logs 'Skip storage management ... as it is disabled')",
      /<Directory[^>]*EnableManagement="true"/.test(configXml),
    );
  } else {
    skip(
      "StorageRunGC / MaxSize checks",
      `pass --config-xml <path>, or run on .11 where it auto-discovers from ${DEFAULT_CONFIG_XML}`,
    );
  }

  if (OBJECTS_XML_PATH) {
    // apps/dashboard/src/domain/camera/daily-narrative-status.ts's whole
    // fault-vs-quiet-day distinction rests on one precondition: "zero
    // recordings for the day" only means "detection/recording is down" when
    // recording is itself detection-triggered. If someone later flips this
    // camera object to always-on/manual recording, a real detection outage
    // would still produce recordings (just untagged ones) and the daily
    // narrative would silently stop being able to tell "broken" from
    // "quiet" -- exactly the failure mode PLAN_CAMERA.md §5.7 exists to
    // prevent. Pin the precondition here rather than leaving it only in a
    // doc comment nobody re-checks against the live machine.
    const objectsXml = fs.readFileSync(OBJECTS_XML_PATH, "utf8");
    check(
      "camera object has recordondetect=\"true\" (daily-narrative-status.ts's fault-detection precondition)",
      /recordondetect="true"/.test(objectsXml),
    );
    // Self-closing form (` />`) distinguishes the CAMERA's <alerts> node from
    // the microphone object's textually-similar-but-not-self-closing one
    // (see enable-camera-alerts.ps1's header for why that distinction
    // matters -- a naive substring match could silently match the wrong
    // object, or match neither after a schema change, which is exactly why
    // this is a regex assertion here instead of a doc comment).
    check(
      "camera object's <alerts> node is active=\"true\" (ContainsAlert-tagging precondition, independent of recordondetect)",
      /<alerts\s+minimuminterval="\d+"\s+active="true"\s+mode="[^"]*"\s*\/>/.test(objectsXml),
    );
  } else {
    skip(
      "recordondetect precondition check",
      `pass --objects-xml <path>, or run on .11 where it auto-discovers from ${DEFAULT_OBJECTS_XML}`,
    );
  }

  const summary = `${passCount} passed, ${failures.length} failed, ${skipCount} skipped`;
  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed:`);
    for (const f of failures) console.error(`  - ${f}`);
    if (skipCount > 0) console.error(`(${skipCount} more check(s) SKIPped -- see SKIP lines above; not counted as passing)`);
    console.error(`\n${summary} -- NOT a full pass.`);
    // process.exitCode (not process.exit()): the latter force-closes handles
    // synchronously and, observed repeatedly on this Node/Windows combo,
    // crashes with "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING),
    // file src\win\async.c" if fetch's keep-alive sockets haven't finished
    // tearing down yet. Setting exitCode and letting main() return lets the
    // event loop drain those handles on its own before exiting for real.
    process.exitCode = 1;
    return;
  }
  if (skipCount > 0) {
    // Never say "All checks passed" here: the two checks most likely to be
    // SKIPped (StorageRunGC/MaxSize, recordondetect) are exactly the ones a
    // caller integrating this into a health check or drift guard needs most.
    // A caller that truly wants to tolerate SKIPs must say so explicitly by
    // checking this exit code itself -- it is never bundled into "0 passed".
    console.log(`\n${summary} -- NOT a full pass. Re-run with --config-xml/--objects-xml, or on .11, to cover the skipped checks.`);
    process.exitCode = 2;
    return;
  }
  console.log(`\nAll ${passCount} checks passed.`);
}

await main();
