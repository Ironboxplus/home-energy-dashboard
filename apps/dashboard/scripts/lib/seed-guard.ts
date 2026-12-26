import { resolve } from "node:path";

/**
 * scripts/seed-captured-cache.ts writes synthetic/demo rows into whatever
 * database DASHBOARD_DB_PATH resolves to. The dashboard's SQLite file is
 * the household's only long-term energy history -- there is no upstream to
 * re-derive it from -- so an accidental run against the production
 * database must be made impossible, not merely unlikely.
 *
 * Refuses to proceed unless the caller both (a) is not running with
 * NODE_ENV=production and (b) has explicitly opted in via
 * DASHBOARD_SEED_CONFIRM. Always prints the resolved database path first,
 * regardless of whether it goes on to refuse, so a human running the
 * command can see exactly what would have been written to before anything
 * happens.
 */
export const SEED_CONFIRM_ENV_VAR = "DASHBOARD_SEED_CONFIRM";
export const SEED_CONFIRM_VALUE = "seed-local-dev-db";

export function assertSeedableDatabase(databasePath: string, processEnv: Record<string, string | undefined>): void {
  const resolved = resolve(databasePath);
  process.stdout.write(`db:seed-capture target database: ${resolved}\n`);
  if (processEnv.NODE_ENV === "production") {
    throw new Error(
      `Refusing to run scripts/seed-captured-cache.ts against ${resolved}: NODE_ENV=production. ` +
        "This script writes synthetic demo rows and must never run against a production database.",
    );
  }
  if (processEnv[SEED_CONFIRM_ENV_VAR] !== SEED_CONFIRM_VALUE) {
    throw new Error(
      `Refusing to run scripts/seed-captured-cache.ts against ${resolved}: set ${SEED_CONFIRM_ENV_VAR}=${SEED_CONFIRM_VALUE} ` +
        "to confirm this is a disposable local/dev database, not production.",
    );
  }
}
