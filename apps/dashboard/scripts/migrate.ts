import { getServerEnvironment } from "@/server/env";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";

const environment = getServerEnvironment();
const database = createDatabase(environment.DASHBOARD_DB_PATH);
try {
  migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
  process.stdout.write("SQLite migrations applied.\n");
} finally {
  database.close();
}
