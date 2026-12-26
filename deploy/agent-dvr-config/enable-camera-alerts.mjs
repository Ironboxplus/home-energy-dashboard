#!/usr/bin/env node
// Turns on Agent DVR's "Alerts" feature for the camera object (oid=2) through
// the app's own Web UI save flow -- NOT a config-file edit.
//
// WHY THIS EXISTS (PLAN_CAMERA.md stage 0 follow-up, 2026-09-08)
// -----------------------------------------------------------------
// "Record on Detect" (already on, config.xml's Media\XML\objects.xml
// <detector recordondetect="true">) and "Alerts" (config.xml's sibling
// <alerts active="...">) are two INDEPENDENT Agent DVR features -- confirmed
// via the live getObject API (`alertsActive: false` alongside `detectorActive:
// true`), the official docs (ispyconnect.com/docs/agent/alerts,
// .../adding-cameras: "If you enable 'Alerts,' Agent DVR will configure your
// camera with a simple motion detector to raise alert events. To record upon
// motion detection, select the 'Record on Detect' option" -- two separate
// checkboxes), and Agent DVR's own client-side localization string
// (langs/en.json: "alertshelp": "Alerts are triggered by detectors", distinct
// from "recordondetecthelp": "Record when motion is detected").
//
// Practical effect of Alerts being off: `fileDB.db3`'s `ContainsAlert` column
// (what apps/dashboard's daily-narrative-status.ts / deploy/camera-vlm's
// Get-DailyNarrativeDecision use as their ONLY "was there real activity"
// signal) is set by the Alerts subsystem, not by Record-on-Detect. With
// Alerts off, even a recording genuinely triggered by real motion would keep
// `ContainsAlert=0` forever -- the daily narrative would silently and
// permanently be unable to report an active day as anything other than
// "今天一天没有活动" ("no activity today"). This is a second, independent bug
// from "does the detector ever fire at all" (see README's existing caveat).
//
// WHY THE WEB UI (not a direct objects.xml edit)
// -------------------------------------------------
// A first attempt at this fix edited objects.xml directly
// (enable-camera-alerts.ps1, kept in this directory as a record of the
// experiment) on the strength of a previously-established fact: the
// <detector> node's recordondetect/type settings in this same file survived
// four independent Agent service restarts when edited directly. That
// precedent turned out NOT to generalize to the <alerts> node: after a real
// `Restart-Service -Name Agent -Force`, objects.xml's camera <alerts> node
// had reverted to `active="false"` -- Agent DVR flushed its own in-memory
// state back over the file-level edit, the same behavior previously proven
// for config.xml (PLAN_CAMERA.md section 2.9) but here shown to also apply,
// field-by-field, to at least this one objects.xml field. Lesson applied:
// "改完必须重启验证保持，不要假定" -- verify, don't assume, and when an edit
// doesn't survive, switch to the app's own save path rather than fighting it.
// This script does that: it opens the real per-camera "Configure" dialog,
// clicks the real "Alerts: Off/On" toggle, and clicks the real "OK" button --
// the same interaction a human operator would perform, driving the same
// WebRTC-DataChannel saveJSON call apply-base-config.mjs already established
// is the only path that sticks.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLAYWRIGHT_ENTRY = path.resolve(
  __dirname,
  "../../apps/dashboard/node_modules/.pnpm/playwright@1.58.2/node_modules/playwright/index.js",
);
const playwrightModule = await import(pathToFileURL(PLAYWRIGHT_ENTRY).href);
const { chromium } = playwrightModule.default ?? playwrightModule;

const BASE = process.env.AGENT_DVR_BASE_URL ?? "http://10.10.10.11:8090";
const CRED_PATH = process.env.AGENT_DVR_CREDENTIALS_FILE
  ?? path.resolve(__dirname, "../../apps/dashboard/.local-secrets/agentdvr-api-credentials.json");
const credentials = JSON.parse(fs.readFileSync(CRED_PATH, "utf8"));

async function dismissBootDialogs(page) {
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
  const okButton = page.getByRole("button", { name: "OK", exact: true });
  await okButton.waitFor({ state: "visible", timeout: 30_000 }).catch(() => {});
  for (let i = 0; i < 8 && (await okButton.isVisible().catch(() => false)); i++) {
    await okButton.click({ force: true, timeout: 5_000 }).catch(() => {});
    await page.waitForTimeout(1_200);
  }
  await page.waitForTimeout(12_000);
}

async function loginIfPrompted(page, creds) {
  const bodyText = await page.evaluate(() => document.body.innerText);
  if (!/Username/.test(bodyText) || !/Password/.test(bodyText)) return false;
  await page.locator('input[type="text"]:visible').first().fill(creds.username, { timeout: 8_000 });
  await page.locator('input[type="password"]:visible').first().fill(creds.password, { timeout: 8_000 });
  await page.getByRole("button", { name: "OK", exact: true }).first().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(4_000);
  return true;
}

async function gotoSection(page, name) {
  await page.locator(".modal-header .dropdown-toggle").first().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(1_200);
  await page.locator(".dropdown-item").filter({ hasText: new RegExp(`^\\s*${name}\\s*$`) }).first()
    .click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(2_000);
}

async function main() {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1920, height: 1200 } });
  page.on("console", (msg) => { if (msg.type() === "error") return; });

  await dismissBootDialogs(page);
  await loginIfPrompted(page, credentials);

  await page.locator('[title="Edit (KeyE)"]').first().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(3_000);
  await gotoSection(page, "Alerts");

  const dialog = page.locator(".modal-content").last();
  // The "Off"/"On" toggle at the top of the Alerts tab is `<input
  // type="checkbox" id="itm10">` under the hood, visually rendered as a
  // switch with a dynamic label -- confirmed via screenshot, id confirmed via
  // structural DOM probe.
  const alertsToggle = dialog.locator("#itm10");
  const before = await alertsToggle.isChecked();
  console.log(`Alerts active before: ${before}`);
  if (!before) {
    await alertsToggle.click({ force: true, timeout: 8_000 });
  }
  const after = await alertsToggle.isChecked();
  console.log(`Alerts active after toggle click: ${after}`);
  if (!after) {
    throw new Error("Toggle click did not check the Alerts checkbox -- refusing to save");
  }

  await dialog.locator("button:has-text('OK')").last().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(4_000);

  await browser.close();
  console.log("enable-camera-alerts.mjs finished. Verify via getObject (alertsActive) and a real service restart.");
}

await main();
