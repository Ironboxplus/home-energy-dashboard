import "server-only";

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SqliteDatabase } from "@/server/db/connection";

export function migrateDatabase(database: SqliteDatabase, migrationsDirectory: string): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);
  const applied = new Set(
    (database.prepare("SELECT filename FROM schema_migrations").all() as Array<{ filename: string }>).map((row) => row.filename),
  );
  const migrations = readdirSync(migrationsDirectory)
    .filter((file) => /^\d{4}_.+\.sql$/.test(file))
    .sort();

  const apply = database.transaction((filename: string, sql: string) => {
    // database.transaction() wraps this whole function in BEGIN/COMMIT: if
    // database.exec(sql) throws partway through a multi-statement migration
    // file, SQLite's transactional DDL rolls the entire file back (nothing is
    // left half-applied), and the same is true if the process is killed before
    // COMMIT. The one case this cannot protect against is schema drift applied
    // outside this function entirely (e.g. someone ran a migration's raw SQL by
    // hand without recording it here) — in that case the ALTER/CREATE below
    // fails against a table that already has the change, and we rethrow with
    // the filename attached so that failure is diagnosable instead of a bare
    // SQLite error with no indication of which migration or why.
    try {
      database.exec(sql);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Migration ${filename} failed to apply (${reason}). schema_migrations has no row for this file, ` +
          "but the error above may mean its schema change is already present (drift applied outside migrateDatabase). " +
          "Verify the database's actual schema before resolving; do not re-run blindly.",
      );
    }
    database.prepare("INSERT INTO schema_migrations (filename, applied_at) VALUES (?, ?)")
      .run(filename, new Date().toISOString());
  });

  for (const filename of migrations) {
    if (!applied.has(filename)) {
      apply(filename, readFileSync(join(migrationsDirectory, filename), "utf8"));
    }
  }
  // A response-tail refresh is intentionally not a job queue. If Node is stopped
  // mid-refresh, the next process records that it was interrupted before serving data.
  database.prepare("UPDATE sync_runs SET status = 'draining', finished_at = ? WHERE status = 'running'")
    .run(new Date().toISOString());
}
