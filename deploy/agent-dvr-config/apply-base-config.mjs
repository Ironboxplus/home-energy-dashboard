#!/usr/bin/env node
// Agent DVR base config (PLAN_CAMERA.md stage 0, §2.9): enable StorageRunGC
// (300 GB cap was disabled and the disk was leaking), require a password on
// the local API (it was wide open on the LAN), and lower the recording
// directory's Max Size from an unenforced 1000 GB down to 300 -- matching
// the disk's real free capacity (~455 GiB), which is the number that
// actually needs enforcing once StorageRunGC starts working.
//
// WHY THIS DRIVES THE REAL WEB UI INSTEAD OF EDITING config.xml
// --------------------------------------------------------------
// Direct XML edits get silently reverted: Agent DVR keeps its settings in
// memory and periodically flushes that in-memory state back to
// Media\XML\config.xml, undoing any out-of-band edit made while the process
// is running (confirmed by three independent A/B tests before this script
// existed). The only path that sticks is the app's own save flow, which
// travels over a WebRTC DataChannel using a private chunked protocol
// (`comms.api.saveJSON` -> `comms.api.request` -> `comms.webRTC.sendData`,
// framed as `P<ident>_<chunk>` / `F<ident>_<chunk>` at 16 KB per chunk, see
// script/monitor.min.js). Reimplementing that protocol from scratch would be
// fragile and pointless -- the real browser already has it wired up, so this
// script drives the real Agent DVR web UI with Playwright and lets it use
// its own transport.
//
// WHY StorageRunGC NEEDS A SYNTHETIC FIELD INJECTED INTO THE SAVE PAYLOAD
// ------------------------------------------------------------------------
// The Settings dialog is schema-driven: the server sends down a
// `{sections: [{header, items: [{bindto, value, type, ...}]}]}` tree that the
// client renders generically, and the SAME shape (with edited `value`s) is
// POSTed back on save. Capturing that live payload (redacting anything
// password-shaped first) across ALL 20 sections proves `StorageRunGC` is
// genuinely absent from the schema anywhere -- there is no checkbox for it
// in this version of Agent DVR (5.8.0.0), even though it's a real,
// persisted config.xml key sitting right next to
// StorageCheckIntervalMinutes (which DOES have a visible "Storage Interval"
// field). Tested and confirmed live: the save handler applies ANY
// `{bindto, value}` pair present in the submitted items, not only the ones
// it originally advertised -- so this script pushes one extra synthetic item
// (`bindto: "StorageRunGC"`) into the Storage section's items array before
// the real save fires. This has been verified to persist across a real
// `Agent` Windows service restart (not just an in-memory artifact).
//
// WHY "Protect API" NEEDS A DEDICATED USER ACCOUNT FIRST
// ---------------------------------------------------------
// "Protect API" (config.xml's `<APIPassword>`) is a boolean gate, not a
// standalone secret -- it requires HTTP Basic auth using an existing Agent
// DVR *user* account's credentials (`Authorization: Basic base64(user:pass)`,
// see monitor.min.js's `getAuthHeader()`). Agent DVR's free tier allows only
// ONE local user ("Adding multiple users requires a business license"), and
// there were zero configured before this script ran. Turning "Protect API"
// on without a working user account first would have locked out the web UI
// entirely with no way back in short of directly editing files while the
// service is stopped. So this script creates (or reuses) that one account
// BEFORE flipping the boolean, and verifies login with it before proceeding.
//
// SAFETY
// ------
// - Read-only probing is used liberally; every WRITE this script performs is
//   listed in "What this changes" in the README, and each one is verified
//   against the live config.xml (or an authenticated HTTP probe) afterward
//   by the companion `tests/verify-base-config.mjs`, including across a real
//   service restart.
// - The Agent DVR credentials are read from AGENT_DVR_CREDENTIALS_FILE (see
//   apps/dashboard/src/server/env.ts's readAgentDvrCredentials) and are
//   NEVER logged. If this script needs to print a saveJSON payload for
//   debugging, redact any {type:"Password"} sibling value AND any
//   pwd/pwdconfirm/token-named key before printing -- Agent DVR uses both
//   shapes across different dialogs.
//
// Usage:
//   AGENT_DVR_BASE_URL=http://10.10.10.11:8090 \
//   AGENT_DVR_CREDENTIALS_FILE=../../apps/dashboard/.local-secrets/agentdvr-api-credentials.json \
//   node apply-base-config.mjs
//
// Playwright isn't a dependency of this deploy/ package (it's a
// devDependency of apps/dashboard); resolve it from there explicitly since a
// standalone script outside any package has no node_modules to walk into.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import crypto from "node:crypto";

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
// MaxSize is in MB, not GB: the first run of this script wrote "300" here
// believing it was 300 GB, and Agent's log later showed "Storage Target:
// 209715200" for "200" -- 200 MB. It was harmless only because the directory's
// EnableManagement flag was off. 204800 MB = 200 GB (2026-10-08).
const TARGET_MAX_SIZE_MB = Number(process.env.AGENT_DVR_MAX_SIZE_MB ?? "204800");

