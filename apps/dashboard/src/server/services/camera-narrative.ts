import "server-only";

import {
  cameraDailyNarrativeSchema,
  cameraEventNarrativeSchema,
  cameraNarrativeLiveStatusSchema,
  type CameraDailyNarrative,
  type CameraEventNarrative,
  type CameraNarrativeLiveStatus,
} from "@/contracts/camera-narrative";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { CameraNarrativeRepository } from "@/server/db/repositories/camera-narrative-repository";
import { getServerEnvironment } from "@/server/env";

/**
 * The dashboard's own side of the narrative pipeline boundary (PLAN_CAMERA.md
 * §5.6/§5.7): opens/migrates/closes its own short-lived connection per call,
 * same pattern as server/services/get-solar-forecast.ts -- this is a
 * low-frequency, request-driven read/write, not a hot path shared across
 * requests.
 */
export function ingestCameraEventNarrative(narrative: CameraEventNarrative): void {
  const parsed = cameraEventNarrativeSchema.parse(narrative);
  const environment = getServerEnvironment();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    new CameraNarrativeRepository(database).upsertEvent({
      objectId: parsed.object_id, eventStart: parsed.event_start, eventEnd: parsed.event_end,
      summary: parsed.summary, confidence: parsed.confidence, thumbnailFilename: parsed.thumbnail_filename,
      modelVersion: parsed.model_version, generatedAt: parsed.generated_at,
    });
  } finally {
    database.close();
  }
}

export function listCameraEventNarratives(objectId: number, startIso: string, endIso: string): CameraEventNarrative[] {
  const environment = getServerEnvironment();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    const rows = new CameraNarrativeRepository(database).listEvents(objectId, startIso, endIso);
    return rows.map((row) => cameraEventNarrativeSchema.parse({
      object_id: row.objectId, event_start: row.eventStart, event_end: row.eventEnd,
      summary: row.summary, confidence: row.confidence, thumbnail_filename: row.thumbnailFilename,
      model_version: row.modelVersion, generated_at: row.generatedAt,
    }));
  } finally {
    database.close();
  }
}

/**
 * The thumbnail half of a data-session scope (PLAN_GO2RTC_DATA.md §2.2):
 * every narrated event in the window that has a stored frame, filename never
 * null (the repository query already filters on that) -- callers never see
 * the filename itself past this module, only `eventStart`, which they turn
 * into the browser-facing `thumb:<iso>` key.
 */
export function listCameraThumbnailsBetween(objectId: number, startIso: string, endIso: string): Array<{ eventStart: string; thumbnailFilename: string }> {
  const environment = getServerEnvironment();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    const rows = new CameraNarrativeRepository(database).listThumbnailsBetween(objectId, startIso, endIso);
    return rows
      .filter((row): row is typeof row & { thumbnailFilename: string } => row.thumbnailFilename !== null)
      .map((row) => ({ eventStart: row.eventStart, thumbnailFilename: row.thumbnailFilename }));
  } finally {
    database.close();
  }
}

export function ingestCameraDailyNarrative(narrative: CameraDailyNarrative): void {
  const parsed = cameraDailyNarrativeSchema.parse(narrative);
  const environment = getServerEnvironment();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    new CameraNarrativeRepository(database).upsertDaily({
      objectId: parsed.object_id, date: parsed.date, status: parsed.status,
      summary: parsed.summary, modelVersion: parsed.model_version, generatedAt: parsed.generated_at,
    });
  } finally {
    database.close();
  }
}

export function getCameraDailyNarrative(objectId: number, date: string): CameraDailyNarrative | null {
  const environment = getServerEnvironment();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    const row = new CameraNarrativeRepository(database).getDaily(objectId, date);
    if (!row) return null;
    return cameraDailyNarrativeSchema.parse({
      object_id: row.objectId, date: row.date, status: row.status,
      summary: row.summary, model_version: row.modelVersion, generated_at: row.generatedAt,
    });
  } finally {
    database.close();
  }
}

/**
 * PLAN_LIVE_NARRATION.md §2.8/§3.1/§3.2: stores the live narrator's latest
 * heartbeat, upserted (one row per object, never a history). `receivedAt` is
 * this server's own clock, not the payload's own `updated_at` -- the route's
 * `online` check needs to know when WE last heard from `.11`, which a
 * possibly-skewed remote clock cannot answer for itself.
 */
export function ingestCameraNarrativeLiveStatus(status: CameraNarrativeLiveStatus): void {
  const parsed = cameraNarrativeLiveStatusSchema.parse(status);
  const environment = getServerEnvironment();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    new CameraNarrativeRepository(database).upsertLiveStatus({
      objectId: parsed.object_id,
      payload: JSON.stringify(parsed),
      receivedAt: new Date().toISOString(),
    });
  } finally {
    database.close();
  }
}

/**
 * The stored heartbeat plus when THIS server last received it -- the route
 * derives `online` from `receivedAt`, not from anything inside the payload
 * itself (a heartbeat can honestly say `server: "ready"` and still be
 * minutes stale if `.11` has since gone dark).
 */
export function getCameraNarrativeLiveStatus(objectId: number): { status: CameraNarrativeLiveStatus; receivedAt: string } | null {
  const environment = getServerEnvironment();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    const row = new CameraNarrativeRepository(database).getLiveStatus(objectId);
    if (!row) return null;
    return { status: cameraNarrativeLiveStatusSchema.parse(JSON.parse(row.payload)), receivedAt: row.receivedAt };
  } finally {
    database.close();
  }
}
