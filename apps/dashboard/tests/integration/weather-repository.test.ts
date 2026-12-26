import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { createDatabase, type SqliteDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { WeatherRepository } from "@/server/db/repositories/weather-repository";
import type { WeatherRun } from "@/contracts/weather-intelligence";
let db: SqliteDatabase, repo: WeatherRepository;
const now = new Date("2026-10-12T12:00:00.000Z");
const run = (fetched: string, temp: number): WeatherRun => ({
  source: "test",
  model: "best_match",
  fetched_at: fetched,
  initialized_at: null,
  solar_days: [{ date: "2026-10-12", predicted_kwh: temp }],
  hours: [
    {
      time: "2026-10-12T10:00:00.000Z",
      temperature_c: temp,
      rain_mm: 0,
      rain_probability: 50,
      wind_kmh: null,
      humidity_pct: null,
      visibility_m: null,
      cloud_pct: null,
      ghi_wm2: null,
      gti_wm2: null,
    },
  ],
});
beforeEach(() => {
  db = createDatabase(":memory:");
  migrateDatabase(db, resolve("migrations"));
  repo = new WeatherRepository(db);
});
afterEach(() => db.close());
describe("weather archive and worker persistence", () => {
  it("removes retired activity preferences during upgrade while retaining reminder settings", () => {
    db.prepare(
      "INSERT INTO weather_preferences(device_key,payload,updated_at) VALUES(?,?,?)",
    ).run(
      "older-device",
      JSON.stringify({
        reminders: false,
        quiet_start: 21,
        quiet_end: 8,
        outdoor_min_c: 10,
        outdoor_max_c: 30,
        max_rain_probability: 30,
        max_wind_kmh: 25,
      }),
      now.toISOString(),
    );
    db.prepare("DELETE FROM schema_migrations WHERE filename=?").run(
      "0017_remove_weather_activity_preferences.sql",
    );
    migrateDatabase(db, resolve("migrations"));
    expect(repo.preferences("older-device")).toEqual({
      reminders: false,
      quiet_start: 21,
      quiet_end: 8,
    });
    const first = db
      .prepare("SELECT payload FROM weather_preferences WHERE device_key=?")
      .get("older-device");
    db.exec(
      readFileSync(
        resolve("migrations/0017_remove_weather_activity_preferences.sql"),
        "utf8",
      ),
    );
    expect(
      db
        .prepare("SELECT payload FROM weather_preferences WHERE device_key=?")
        .get("older-device"),
    ).toEqual(first);
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
  });
  it("retains earlier forecasts and excludes post-observation revisions from scoring", () => {
    repo.saveRun("home", run("2026-10-11T00:00:00.000Z", 15));
    repo.saveRun("home", run("2026-10-12T09:00:00.000Z", 19));
    repo.saveRun("home", run("2026-10-12T11:00:00.000Z", 20));
    repo.saveObservation(
      "home",
      "station",
      "2026-10-12T10:00:00.000Z",
      now.toISOString(),
      20,
      undefined,
      1,
    );
    expect(repo.runs("home", "best_match", 10)).toHaveLength(3);
    const scores = repo.temperatureScores("home", now);
    expect(scores.find((s) => s.lead_hours === 0)!.temperature_mae_c).toBe(1);
    expect(scores.find((s) => s.lead_hours === 24)!.temperature_mae_c).toBe(5);
    expect(repo.rainScores("home", now)[0]!.brier).toBe(0.25);
    expect(
      repo.savedSolarRows("home", "2026-10-13", new Map([["2026-10-12", 12]])),
    ).toEqual([{ date: "2026-10-12", predicted: 15, actual: 12 }]);
  });
  it("only one worker claims a due job and a crashed worker can be replaced after its lease expires", () => {
    const key = "home:gfs",
      owner = repo.claim(key, now, 1000)!;
    expect(owner).toBeTruthy();
    expect(repo.claim(key, now)).toBeNull();
    const successor = repo.claim(key, new Date(now.getTime() + 1001))!;
    expect(successor).not.toBe(owner);
    repo.finish(key, owner, now, 3600, true);
    expect(repo.claim(key, now)).toBeNull();
    repo.finish(key, successor, now, 3600, false);
    expect(repo.jobs("home")[0]!.failures).toBe(1);
    expect(repo.claim(key, new Date(now.getTime() + 60_000))).toBeNull();
    expect(repo.claim(key, new Date(now.getTime() + 120_001))).toBeTruthy();
  });
  it("shares the QWeather monthly budget across endpoints and counts failed attempts", () => {
    for (const name of ["nowcast", "warnings", "observation"]) {
      const key = "home:qweather:" + name;
      repo.claim(key, now);
      expect(repo.reserveRequest(key, now, 2)).toBe(name !== "observation");
    }
    expect(
      repo.reserveRequest(
        "home:qweather:observation",
        new Date("2026-11-01T00:00:00Z"),
        2,
      ),
    ).toBe(true);
  });
  it("acknowledges only the current event revision and shows changed warnings again", () => {
    const event = {
      id: "e",
      kind: "official" as const,
      title: "weather warning",
      detail: "wind",
      expires_at: "2026-10-13T00:00:00.000Z",
      updated_at: now.toISOString(),
      effective_at: null,
      sender: "station",
      severity: "warning" as const,
      attribution: [],
    };
    repo.saveEvent("home", event);
    expect(repo.acknowledge("device", "e", 1, now)).toBe(true);
    expect(repo.events("home", now, "device")).toEqual([]);
    repo.saveEvent("home", event);
    expect(repo.events("home", now, "device")).toEqual([]);
    repo.saveEvent("home", { ...event, detail: "stronger wind" });
    expect(repo.events("home", now, "device")[0]!.revision).toBe(2);
    expect(repo.acknowledge("device", "e", 1, now)).toBe(false);
    repo.expireEvent("e", now);
    expect(repo.events("home", now)).toEqual([]);
  });
});
