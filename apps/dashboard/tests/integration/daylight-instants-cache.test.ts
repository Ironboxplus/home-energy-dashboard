import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { SolarForecastRepository } from "@/server/db/repositories/solar-forecast-repository";
import { readTodayDaylightInstants } from "@/server/services/get-solar-forecast";

// PLAN_UI_FIX_5 §4, corrected during acceptance: readTodayDaylightInstants
// runs in the root layout, ahead of every route in the app, so an
// unconditional open-database-and-migrate on every call was the wrong
// blast radius for something that only changes once a day. These tests
// exercise the module-scope cache directly (real SQLite, no mocking of the
// function under test) rather than the sunrise/sunset math, which already
// has full coverage in tests/domain/daylight.test.ts.

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };

afterEach(async () => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

const SUBJECT_ID = "home-main";

async function configureRealStorage(): Promise<{ directory: string; dbPath: string }> {
  const directory = await mkdtemp(join(tmpdir(), "home-energy-daylight-cache-"));
  temporaryDirectories.push(directory);
  const dbPath = join(directory, "energy.db");
  // Obviously-synthetic placeholder coordinates -- this fixture never reads
  // the household's real solar-config.local.json (see only-the-token-is-
  // secret's sibling rule: raw coordinates don't belong in test fixtures
  // either).
  const solarConfigPath = join(directory, "solar-config.json");
  await writeFile(solarConfigPath, JSON.stringify({
    subject_id: SUBJECT_ID,
    location: { latitude: 0, longitude: 0, timezone: "Asia/Shanghai" },
    panel: { tilt: 10, azimuth: 0 },
  }));
  process.env.DASHBOARD_DB_PATH = dbPath;
  process.env.DASHBOARD_MIGRATIONS_DIR = resolve(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_SOLAR_CONFIG_PATH = solarConfigPath;
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
  process.env.DASHBOARD_RELEASE_ID = "daylight-cache-test";
  return { directory, dbPath };
}

function seedForecastDay(dbPath: string, date: string, sunrise: string, sunset: string): void {
  const database = createDatabase(dbPath);
  try {
    migrateDatabase(database, process.env.DASHBOARD_MIGRATIONS_DIR!);
    new SolarForecastRepository(database).replaceDaily([{
      subjectId: SUBJECT_ID, date, ghiKwhM2: null, hoursCounted: 0, cloudCoverAvg: null, radiationSumMj: null,
      sunshineDurationS: null, daylightDurationS: null, sunrise, sunset,
      weatherCode: null, temperatureMaxC: null, temperatureMinC: null, precipitationSumMm: null,
      precipitationProbabilityMaxPct: null, windSpeedMaxKmh: null, windGustsMaxKmh: null,
      windDirectionDominantDeg: null, uvIndexMax: null, fetchedAt: "2026-09-01T00:00:00.000Z",
    }]);
  } finally {
    database.close();
  }
}

describe("readTodayDaylightInstants: module-scope per-day cache (PLAN_UI_FIX_5 §4, corrected)", () => {
  it("caches a real result for the rest of the Shanghai day, never touching the database again", async () => {
    const { directory, dbPath } = await configureRealStorage();
    seedForecastDay(dbPath, "2026-09-10", "2026-09-10T05:52", "2026-09-10T18:40");

    const first = readTodayDaylightInstants(new Date("2026-09-10T01:00:00.000Z")); // 2026-09-10T09:00 Shanghai
    expect(first).toEqual({ sunriseIso: "2026-09-09T21:52:00.000Z", sunsetIso: "2026-09-10T10:40:00.000Z" });

    // Delete the entire database directory -- a real second open/migrate
    // would now throw. If the cache is honoured, this call never attempts
    // one and still returns the same, already-known-correct instants.
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);

    const second = readTodayDaylightInstants(new Date("2026-09-10T10:00:00.000Z")); // same Shanghai day, later
    expect(second).toEqual(first);
  });

  it("does not cache a miss, so a forecast row fetched later the same day becomes visible immediately", async () => {
    const { dbPath } = await configureRealStorage();
    // No forecast row for this date yet -- the household's dashboard is
    // opened before that day's Open-Meteo fetch has landed.
    const beforeFetch = readTodayDaylightInstants(new Date("2026-09-11T00:00:00.000Z")); // 2026-09-11T08:00 Shanghai
    expect(beforeFetch).toEqual({ sunriseIso: null, sunsetIso: null });

    seedForecastDay(dbPath, "2026-09-11", "2026-09-11T05:53", "2026-09-11T18:39");

    const afterFetch = readTodayDaylightInstants(new Date("2026-09-11T04:00:00.000Z")); // same Shanghai day
    expect(afterFetch).toEqual({ sunriseIso: "2026-09-10T21:53:00.000Z", sunsetIso: "2026-09-11T10:39:00.000Z" });
  });

  it("re-reads once the Shanghai calendar date rolls over, rather than reusing a stale cached day", async () => {
    const { dbPath } = await configureRealStorage();
    seedForecastDay(dbPath, "2026-09-12", "2026-09-12T05:54", "2026-09-12T18:38");
    seedForecastDay(dbPath, "2026-09-13", "2026-09-13T05:55", "2026-09-13T18:37");

    const day1 = readTodayDaylightInstants(new Date("2026-09-12T02:00:00.000Z")); // 2026-09-12T10:00 Shanghai
    expect(day1.sunriseIso).toBe("2026-09-11T21:54:00.000Z");

    const day2 = readTodayDaylightInstants(new Date("2026-09-12T18:00:00.000Z")); // 2026-09-13T02:00 Shanghai
    expect(day2.sunriseIso).toBe("2026-09-12T21:55:00.000Z");
    expect(day2.sunriseIso).not.toBe(day1.sunriseIso);
  });
});
