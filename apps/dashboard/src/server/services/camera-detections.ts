import "server-only";

import {
  cameraDetectionDayIngestSchema,
  cameraDetectionMarkListSchema,
  cameraDetectionStatusSchema,
  type CameraDetectionStatus,
  type CameraDetectionDayIngest,
  type CameraDetectionMark,
} from "@/contracts/camera-detections";
import { marksToPush } from "@/domain/camera/detection-marks";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { CameraDetectionRepository, type CameraDetectionMarkRow } from "@/server/db/repositories/camera-detection-repository";
import { getServerEnvironment } from "@/server/env";
import { getDetectionStreamHub } from "@/server/services/camera-detection-stream";

function withRepository<T>(action: (repository: CameraDetectionRepository) => T): T {
  const environment = getServerEnvironment();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    return action(new CameraDetectionRepository(database));
  } finally {
    database.close();
  }
}

/** The toast freshness window: ten minutes unless CAMERA_DETECTION_FRESH_WINDOW_SECONDS widens it for an acceptance run. */
export function freshWindowMs(): number {
  return getServerEnvironment().CAMERA_DETECTION_FRESH_WINDOW_SECONDS * 1000;
}

/** Instants are stored in one fixed-width form so SQL string comparison is chronological. */
const normalize = (iso: string): string => new Date(iso).toISOString();

function toPublic(row: CameraDetectionMarkRow): CameraDetectionMark {
  return { start: row.start, end: row.end, instant: row.instant, patterns: row.patterns as CameraDetectionMark["patterns"], reason: row.reason, confidence: row.confidence };
}

/**
 * Whole-day replace (PLAN_CAM_YOLO.md §4.5/§5.2). Returns how many marks the
 * day now has and how many were pushed to the toast feed: only marks that did
 * not exist before AND started in the last ten minutes, so a catch-up run that
 * writes old days never raises a toast.
 */
export function replaceCameraDetectionDay(
  body: CameraDetectionDayIngest,
  options: { nowMs?: number; publish?: (mark: CameraDetectionMark) => void } = {},
): { stored: number; pushed: number } {
  const parsed = cameraDetectionDayIngestSchema.parse(body);
  const generatedAt = new Date().toISOString();
  const rows: CameraDetectionMarkRow[] = parsed.marks.map((mark) => ({
    objectId: parsed.object_id, start: normalize(mark.start), end: normalize(mark.end), instant: normalize(mark.instant),
    patterns: mark.patterns, reason: mark.reason, confidence: mark.confidence, frameFilename: mark.frame_filename,
    modelVersion: parsed.model_version, generatedAt,
  }));
  const newStarts = withRepository((repository) => repository.replaceDay(parsed.object_id, normalize(parsed.day_start), normalize(parsed.day_end), rows));
  const fresh = marksToPush(rows.map(toPublic), new Set(newStarts), options.nowMs ?? Date.now(), freshWindowMs());
  const publish = options.publish ?? ((mark: CameraDetectionMark) => getDetectionStreamHub().publish(mark));
  for (const mark of fresh) publish(mark);
  return { stored: rows.length, pushed: fresh.length };
}

export function listCameraDetectionMarks(objectId: number, startIso: string, endIso: string): CameraDetectionMark[] {
  const rows = withRepository((repository) => repository.list(objectId, normalize(startIso), normalize(endIso)));
  return cameraDetectionMarkListSchema.parse(rows.map(toPublic));
}

/** (instant, file) pairs for the data-session scope; the file name never goes past the route's own request body. */
export function listCameraDetectionFrames(objectId: number, startIso: string, endIso: string): Array<{ instant: string; frameFilename: string }> {
  return withRepository((repository) => repository.listFrames(objectId, normalize(startIso), normalize(endIso)));
}

/**
 * The `ymark:` entries of a data-session scope (PLAN_CAM_YOLO.md §5.2): an
 * image from the thumbnails source keyed by the mark's instant. The key is all
 * the browser ever learns; the file name stays in the request body to go2rtc.
 */
export function cameraDetectionScopeEntries(objectId: number, startMs: number, endMs: number): Array<{ key: string; kind: "image"; source: "thumbnails"; path: string }> {
  return listCameraDetectionFrames(objectId, new Date(startMs).toISOString(), new Date(endMs).toISOString()).map((row) => ({
    key: `ymark:${row.instant}`,
    kind: "image" as const,
    source: "thumbnails" as const,
    path: row.frameFilename,
  }));
}

/** Stores the marker's latest heartbeat (one row per object). `receivedAt` is this server's clock, which `online` is judged by. */
export function ingestCameraDetectionStatus(status: CameraDetectionStatus): void {
  const parsed = cameraDetectionStatusSchema.parse(status);
  withRepository((repository) => repository.upsertStatus({ objectId: parsed.object_id, payload: JSON.stringify(parsed), receivedAt: new Date().toISOString() }));
}

export function getCameraDetectionStatus(objectId: number): { status: CameraDetectionStatus; receivedAt: string } | null {
  return withRepository((repository) => {
    const row = repository.getStatus(objectId);
    return row ? { status: cameraDetectionStatusSchema.parse(JSON.parse(row.payload)), receivedAt: row.receivedAt } : null;
  });
}
