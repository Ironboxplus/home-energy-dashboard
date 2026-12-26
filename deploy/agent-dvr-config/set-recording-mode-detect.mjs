#!/usr/bin/env node
// THE root-cause fix for "zero real recordings in 36+ hours despite armed +
// detectorActive + alertsActive all true": the camera's Recording tab has
// its own "Mode" dropdown (config.xml/objects.xml key `recordmode`, also
// mirrored in the live getObject API as `data.recordMode`), and it is a
// DIFFERENT, higher-level gate than the <detector> node's own
// `recordondetect`/`recordonalert` flags. This dropdown's own tooltip says
// it outright: "Use Detect or Alert to record on events. Use Manual for
// manual recording only. Use Disabled to block all recording." -- it was
// set to **Manual (value 2)**, which disables ALL event-triggered
// recording regardless of what the detector or Alerts subsystem do.
//
// This was found by live-testing with REAL motion (2026-09-08, a household
// member was actually in frame): `getObject` showed `detected: true` and
// `alerted: true` fire correctly, twice, proving the detector and the
// Alerts fix (enable-camera-alerts.mjs) both work end-to-end on genuine
// motion -- but `recording` stayed `false` throughout and no new fileDB.db3
// row appeared. That is only possible if something OTHER than the detector
// is blocking the record step, which is exactly what Mode=Manual does. This
// also fully explains the two pre-existing short recordings (3s, 6s, both
// under minrecordtime): with Mode=Manual, the ONLY way to ever get a
// recording is the manual record/recordStop API path, which is exactly
// what an earlier agent's manual round-trip test used.
//
// Fixed by setting Mode to **Detect (value 0)**, not Alert (value 1):
// the detector node already has `recordondetect="true"` AND
// `recordonalert="false"` -- Alert mode would route recording through the
// Alerts subsystem's own timing (Detection delay / Reset Mode / Interval),
// which contradicts recordonalert="false" being explicitly off. Detect mode
// is what recordondetect="true" was always meant to drive.
//
// Same driving approach as enable-camera-alerts.mjs: this is the camera's
// own "Configure" dialog (Edit (KeyE) -> Recording tab), not config.xml or
// objects.xml -- verify persistence across a real service restart, don't
// assume it (objects.xml fields have already been shown, in this same
// investigation, to NOT uniformly survive direct file edits or even to be
// safely inferred from one field's past behavior).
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
// "Detect" per the dropdown's own option list (confirmed via DOM dump, not
// guessed): {0: Detect, 1: Alert, 2: Manual, 3: Disabled, 4: Group Alert,
// 5: Group Detect, 6: Constant}.
const TARGET_MODE_VALUE = process.env.AGENT_DVR_RECORDING_MODE ?? "0";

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
  const page = await browser.newPage({ viewport: { width: 1920, height: 1300 } });
  page.on("console", (msg) => { if (msg.type() === "error") return; });

  await dismissBootDialogs(page);
  await loginIfPrompted(page, credentials);

  await page.locator('[title="Edit (KeyE)"]').first().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(3_000);
  await gotoSection(page, "Recording");

  const dialog = page.locator(".modal-content").last();
  const modeSelect = dialog.locator("#itm72");
  const before = await modeSelect.inputValue();
  console.log(`Recording Mode before: ${before}`);
  await modeSelect.selectOption(TARGET_MODE_VALUE);
  const after = await modeSelect.inputValue();
  console.log(`Recording Mode after select: ${after}`);
  if (after !== TARGET_MODE_VALUE) {
    throw new Error(`selectOption did not set Mode to ${TARGET_MODE_VALUE} -- refusing to save`);
  }

  await dialog.locator("button:has-text('OK')").last().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(4_000);

  await browser.close();
  console.log("set-recording-mode-detect.mjs finished. Verify via getObject (recordMode) and a real service restart.");
}

await main();
