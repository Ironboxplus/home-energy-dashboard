import "server-only";
import { createHash, randomUUID } from "node:crypto";
import type { SqliteDatabase } from "@/server/db/connection";
import {
  weatherEventSchema,
  weatherPreferencesSchema,
  weatherRunSchema,
  type WeatherEvent,
  type WeatherPreferences,
  type WeatherRun,
} from "@/contracts/weather-intelligence";
import type { ModelScore } from "@/domain/weather-intelligence";

export class WeatherRepository {
  constructor(private readonly db: SqliteDatabase) {}
  saveRun(subject: string, run: WeatherRun): void {
    const payload = JSON.stringify(weatherRunSchema.parse(run));
    const id = createHash("sha256")
      .update(`${subject}:${run.source}:${run.model}:${run.fetched_at}`)
      .digest("hex");
    this.db
      .prepare(
        "INSERT OR IGNORE INTO weather_runs(id,subject_id,source,model,fetched_at,initialized_at,payload) VALUES(?,?,?,?,?,?,?)",
      )
      .run(
        id,
        subject,
        run.source,
        run.model,
        run.fetched_at,
        run.initialized_at,
        payload,
      );
  }
  cache<T>(key: string): { fetched_at: string; value: T } | null {
    const row = this.db
      .prepare("SELECT fetched_at,payload FROM weather_cache WHERE cache_key=?")
      .get(key) as { fetched_at: string; payload: string } | undefined;
    return row
      ? { fetched_at: row.fetched_at, value: JSON.parse(row.payload) as T }
      : null;
  }
  setCache(key: string, at: string, value: unknown): void {
    this.db
      .prepare(
        "INSERT INTO weather_cache(cache_key,fetched_at,payload) VALUES(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET fetched_at=excluded.fetched_at,payload=excluded.payload",
      )
      .run(key, at, JSON.stringify(value));
  }
  runs(subject: string, model?: string, limit = 2): WeatherRun[] {
    const rows = (
      model
        ? this.db
            .prepare(
              "SELECT payload FROM weather_runs WHERE subject_id=? AND model=? ORDER BY fetched_at DESC LIMIT ?",
            )
            .all(subject, model, limit)
        : this.db
            .prepare(
              "SELECT payload FROM weather_runs WHERE subject_id=? ORDER BY fetched_at DESC LIMIT ?",
            )
            .all(subject, limit)
    ) as { payload: string }[];
    return rows.map((row) => weatherRunSchema.parse(JSON.parse(row.payload)));
  }
  claim(job: string, now: Date, leaseMs = 120_000): string | null {
    const owner = randomUUID(),
      iso = now.toISOString();
    this.db
      .prepare("INSERT OR IGNORE INTO weather_jobs(job_key,due_at) VALUES(?,?)")
      .run(job, iso);
    const result = this.db
      .prepare(
        "UPDATE weather_jobs SET owner=?,lease_until=? WHERE job_key=? AND due_at<=? AND (lease_until IS NULL OR lease_until<=?)",
      )
      .run(
        owner,
        new Date(now.getTime() + leaseMs).toISOString(),
        job,
        iso,
        iso,
      );
    return result.changes ? owner : null;
  }
  finish(
    job: string,
    owner: string,
    now: Date,
    intervalSeconds: number,
    ok: boolean,
    errorCode:
      | "upstream_unavailable"
      | "request_budget_exhausted" = "upstream_unavailable",
  ): void {
    const row = this.db
      .prepare("SELECT failures FROM weather_jobs WHERE job_key=? AND owner=?")
      .get(job, owner) as { failures: number } | undefined;
    if (!row) return;
    const failures = ok ? 0 : row.failures + 1;
    const delay = ok
      ? intervalSeconds
      : Math.min(intervalSeconds, 60 * 2 ** Math.min(failures, 8));
    const next =
      errorCode === "request_budget_exhausted" && !ok
        ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
        : new Date(now.getTime() + delay * 1000);
    this.db
      .prepare(
        "UPDATE weather_jobs SET due_at=?,lease_until=NULL,owner=NULL,failures=?,last_ok_at=CASE WHEN ? THEN ? ELSE last_ok_at END,last_error=? WHERE job_key=? AND owner=?",
      )
      .run(
        next.toISOString(),
        failures,
        ok ? 1 : 0,
        now.toISOString(),
        ok ? null : errorCode,
        job,
        owner,
      );
  }
  reserveRequest(job: string, now: Date, monthlyLimit: number): boolean {
    return this.db.transaction(() => {
      const month = now.toISOString().slice(0, 7);
      // One shared monthly cap for all QWeather endpoints, including failed requests.
      const group = job.includes(":qweather:")
        ? job.slice(0, job.indexOf(":qweather:")) + ":qweather:%"
        : job;
      const row = this.db
        .prepare(
          "SELECT COALESCE(SUM(requests_count),0) AS n FROM weather_jobs WHERE job_key LIKE ? AND requests_month=?",
        )
        .get(group, month) as { n: number };
      if (row.n >= monthlyLimit) return false;
      this.db
        .prepare(
          "UPDATE weather_jobs SET requests_count=CASE WHEN requests_month=? THEN requests_count+1 ELSE 1 END,requests_month=? WHERE job_key=?",
        )
        .run(month, month, job);
      return true;
    })();
  }
  jobs(subject: string) {
    return this.db
      .prepare(
        "SELECT job_key AS job,due_at AS next_at,last_ok_at,failures,requests_count AS requests_month,last_error FROM weather_jobs WHERE job_key LIKE ? ORDER BY job_key",
      )
      .all(subject + ":%") as {
      job: string;
      next_at: string;
      last_ok_at: string | null;
      failures: number;
      requests_month: number;
      last_error: string | null;
    }[];
  }
  saveObservation(
    subject: string,
    source: string,
    validAt: string,
    retrievedAt: string,
    temperature: number | null,
    observedAt = validAt,
    precipitation: number | null = null,
  ): void {
    this.db
      .prepare(
        "INSERT INTO weather_observations(subject_id,source,valid_at,retrieved_at,observed_at,temperature_c,precipitation_mm) VALUES(?,?,?,?,?,?,?) ON CONFLICT(subject_id,source,valid_at) DO NOTHING",
      )
      .run(
        subject,
        source,
        validAt,
        retrievedAt,
        observedAt,
        temperature,
        precipitation,
      );
  }
  rainScores(subject: string, now: Date) {
    return this.db
      .prepare(
        `WITH candidates AS (
      SELECT r.model,o.valid_at,CASE WHEN o.precipitation_mm>0.1 THEN 1.0 ELSE 0.0 END AS actual,
      json_extract(h.value,'$.rain_probability')/100.0 AS prediction,r.fetched_at,
      CASE WHEN (julianday(o.valid_at)-julianday(r.fetched_at))*24<24 THEN 0 WHEN (julianday(o.valid_at)-julianday(r.fetched_at))*24<72 THEN 24 ELSE 72 END AS lead
      FROM weather_runs r JOIN json_each(r.payload,'$.hours') h JOIN weather_observations o
      ON r.subject_id=o.subject_id AND o.valid_at=json_extract(h.value,'$.time')
      WHERE r.subject_id=? AND julianday(r.fetched_at)<=julianday(o.valid_at,'-1 hour') AND r.fetched_at<o.observed_at AND o.valid_at<? AND o.valid_at>=? AND r.fetched_at>=?
      AND o.precipitation_mm IS NOT NULL AND json_extract(h.value,'$.rain_probability') IS NOT NULL
    ), ranked AS (SELECT *,ROW_NUMBER() OVER(PARTITION BY model,valid_at,lead ORDER BY fetched_at DESC) AS rank FROM candidates)
    SELECT model,lead AS lead_hours,COUNT(*) AS samples,AVG((prediction-actual)*(prediction-actual)) AS brier FROM ranked WHERE rank=1 GROUP BY model,lead`,
      )
      .all(
        subject,
        now.toISOString(),
        new Date(now.getTime() - 30 * 86400000).toISOString(),
        new Date(now.getTime() - 38 * 86400000).toISOString(),
      ) as {
      model: string;
      lead_hours: number;
      samples: number;
      brier: number;
    }[];
  }
  temperatureScores(subject: string, now: Date): ModelScore[] {
    // Select the last available forecast before each lead bucket's cutoff, never a later revision.
    const rows = this.db
      .prepare(
        `WITH candidates AS (
      SELECT r.model,o.valid_at,o.temperature_c AS actual,json_extract(h.value,'$.temperature_c') AS prediction,
        CASE WHEN (julianday(o.valid_at)-julianday(r.fetched_at))*24<24 THEN 0 WHEN (julianday(o.valid_at)-julianday(r.fetched_at))*24<72 THEN 24 ELSE 72 END AS lead,
        r.fetched_at
      FROM weather_runs r JOIN json_each(r.payload,'$.hours') h
      JOIN weather_observations o ON o.subject_id=r.subject_id AND o.valid_at=json_extract(h.value,'$.time')
      WHERE r.subject_id=? AND r.fetched_at<o.valid_at AND r.fetched_at<o.observed_at AND o.valid_at<? AND o.valid_at>=? AND r.fetched_at>=? AND o.temperature_c IS NOT NULL
      AND json_extract(h.value,'$.temperature_c') IS NOT NULL
    ), ranked AS (SELECT *,ROW_NUMBER() OVER(PARTITION BY model,valid_at,lead ORDER BY fetched_at DESC) AS rank FROM candidates)
    SELECT model,lead AS lead_hours,COUNT(*) AS samples,AVG(ABS(prediction-actual)) AS temperature_mae_c FROM ranked WHERE rank=1 GROUP BY model,lead`,
      )
      .all(
        subject,
        now.toISOString(),
        new Date(now.getTime() - 30 * 86400000).toISOString(),
        new Date(now.getTime() - 38 * 86400000).toISOString(),
      ) as Omit<ModelScore, "solar_mae_kwh">[];
    return rows.map((row) => ({ ...row, solar_mae_kwh: null }));
  }
  savedSolarRows(
    subject: string,
    today: string,
    measured: Map<string, number>,
  ) {
    const rows = this.db
      .prepare(
        `WITH predictions AS (
      SELECT json_extract(d.value,'$.date') AS date,json_extract(d.value,'$.predicted_kwh') AS predicted,
        ROW_NUMBER() OVER(PARTITION BY json_extract(d.value,'$.date') ORDER BY r.fetched_at DESC) AS rank
      FROM weather_runs r JOIN json_each(r.payload,'$.solar_days') d WHERE r.subject_id=? AND r.model='best_match'
      AND julianday(r.fetched_at)<julianday(json_extract(d.value,'$.date')||'T00:00:00','-8 hours')
      AND json_extract(d.value,'$.date')<? AND json_extract(d.value,'$.predicted_kwh') IS NOT NULL)
      SELECT date,predicted FROM predictions WHERE rank=1 ORDER BY date DESC LIMIT 30`,
      )
      .all(subject, today) as { date: string; predicted: number }[];
    return rows
      .flatMap((row) => {
        const actual = measured.get(row.date);
        return actual === undefined
          ? []
          : [{ date: row.date, predicted: row.predicted, actual }];
      })
      .reverse();
  }
  saveEvent(subject: string, event: Omit<WeatherEvent, "revision">): void {
    const previous = this.db
      .prepare(
        "SELECT payload,revision FROM weather_events WHERE id=? AND subject_id=?",
      )
      .get(event.id, subject) as
      | { payload: string; revision: number }
      | undefined;
    const old = previous
      ? weatherEventSchema.parse(JSON.parse(previous.payload))
      : null;
    const changed =
      !old ||
      old.title !== event.title ||
      old.detail !== event.detail ||
      old.severity !== event.severity;
    const revision = (previous?.revision ?? 0) + (changed ? 1 : 0);
    const value = {
      ...event,
      updated_at: changed ? event.updated_at : old!.updated_at,
      revision,
    };
    this.db
      .prepare(
        "INSERT INTO weather_events(id,subject_id,kind,created_at,updated_at,expires_at,payload,revision) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,expires_at=excluded.expires_at,payload=excluded.payload,revision=excluded.revision",
      )
      .run(
        value.id,
        subject,
        value.kind,
        event.updated_at,
        value.updated_at,
        value.expires_at,
        JSON.stringify(value),
        revision,
      );
  }
  expireEvent(id: string, now: Date): void {
    this.db
      .prepare("UPDATE weather_events SET expires_at=? WHERE id=?")
      .run(now.toISOString(), id);
  }
  events(subject: string, now: Date, deviceKey?: string): WeatherEvent[] {
    const rows = this.db
      .prepare(
        `SELECT e.payload FROM weather_events e LEFT JOIN weather_acknowledgments a ON e.id=a.event_id AND a.device_key=? WHERE e.subject_id=? AND e.expires_at>? AND (a.revision IS NULL OR a.revision<e.revision) ORDER BY e.updated_at DESC LIMIT 30`,
      )
      .all(deviceKey ?? "", subject, now.toISOString()) as {
      payload: string;
    }[];
    return rows.map((row) => weatherEventSchema.parse(JSON.parse(row.payload)));
  }
  acknowledge(key: string, id: string, revision: number, now: Date): boolean {
    const result = this.db
      .prepare(
        "INSERT INTO weather_acknowledgments(device_key,event_id,revision,acknowledged_at) SELECT ?,id,revision,? FROM weather_events WHERE id=? AND revision=? ON CONFLICT(device_key,event_id) DO UPDATE SET revision=excluded.revision,acknowledged_at=excluded.acknowledged_at",
      )
      .run(key, now.toISOString(), id, revision);
    return result.changes > 0;
  }
  preferences(key: string): WeatherPreferences {
    const row = this.db
      .prepare("SELECT payload FROM weather_preferences WHERE device_key=?")
      .get(key) as { payload: string } | undefined;
    return weatherPreferencesSchema.parse(row ? JSON.parse(row.payload) : {});
  }
  setPreferences(key: string, prefs: WeatherPreferences, now: Date): void {
    this.db
      .prepare(
        "INSERT INTO weather_preferences(device_key,payload,updated_at) VALUES(?,?,?) ON CONFLICT(device_key) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
      )
      .run(
        key,
        JSON.stringify(weatherPreferencesSchema.parse(prefs)),
        now.toISOString(),
      );
  }
  prune(now: Date): void {
    const cutoff = new Date(now.getTime() - 180 * 86400000).toISOString();
    this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM weather_runs WHERE fetched_at<?")
        .run(cutoff);
      this.db
        .prepare("DELETE FROM weather_observations WHERE valid_at<?")
        .run(cutoff);
      this.db
        .prepare("DELETE FROM weather_events WHERE expires_at<?")
        .run(cutoff);
    })();
  }
}
