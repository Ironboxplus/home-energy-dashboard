import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { getServerEnvironment } from "@/server/env";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";

process.loadEnvFile(".env.local");

async function main(): Promise<void> {
  const destination = process.argv[2];
  if (!destination) throw new Error("Usage: pnpm db:backup -- /backups/home-energy-YYYYMMDD.db");
  const environment = getServerEnvironment();
  const destinationPath = resolve(destination);
  await mkdir(dirname(destinationPath), { recursive: true });
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    await database.backup(destinationPath);
    process.stdout.write(`Consistent SQLite Backup API snapshot written to ${destinationPath}\n`);
  } finally {
    database.close();
  }
}

void main();
