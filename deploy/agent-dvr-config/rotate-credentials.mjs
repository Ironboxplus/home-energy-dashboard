#!/usr/bin/env node
// Emergency credential rotation for the Agent DVR `dashboard-api` user.
//
// ============================================================================
// DO NOT RUN THIS WITHOUT EXPLICIT USER APPROVAL, EVERY TIME.
// ============================================================================
// User instruction (2026-09-08, after this exact script was run twice
// unilaterally in one day): finding a credential that may have leaked into a
// log/output/transcript is NOT, by itself, authorization to rotate it. This
// is the credential the USER is actively using to reach their own Agent DVR
// web UI. Rotating it without asking can lock THEM out of their own system --
// they go to open the web UI, can't get in, and have to come ask "what's the
// username/password now". That happened twice in one day from this script.
//
// The correct response to a suspected leak is: STOP. Report to the user (or
// whoever you're reporting to) exactly what leaked, where it went (which
// file/log/transcript), whether that destination is tracked/persisted
// anywhere, and the blast radius if you've checked it. Then WAIT for the
// user to decide whether to rotate. Do not call this script preemptively "to
// be safe" -- that instinct is exactly what caused the repeat incident.
// Note also: reading a credential's VALUE (e.g. to use it for an
// authenticated API call) is NOT itself an incident -- the user has said
// implicit use is fine. Only printing/logging/persisting the value where it
// wasn't before is. Don't treat a plain read as a leak that needs reporting,
// let alone rotating.
//
// This same principle generalizes to ANY remediation that affects the
// user's own availability -- deleting a device, changing a port, stopping a
// service, changing a password. Ask first.
//
// WHY THIS SCRIPT EXISTS AT ALL
// -----------------------------
// Kept as a ready-to-go tool for the moment the user DOES decide to rotate
// (after being told about a leak) -- not for an agent to reach for on its
// own judgment. An agent working PLAN_CAMERA.md's motion-detection
// investigation (2026-09-08) read
// apps/dashboard/.local-secrets/agentdvr-api-credentials.json directly with
// a file-read tool instead of only ever passing its *path* to a script --
// putting the password in plaintext into that agent's own transcript. That
// incident (and an earlier, differently-caused one -- a redaction-shape miss
// during a saveJSON capture, see README.md's "Incident" sections) both led
// to this script being run without asking. Both times, in hindsight, should
// have been a report-and-wait, not a rotate-on-sight.
//
// What this script does, IF AND ONLY IF the user has approved rotation:
//   1. Logs in with the CURRENT (approved-for-rotation) credential.
//   2. Edits the existing single Agent DVR user account's password (Agent
//      DVR's free tier allows exactly one local user -- see
//      apply-base-config.mjs's ensureDedicatedUserExists) to a freshly
//      generated random value.
//   3. Overwrites the credentials file with the new password.
//   4. Verifies over real HTTP: the OLD password now gets 401, the NEW one
//      gets 200.
//
// Never prints the old or new password anywhere.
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

function basicAuthHeader(username, password) {
  return "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
}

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

async function openServerSettings(page, credentials) {
  await dismissBootDialogs(page);
  await loginIfPrompted(page, credentials);
  await page.locator(".screenServerMenu").first().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(2_500);
  await page.getByText("Settings", { exact: true }).first().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(5_000);
}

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

async function rotatePassword(page, username, newPassword) {
  await gotoSection(page, "Users");
  // The existing single-user row's first button is the "Edit" (btn-info)
  // action; the second is "Delete" (btn-danger) -- confirmed by structural
  // probe (title/aria-label are both null on this build, so button order +
  // class is the only reliable selector).
  await page.locator(".modal-content table tbody tr").first().locator("button.btn-info").first()
    .click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(2_000);
  const dialog = page.locator(".modal-content").last();
  // Username unchanged -- only rotating the password.
  const usernameField = dialog.locator('input[type="text"]').first();
  const currentUsername = await usernameField.inputValue();
  if (currentUsername !== username) {
    throw new Error(`Edit dialog opened for unexpected user (expected "${username}")`);
  }
  const passwordInputs = dialog.locator('input[type="password"]');
  await passwordInputs.nth(0).fill(newPassword, { timeout: 8_000 });
  await passwordInputs.nth(1).fill(newPassword, { timeout: 8_000 });
  await dialog.locator("button:has-text('OK')").last().click({ force: true, timeout: 8_000 });
  await page.waitForTimeout(3_000);
}

async function main() {
  // Enforced, not just documented: this script refuses to run at all unless
  // the caller explicitly asserts the user has already approved rotating
  // THIS credential. Set after asking the user, never set preemptively "to
  // be safe" -- see the file header for why that instinct caused a repeat
  // incident. This flag is deliberately not a generic "--yes"; it names the
  // specific thing being confirmed so it can't be muscle-memoried past.
  if (process.env.AGENT_DVR_USER_APPROVED_ROTATION !== "yes") {
    throw new Error(
      "Refusing to rotate: set AGENT_DVR_USER_APPROVED_ROTATION=yes only after the " +
      "user has explicitly approved rotating this specific credential. Finding a " +
      "possible leak is not approval -- report it and wait. See this file's header.",
    );
  }
  if (!fs.existsSync(CRED_PATH)) {
    throw new Error(`No credentials file at ${CRED_PATH} -- nothing to rotate`);
  }
  const oldCredentials = JSON.parse(fs.readFileSync(CRED_PATH, "utf8"));
  const newPassword = crypto.randomBytes(24).toString("base64url");

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1600, height: 1200 } });

  await openServerSettings(page, oldCredentials);
  await rotatePassword(page, oldCredentials.username, newPassword);
  await browser.close();

  fs.writeFileSync(
    CRED_PATH,
    JSON.stringify({ username: oldCredentials.username, password: newPassword }, null, 2) + "\n",
    { mode: 0o600 },
  );
  console.log(`rotated Agent DVR credentials for user "${oldCredentials.username}" at ${CRED_PATH} (password not printed)`);

  // Real HTTP verification: old value now rejected, new value works.
  const oldAuth = await fetch(`${BASE}/command.cgi?cmd=getStatus`, {
    headers: { Authorization: basicAuthHeader(oldCredentials.username, oldCredentials.password) },
  });
  console.log(`${oldAuth.status === 401 ? "PASS" : "FAIL"}  old password now rejected (401): got ${oldAuth.status}`);

  const newAuth = await fetch(`${BASE}/command.cgi?cmd=getStatus`, {
    headers: { Authorization: basicAuthHeader(oldCredentials.username, newPassword) },
  });
  console.log(`${newAuth.status === 200 ? "PASS" : "FAIL"}  new password accepted (200): got ${newAuth.status}`);

  if (oldAuth.status !== 401 || newAuth.status !== 200) {
    process.exit(1);
  }
}

await main();
