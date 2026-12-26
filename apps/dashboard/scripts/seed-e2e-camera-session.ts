import process from "node:process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
process.loadEnvFile(".env.local");

import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { DeviceAccessRepository } from "@/server/db/repositories/device-access-repository";
import { getServerEnvironment, readDashboardSessionSecret } from "@/server/env";
import { assertSeedableDatabase } from "./lib/seed-guard";

// tests/e2e/dashboard.spec.ts, tests/e2e/solar-forecast.spec.ts and
// tests/e2e/ui-production.spec.ts all load "/" against the real production
// server (no route stubbing, unlike tests/e2e/camera-live-preview.spec.ts),
// which renders the home card's camera snapshot <img>
// (camera-snapshot-cover.tsx -> GET /api/v1/camera/snapshot). That route's
// requireCameraAccess guard (server/http/camera-access.ts) 401s any request
// with no proven credential, before it ever reaches the "is Agent DVR
// configured/reachable" check -- so on a viewer nobody has ever approved,
// this is not the ORIGINAL "real LAN device, not guaranteed reachable"
// 503 those three specs' CAMERA_SNAPSHOT_NOISE regex already tolerates.
// It is a different, real signal (access denied) that must not be silently
// added to that same noise filter -- see PLAN_GO2RTC.md's "阶段三验收总跑"
// section for the fuller argument against loosening that regex instead.
//
// The fixture-level fix a real household already has: a device that has
// ever completed the password flow once (device-access.ts's `hasPasswordSession`
// branch) is let through unconditionally, independent of the per-device
// approval list. This script mints exactly that -- a real password-session
// row via the same DeviceAccessRepository the login route itself uses, no
// synthetic bypass -- and writes the one-time-visible raw token to a local,
// gitignored file. tests/support/camera-approved-session.ts reads it back
// and sets it as this browser context's own session cookie before
// navigating, which is the same "approved device revisits the site" shape a
// real returning household member's browser is in, not a stub.
//
// Requires DASHBOARD_SESSION_SECRET_FILE to already be configured in
// .env.local (see that file's own comment) -- without a session secret,
// device-access.ts's withRepository treats every request as unconfigured
// and refuses everyone by design (its own doc comment: "unconfigured" must
// mean "refuse-everyone", never "no checking"), so there is nothing this
// script could seed around that.
//
// Safe to re-run: createPasswordSession only ever inserts a new row (no
// rotation, by this repository's own design -- see its file header), so
// running this again after a DB rebuild just mints a fresh token and
// overwrites the fixture file with it. Older rows this leaves behind are
// harmless orphans in a disposable local dev database.
const SESSION_FIXTURE_PATH = ".local-secrets/e2e-camera-session.json";

const environment = getServerEnvironment();
assertSeedableDatabase(environment.DASHBOARD_DB_PATH, process.env);
const secret = readDashboardSessionSecret(environment);
if (!secret) {
  throw new Error(
    "scripts/seed-e2e-camera-session.ts: DASHBOARD_SESSION_SECRET_FILE is not configured (or its file is empty). " +
      "Set it in .env.local -- e.g. DASHBOARD_SESSION_SECRET_FILE=.local-secrets/dashboard-session-secret.local.txt " +
      "-- pointing at a real (local-only, gitignored) secret file, then re-run this script.",
  );
}

const database = createDatabase(environment.DASHBOARD_DB_PATH);
try {
  migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
  const repository = new DeviceAccessRepository(database, secret);
  const issued = repository.createPasswordSession("E2E 固定摄像头会话（scripts/seed-e2e-camera-session.ts）", new Date());
  mkdirSync(dirname(SESSION_FIXTURE_PATH), { recursive: true });
  writeFileSync(SESSION_FIXTURE_PATH, `${JSON.stringify({ token: issued.token, expiresAt: issued.expiresAt }, null, 2)}\n`, "utf8");
  process.stdout.write(`Minted a password-session credential (expires ${issued.expiresAt}) and wrote it to ${SESSION_FIXTURE_PATH}.\n`);
} finally {
  database.close();
}
