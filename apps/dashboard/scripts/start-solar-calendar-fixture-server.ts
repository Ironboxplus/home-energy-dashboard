// Starts a second, fully isolated `next start` process for
// tests/e2e/solar-calendar-missing.spec.ts, which cannot run against the
// shared e2e database every other spec in tests/e2e/ uses. That spec needs
// two rows that predate migration 0005 seeded, then migrated forward so
// 0005 retires them for real (see scripts/seed-solar-calendar-e2e-fixture.ts's
// own comment) -- seeding that into the shared database
// (.env.local's DASHBOARD_DB_PATH) would corrupt the fixture every other
// spec in the directory depends on. Hence its own database, and its own
// server process to serve it from, entirely separate from start:local-e2e.
//
// Same "derive, don't duplicate" shape as scripts/start-local-e2e.ts (see
// that file for the full reasoning on why PORT can't come from a .env file):
// SOLAR_CALENDAR_FIXTURE_BASE_URL is the one knob here, and it's the same
// variable tests/e2e/solar-calendar-missing.spec.ts:15 itself reads for its
// baseURL (both default to the same http://127.0.0.1:3101) -- this script
// derives the bind port and DASHBOARD_PUBLIC_ORIGIN from it rather than
// hardcoding 3101 a second place a human has to keep in sync.
//
// Local/e2e only, same as start-local-e2e.ts. Not wired into "start" or any
// shared/production script, and does not touch start-local-e2e.ts or its
// server -- the two are meant to run side by side on different ports.
import { existsSync, rmSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";

if (!existsSync(".env.local")) {
  throw new Error(
    "start-solar-calendar-fixture-server: .env.local does not exist. This script inherits every " +
      "other setting (migrations dir, entity map, HA config) from it and only overrides " +
      "DASHBOARD_DB_PATH/DASHBOARD_PUBLIC_ORIGIN.",
  );
}

const origin = process.env.SOLAR_CALENDAR_FIXTURE_BASE_URL ?? "http://127.0.0.1:3101";
const url = new URL(origin);
const port = url.port || (url.protocol === "https:" ? "443" : "80");

// A dedicated file, sibling to (never the same as) the shared e2e database,
// named for what it holds rather than reusing DASHBOARD_DB_PATH's own value.
const dbPath = process.env.SOLAR_CALENDAR_FIXTURE_DB_PATH ?? ".data/e2e-solar-calendar-missing.db";

// The fixture env every child process below runs under: everything else
// (migrations dir, entity map, HA_*) still comes from .env.local via each
// child's own process.loadEnvFile(".env.local") call -- Node's own env-file
// loading leaves variables already present in the environment alone, so
// these two overrides survive that.
const fixtureEnv = { ...process.env, DASHBOARD_DB_PATH: dbPath, DASHBOARD_PUBLIC_ORIGIN: origin };

// The seed script's own legacy-row insert (scripts/seed-solar-calendar-e2e-fixture.ts)
// is a plain INSERT against energy_daily's UNIQUE (source, subject_id, date, metric),
// not an upsert -- re-seeding an existing file throws a real constraint violation
// on the second run. Deleting first (plus WAL/SHM sidecars real SQLite in WAL mode
// creates alongside the main file) is what actually makes this script repeatable,
// matching the seed script's own description of the file as "dedicated, disposable."
for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });

process.stdout.write(`start-solar-calendar-fixture-server: seeding ${dbPath} (isolated from the shared e2e database) ...\n`);

// Same invocation `pnpm db:seed-solar-calendar-e2e` uses against the shared
// database (package.json); --conditions=react-server is required because
// that script imports real "server-only" modules (@/server/db/connection,
// @/server/env) directly, unlike this launcher.
const seed = spawnSync("node --conditions=react-server --import tsx scripts/seed-solar-calendar-e2e-fixture.ts", {
  stdio: "inherit",
  shell: true,
  env: fixtureEnv,
});
if (seed.status !== 0) {
  throw new Error(`start-solar-calendar-fixture-server: seeding ${dbPath} failed (exit code ${seed.status}).`);
}

process.stdout.write(`start-solar-calendar-fixture-server: DASHBOARD_PUBLIC_ORIGIN=${origin} -> binding a dedicated next start to port ${port}\n`);

// Same single-command-string-with-shell:true reasoning as start-local-e2e.ts:
// `port` is parsed out of a trusted local value (an env var this script
// itself defaults, or .env.local indirectly), never untrusted input.
const server = spawn(`npx next start -p ${port}`, { stdio: "inherit", shell: true, env: fixtureEnv });
server.on("exit", (code) => process.exit(code ?? 1));
