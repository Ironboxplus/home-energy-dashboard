import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { assertSeedableDatabase, SEED_CONFIRM_ENV_VAR, SEED_CONFIRM_VALUE } from "../../scripts/lib/seed-guard";

// scripts/seed-captured-cache.ts writes synthetic/demo rows into whatever
// database DASHBOARD_DB_PATH points at, and the dashboard SQLite file is the
// household's only long-term energy history. These tests exercise the real
// guard function directly (no mocking: it is a pure function over real
// argument values) and then exercise the real script as a real child
// process to prove the guard actually refuses end-to-end -- the database
// file must never be created when it is not explicitly confirmed.

describe("assertSeedableDatabase", () => {
  it("prints the resolved database path before deciding anything", () => {
    const writes: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => { writes.push(String(chunk)); return true; }) as typeof process.stdout.write;
    try {
      expect(() => assertSeedableDatabase("./.data/example.db", { [SEED_CONFIRM_ENV_VAR]: SEED_CONFIRM_VALUE })).not.toThrow();
    } finally {
      process.stdout.write = originalWrite;
    }
    expect(writes.join("")).toContain(resolve("./.data/example.db"));
  });

  it("refuses when NODE_ENV is production, even with the opt-in var set", () => {
    expect(() =>
      assertSeedableDatabase("./.data/example.db", { NODE_ENV: "production", [SEED_CONFIRM_ENV_VAR]: SEED_CONFIRM_VALUE }),
    ).toThrow(/production/i);
  });

  it("refuses when the explicit opt-in var is absent", () => {
    expect(() => assertSeedableDatabase("./.data/example.db", {})).toThrow(new RegExp(SEED_CONFIRM_ENV_VAR));
  });

  it("refuses when the explicit opt-in var has the wrong value", () => {
    expect(() => assertSeedableDatabase("./.data/example.db", { [SEED_CONFIRM_ENV_VAR]: "yes" })).toThrow();
  });

  it("allows a confirmed non-production local database", () => {
    expect(() =>
      assertSeedableDatabase("./.data/example.db", { NODE_ENV: "development", [SEED_CONFIRM_ENV_VAR]: SEED_CONFIRM_VALUE }),
    ).not.toThrow();
  });
});

describe("scripts/seed-captured-cache.ts real process guard", () => {
  it("refuses to run and never creates the database file when the opt-in var is missing", async () => {
    const projectRoot = resolve(__dirname, "../..");
    const scratchDirectory = await mkdtemp(join(tmpdir(), "seed-guard-refuse-"));
    const targetDatabasePath = join(scratchDirectory, "would-be-production.db");
    try {
      const result = spawnSync(
        process.execPath,
        ["--conditions=react-server", "--import", "tsx", "scripts/seed-captured-cache.ts"],
        {
          cwd: projectRoot,
          encoding: "utf8",
          env: {
            ...process.env,
            DASHBOARD_DB_PATH: targetDatabasePath,
            DASHBOARD_MIGRATIONS_DIR: "migrations",
            DASHBOARD_ENTITY_MAP_PATH: "config/entity-map.example.json",
            DASHBOARD_PUBLIC_ORIGIN: "http://127.0.0.1:3100",
            DASHBOARD_SEED_CONFIRM: "",
          },
        },
      );
      expect(result.status).not.toBe(0);
      expect(result.stdout + result.stderr).toContain(resolve(targetDatabasePath));
      expect(result.stdout + result.stderr).toContain(SEED_CONFIRM_ENV_VAR);
      expect(existsSync(targetDatabasePath)).toBe(false);
    } finally {
      await rm(scratchDirectory, { recursive: true, force: true });
    }
  }, 30_000);
});
