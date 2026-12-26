import Database from "better-sqlite3";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

async function main(): Promise<void> {
  const backup = process.argv[2];
  if (!backup) throw new Error("Usage: pnpm db:restore-smoke -- /backups/home-energy-YYYYMMDD.db");
  const backupPath = resolve(backup);
  await access(backupPath);
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "home-energy-restore-"));
  try {
    const restored = new Database(backupPath, { readonly: true, fileMustExist: true });
    const integrity = restored.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") throw new Error(`SQLite integrity check failed: ${integrity}`);
    const migrations = restored.prepare("SELECT count(*) AS count FROM schema_migrations").get() as { count: number };
    const energyRows = restored.prepare("SELECT count(*) AS count FROM energy_daily").get() as { count: number };
    restored.close();
    process.stdout.write(`Restore smoke passed: ${migrations.count} migrations, ${energyRows.count} energy daily rows.\n`);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

void main();