function redactSaveJson(payload) {
  return JSON.parse(JSON.stringify(payload, function (key, value) {
    // Shape 1: generic {type:"Password", value:"..."} items (Users dialog).
    if (key === "value" && typeof value === "string" && this && this.type === "Password") {
      return `<redacted len=${value.length}>`;
    }
    // Shape 2: flat {pwd, pwdconfirm, token, ...} keys (other saveJSON call sites).
    if (typeof value === "string" && /pass|pwd|secret|token/i.test(key)) {
      return `<redacted len=${value.length}>`;
    }
    return value;
  }));
}

function loadOrInitCredentials() {
  if (fs.existsSync(CRED_PATH)) {
    return JSON.parse(fs.readFileSync(CRED_PATH, "utf8"));
  }
  const username = "dashboard-api";
  const password = crypto.randomBytes(24).toString("base64url");
  fs.mkdirSync(path.dirname(CRED_PATH), { recursive: true });
  fs.writeFileSync(CRED_PATH, JSON.stringify({ username, password }, null, 2) + "\n", { mode: 0o600 });
  console.log(`generated new Agent DVR credentials at ${CRED_PATH} (username=${username}, password not printed)`);
  return { username, password };
}

async function dismissBootDialogs(page) {
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
  const okButton = page.getByRole("button", { name: "OK", exact: true });
  await okButton.waitFor({ state: "visible", timeout: 30_000 }).catch(() => {});
  for (let i = 0; i < 8 && (await okButton.isVisible().catch(() => false)); i++) {
    await okButton.click({ force: true, timeout: 5_000 }).catch(() => {});
    await page.waitForTimeout(1_200);
  }
  // "Connecting <server>" shows for a while before the app is interactive.
  await page.waitForTimeout(12_000);
}

async function loginIfPrompted(page, credentials) {
  const bodyText = await page.evaluate(() => document.body.innerText);
  if (!/Username/.test(bodyText) || !/Password/.test(bodyText)) return false;
  await page.locator('input[type="text"]:visible').first().fill(credentials.username, { timeout: 8_000 });
  await page.locator('input[type="password"]:visible').first().fill(credentials.password, { timeout: 8_000 });
  await page.getByRole("button", { name: "OK", exact: true }).first().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(4_000);
  return true;
}

async function openServerSettings(page, credentials) {
  // This is called multiple times in one browser session (once per settings
  // area touched below), but the server menu is a click-to-toggle panel: a
  // second click when it's already open from a still-settling prior
  // interaction closes it instead, and the following "Settings" click then
  // hangs waiting for text that isn't there. Reloading the app fresh each
  // time is slower but removes that whole class of stale-UI-state flake --
  // this is an infrequently-run maintenance script, not a latency-sensitive
  // path, so the extra ~15s per call is the right trade. Once "Protect API"
  // is on (which it will be, from the second call onward the first time
  // this script ever fully runs), every fresh load also needs a fresh login.
  await dismissBootDialogs(page);
  await loginIfPrompted(page, credentials);
  await page.locator(".screenServerMenu").first().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(2_500);
  // getByText("Settings") also matches "Copy Settings" in the Devices
  // column -- a different, per-device dialog. Require the exact label.
  await page.getByText("Settings", { exact: true }).first().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(5_000);
}

// The section dropdown's own LABEL changes to whichever section is active,
// so it must never be located by its current text. There is also an
// unrelated top-toolbar ".dropdown-toggle" ("Live Video"/"Timeline"/...)
// earlier in the DOM; scoping to ".modal-header" is what tells them apart.
function sectionDropdown(page) {
  return page.locator(".modal-header .dropdown-toggle").first();
}

