import "server-only";

import type { SqliteDatabase } from "@/server/db/connection";

export type CameraDetectionMarkRow = {
  objectId: number;
  start: string;
  end: string;
  instant: string;
  patterns: string[];
  reason: string;
  confidence: number;
  frameFilename: string;
  modelVersion: string;
  generatedAt: string;
};

export type CameraDetectionStatusRow = { objectId: number; payload: string; receivedAt: string };

type MarkDbRow = {
  object_id: number;
  start: string;
  end: string;
  instant: string;
  patterns: string;
  reason: string;
  confidence: number;
  frame_filename: string;
  model_version: string;
  generated_at: string;
};

function fromDbRow(row: MarkDbRow): CameraDetectionMarkRow {
  return {
    objectId: row.object_id, start: row.start, end: row.end, instant: row.instant,
    patterns: JSON.parse(row.patterns) as string[], reason: row.reason, confidence: row.confidence,
    frameFilename: row.frame_filename, modelVersion: row.model_version, generatedAt: row.generated_at,
  };
}

/**
 * PLAN_CAM_YOLO.md §5.1. All instants are stored as `toISOString()` text
 * (fixed width, UTC), so the lexical comparisons below are chronological.
 */
export class CameraDetectionRepository {
  readonly #listStatement;
  readonly #listFramesStatement;
  readonly #startsInWindowStatement;
  readonly #deleteWindowStatement;
  readonly #insertStatement;
  readonly #replaceDay;
  readonly #upsertStatusStatement;
  readonly #getStatusStatement;

  constructor(private readonly database: SqliteDatabase) {
    this.#listStatement = database.prepare(`
      SELECT object_id, start, "end" AS "end", instant, patterns, reason, confidence, frame_filename, model_version, generated_at
      FROM camera_detection_mark
      WHERE object_id = @object_id AND start < @end AND "end" >= @start
      ORDER BY start ASC
    `);
    this.#listFramesStatement = database.prepare(`
      SELECT instant, frame_filename
      FROM camera_detection_mark
      WHERE object_id = @object_id AND instant >= @start AND instant < @end
      ORDER BY instant ASC
    `);
    this.#startsInWindowStatement = database.prepare(`
      SELECT start FROM camera_detection_mark WHERE object_id = @object_id AND start >= @day_start AND start < @day_end
    `);
    this.#deleteWindowStatement = database.prepare(`
      DELETE FROM camera_detection_mark WHERE object_id = @object_id AND start >= @day_start AND start < @day_end
    `);
    this.#insertStatement = database.prepare(`
      INSERT INTO camera_detection_mark (object_id, start, "end", instant, patterns, reason, confidence, frame_filename, model_version, generated_at)
      VALUES (@object_id, @start, @end, @instant, @patterns, @reason, @confidence, @frame_filename, @model_version, @generated_at)
    `);
    this.#upsertStatusStatement = database.prepare(`
      INSERT INTO camera_detection_status (object_id, payload, received_at)
      VALUES (@object_id, @payload, @received_at)
      ON CONFLICT(object_id) DO UPDATE SET payload = excluded.payload, received_at = excluded.received_at
    `);
    this.#getStatusStatement = database.prepare(`
      SELECT object_id, payload, received_at FROM camera_detection_status WHERE object_id = @object_id
    `);
    this.#replaceDay = database.transaction((objectId: number, dayStart: string, dayEnd: string, rows: CameraDetectionMarkRow[]) => {
      const before = new Set((this.#startsInWindowStatement.all({ object_id: objectId, day_start: dayStart, day_end: dayEnd }) as Array<{ start: string }>).map((row) => row.start));
      this.#deleteWindowStatement.run({ object_id: objectId, day_start: dayStart, day_end: dayEnd });
      for (const row of rows) {
        this.#insertStatement.run({
          object_id: row.objectId, start: row.start, end: row.end, instant: row.instant,
          patterns: JSON.stringify(row.patterns), reason: row.reason, confidence: row.confidence,
          frame_filename: row.frameFilename, model_version: row.modelVersion, generated_at: row.generatedAt,
        });
      }
      return rows.filter((row) => !before.has(row.start)).map((row) => row.start);
    });
  }

  /**
   * Replaces every mark of `objectId` that STARTS in [dayStart, dayEnd) with
   * `rows`, all or nothing. Returns the starts that did not exist before.
   */
  replaceDay(objectId: number, dayStart: string, dayEnd: string, rows: CameraDetectionMarkRow[]): string[] {
    return this.#replaceDay(objectId, dayStart, dayEnd, rows);
  }

  /** Marks overlapping [start, end). */
  list(objectId: number, start: string, end: string): CameraDetectionMarkRow[] {
    return (this.#listStatement.all({ object_id: objectId, start, end }) as MarkDbRow[]).map(fromDbRow);
  }

  /** (instant, frame file) of every mark whose frame instant is in [start, end): the data-session `ymark:` entries. */
  listFrames(objectId: number, start: string, end: string): Array<{ instant: string; frameFilename: string }> {
    return (this.#listFramesStatement.all({ object_id: objectId, start, end }) as Array<{ instant: string; frame_filename: string }>)
      .map((row) => ({ instant: row.instant, frameFilename: row.frame_filename }));
  }

  upsertStatus(row: CameraDetectionStatusRow): void {
    this.#upsertStatusStatement.run({ object_id: row.objectId, payload: row.payload, received_at: row.receivedAt });
  }

  getStatus(objectId: number): CameraDetectionStatusRow | null {
    const row = this.#getStatusStatement.get({ object_id: objectId }) as { object_id: number; payload: string; received_at: string } | undefined;
    return row ? { objectId: row.object_id, payload: row.payload, receivedAt: row.received_at } : null;
  }
}
