import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";

/**
 * tests/e2e/dashboard.spec.ts, tests/e2e/solar-forecast.spec.ts and
 * tests/e2e/ui-production.spec.ts all load "/" against the real production
 * server, unstubbed -- which means the home card's camera snapshot <img>
 * (camera-snapshot-cover.tsx) really does hit GET /api/v1/camera/snapshot,
 * guarded by requireCameraAccess (server/http/camera-access.ts). A fresh
 * browser context carries no home_camera_session cookie at all, so that
 * request 401s before ever reaching the "is Agent DVR reachable" check --
 * not the same "real LAN device, not guaranteed reachable" 503 those three
 * specs' own CAMERA_SNAPSHOT_NOISE regex already tolerates. See
 * scripts/seed-e2e-camera-session.ts's own comment for why the fix is here
 * (a realistic already-approved viewer) rather than widening that regex to
 * also swallow 401 -- an unapproved-device 401 is real signal these specs
 * are not about, and laundering it into permanent noise would hide a real
 * regression in the access check itself.
 *
 * Reads the raw session token scripts/seed-e2e-camera-session.ts minted and
 * sets it as this browser context's own cookie before navigation -- the
 * same shape a real returning household member's browser is in (they typed
 * the password once, weeks ago, and the cookie has sat in their browser
 * ever since), not a stub of the access check itself. Everything downstream
 * of this cookie -- device-access.ts's real HMAC lookup, real expiry check
 * -- still runs for real.
 */
const SESSION_FIXTURE_PATH = process.env.CAMERA_E2E_SESSION_FILE ?? ".local-secrets/e2e-camera-session.json";
const SESSION_COOKIE_NAME = "home_camera_session";

export async function applyApprovedCameraSession(page: Page): Promise<void> {
  let token: string;
  try {
    const raw = readFileSync(SESSION_FIXTURE_PATH, "utf8");
    token = (JSON.parse(raw) as { token: string }).token;
  } catch (error) {
    throw new Error(
      `applyApprovedCameraSession: could not read ${SESSION_FIXTURE_PATH} (run "pnpm db:seed-camera-session" first, ` +
        "against the same DASHBOARD_DB_PATH the e2e server serves): " +
        String(error),
    );
  }
  // domain/path rather than a url: every spec that calls this runs against
  // 127.0.0.1 (playwright.config.ts's baseURL, or PLAYWRIGHT_BASE_URL when a
  // test build runs on a throwaway port) -- matching by domain covers either
  // port with one fixture, the same way the rest of this suite's own
  // baseURL convention already does.
  await page.context().addCookies([
    { name: SESSION_COOKIE_NAME, value: token, domain: new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3100").hostname, path: "/", httpOnly: true, sameSite: "Lax" },
  ]);
}