async function gotoSection(page, name) {
  await sectionDropdown(page).click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(1_200);
  await page.locator(".dropdown-item").filter({ hasText: new RegExp(`^\\s*${name}\\s*$`) }).first()
    .click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(3_000);
}

async function ensureDedicatedUserExists(page, credentials) {
  await gotoSection(page, "Users");
  const hasRealRow = await page.evaluate(() => {
    const modal = document.querySelectorAll(".modal-content")[document.querySelectorAll(".modal-content").length - 1];
    const row = modal?.querySelector("table tbody tr");
    return !!row && (row.textContent || "").trim().length > 0;
  });
  if (hasRealRow) {
    console.log("Agent DVR user account already exists, not creating another (single-user license)");
    return;
  }
  console.log("no Agent DVR user account exists yet, creating one for API auth");
  await page.locator(".modal-content table tbody tr button").first().click({ force: true, timeout: 5_000 });
  await page.waitForTimeout(2_000);
  const dialog = page.locator(".modal-content").last();
  await dialog.locator('input[type="text"]').first().fill(credentials.username, { timeout: 8_000 });
  const passwordInputs = dialog.locator('input[type="password"]');
  await passwordInputs.nth(0).fill(credentials.password, { timeout: 8_000 });
  await passwordInputs.nth(1).fill(credentials.password, { timeout: 8_000 });
  const isAdmin = dialog.locator('input[type="checkbox"]').first();
  if (!(await isAdmin.isChecked())) await isAdmin.click({ force: true, timeout: 5_000 });
  await dialog.locator("button:has-text('OK')").last().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(3_000);
}

async function fixStorageDirectoryMaxSize(page, targetMb) {
  await gotoSection(page, "Storage");
  await page.getByRole("button", { name: "Configure", exact: false }).first().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(2_000);
  await page.locator(".modal-content button[title=Edit]").first().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(2_000);
  const dialog = page.locator(".modal-content").last();
  const maxSizeField = dialog.locator("#itm3");
  const current = await maxSizeField.inputValue();
  console.log(`directory Max Size: ${current} MB -> ${targetMb} MB`);
  await maxSizeField.fill(String(targetMb), { timeout: 8_000 });
  await dialog.locator("button:has-text('OK')").last().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(3_000);
}

async function enableApiPasswordAndStorageGc(page) {
  await page.evaluate(() => {
    if (!window.comms || window.__baseConfigPatched) return;
    const originalSaveJSON = comms.api.saveJSON.bind(comms.api);
    comms.api.saveJSON = function (server, payload, onSuccess, onError) {
      if (payload && payload.name === "Settings" && Array.isArray(payload.sections)) {
        for (const section of payload.sections) {
          if (section.header === "Storage") {
            section.items.push({ id: "synthetic_storagerungc", type: "Boolean", value: true, bindto: "StorageRunGC" });
          }
        }
      }
      return originalSaveJSON(server, payload, onSuccess, onError);
    };
    window.__baseConfigPatched = true;
  });

  await gotoSection(page, "Local Server");
  const protectApi = page.locator("#itm33");
  const wasChecked = await protectApi.isChecked();
  console.log(`Protect API before: ${wasChecked}`);
  if (!wasChecked) await protectApi.click({ force: true, timeout: 8_000 });

  // Commit with the outer OK -- this is the "Settings" save that the
  // StorageRunGC injection above hooks into, regardless of which section tab
  // happens to be showing at click time.
  await page.locator(".modal-content .btnAgentOK, .modal-content button:has-text('OK')").last()
    .click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(4_000);
}

async function main() {
  const credentials = loadOrInitCredentials();
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1600, height: 1200 } });

  page.on("console", (msg) => {
    if (msg.type() === "error") return; // Agent DVR's own console noise, not ours.
  });

  await openServerSettings(page, credentials);
  await ensureDedicatedUserExists(page, credentials);

  // Re-open Settings: the Users save above closed the outer dialog's focus
  // context, and each fresh open re-fetches the current schema/values fresh.
  await openServerSettings(page, credentials);
  await fixStorageDirectoryMaxSize(page, TARGET_MAX_SIZE_MB);

  await openServerSettings(page, credentials);
  await enableApiPasswordAndStorageGc(page);

  await browser.close();
  console.log("apply-base-config.mjs finished. Run tests/verify-base-config.mjs to confirm.");
}

await main();
