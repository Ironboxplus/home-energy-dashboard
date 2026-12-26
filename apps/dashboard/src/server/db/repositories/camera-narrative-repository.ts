import "server-only";

import type { SqliteDatabase } from "@/server/db/connection";

export type CameraEventNarrativeRow = {
  objectId: number;
  eventStart: string;
  eventEnd: string;
  summary: string | null;
  confidence: number | null;
  thumbnailFilename: string | null;
  modelVersion: string;
  generatedAt: string;
};

export type CameraDailyNarrativeRow = {
  objectId: number;
  date: string;
  status: "reported" | "fault";
  summary: string | null;
  modelVersion: string | null;
  generatedAt: string;
};

/**
 * PLAN_LIVE_NARRATION.md §2.8/§3.1: the live narrator's own heartbeat.
 * `payload` is a JSON string the service already validated before storing --
 * this repository does not parse it, same division of labour as every other
 * row here (validate at the service boundary, store/read verbatim below).
 */
export type CameraNarrativeLiveStatusRow = {
  objectId: number;
  payload: string;
  receivedAt: string;
};

type EventDbRow = {
  object_id: number;
  event_start: string;
  event_end: string;
  summary: string | null;
  confidence: number | null;
  thumbnail_filename: string | null;
  model_version: string;
  generated_at: string;
};

type DailyDbRow = {
  object_id: number;
  date: string;
  status: "reported" | "fault";
  summary: string | null;
  model_version: string | null;
  generated_at: string;
};

function fromEventDbRow(row: EventDbRow): CameraEventNarrativeRow {
  return { objectId: row.object_id, eventStart: row.event_start, eventEnd: row.event_end, summary: row.summary, confidence: row.confidence, thumbnailFilename: row.thumbnail_filename, modelVersion: row.model_version, generatedAt: row.generated_at };
}

function fromDailyDbRow(row: DailyDbRow): CameraDailyNarrativeRow {
  return { objectId: row.object_id, date: row.date, status: row.status, summary: row.summary, modelVersion: row.model_version, generatedAt: row.generated_at };
}

/**
 * Storage for the VLM narrative pipeline (PLAN_CAMERA.md §5.6/§5.7). The
 * batch job that actually runs inference lives on `.11`; this repository is
 * the dashboard's own side of that boundary -- it only ever stores and
 * reads what the ingest route (server/services/camera-narrative-ingest.ts)
 * hands it, already validated against contracts/camera-narrative.ts.
 * Upserts (not plain inserts) throughout: a re-run of the batch job for the
 * same event/day -- e.g. after a model upgrade -- replaces the old row
 * rather than accumulating duplicates, same as SolarForecastRepository's
 * ON CONFLICT pattern.
 */
export class CameraNarrativeRepository {
  readonly #upsertEventStatement;
  readonly #deleteOverlappingEventsStatement;
  readonly #upsertEvent;
  readonly #findCoveringEventStatement;
  readonly #listEventsStatement;
  readonly #listThumbnailsStatement;
  readonly #findThumbnailStatement;
  readonly #upsertDailyStatement;
  readonly #getDailyStatement;
  readonly #upsertLiveStatusStatement;
  readonly #getLiveStatusStatement;

  constructor(private readonly database: SqliteDatabase) {
    this.#upsertEventStatement = database.prepare(`
      INSERT INTO camera_event_narrative (object_id, event_start, event_end, summary, confidence, thumbnail_filename, model_version, generated_at)
      VALUES (@object_id, @event_start, @event_end, @summary, @confidence, @thumbnail_filename, @model_version, @generated_at)
      ON CONFLICT(object_id, event_start) DO UPDATE SET
        event_end = excluded.event_end,
        summary = excluded.summary,
        confidence = excluded.confidence,
        thumbnail_filename = excluded.thumbnail_filename,
        model_version = excluded.model_version,
        generated_at = excluded.generated_at
    `);
    // The newest grouping wins. A visit that is re-narrated can start earlier,
    // end later, or start somewhere else entirely (the recorder-cut rule moves
    // every later visit of a night when it merges an earlier chain), so any
    // stored row whose span overlaps the written one is superseded by it. Strict:
    // a neighbour that only TOUCHES the written span (a 20-minute cap split with
    // a 0 ms gap) is a different visit and stays.
    this.#deleteOverlappingEventsStatement = database.prepare(`
      DELETE FROM camera_event_narrative
      WHERE object_id = @object_id AND event_start <> @event_start
        AND event_start < @event_end AND event_end > @event_start
    `);
    // The one thing that is refused: a stale partial -- a row lying wholly
    // inside a STRICTLY longer stored row (a visit still growing, an
    // out-of-order repost, a batch re-run), including a shorter repost of the
    // same start.
    this.#findCoveringEventStatement = database.prepare(`
      SELECT 1 FROM camera_event_narrative
      WHERE object_id = @object_id
        AND event_start <= @event_start AND event_end >= @event_end
        AND (event_start < @event_start OR event_end > @event_end)
      LIMIT 1
    `);
    this.#upsertEvent = database.transaction((params: Record<string, unknown>) => {
      if (this.#findCoveringEventStatement.get(params)) return;
      this.#deleteOverlappingEventsStatement.run(params);
      this.#upsertEventStatement.run(params);
    });
    this.#listEventsStatement = database.prepare(`
      SELECT object_id, event_start, event_end, summary, confidence, thumbnail_filename, model_version, generated_at
      FROM camera_event_narrative
      WHERE object_id = @object_id AND event_start >= @start AND event_start < @end
      ORDER BY event_start DESC
    `);
    this.#listThumbnailsStatement = database.prepare(`
      SELECT object_id, event_start, event_end, summary, confidence, thumbnail_filename, model_version, generated_at
      FROM camera_event_narrative
      WHERE object_id = @object_id AND event_start >= @start AND event_start < @end AND thumbnail_filename IS NOT NULL
      ORDER BY event_start ASC
    `);
    this.#findThumbnailStatement = database.prepare(`
      SELECT thumbnail_filename
      FROM camera_event_narrative
      WHERE object_id = @object_id AND event_start = @event_start
    `);
    this.#upsertDailyStatement = database.prepare(`
      INSERT INTO camera_daily_narrative (object_id, date, status, summary, model_version, generated_at)
      VALUES (@object_id, @date, @status, @summary, @model_version, @generated_at)
      ON CONFLICT(object_id, date) DO UPDATE SET
        status = excluded.status,
        summary = excluded.summary,
        model_version = excluded.model_version,
        generated_at = excluded.generated_at
    `);
    this.#getDailyStatement = database.prepare(`
      SELECT object_id, date, status, summary, model_version, generated_at
      FROM camera_daily_narrative
      WHERE object_id = @object_id AND date = @date
    `);
    this.#upsertLiveStatusStatement = database.prepare(`
      INSERT INTO camera_narrative_live_status (object_id, payload, received_at)
      VALUES (@object_id, @payload, @received_at)
      ON CONFLICT(object_id) DO UPDATE SET
        payload = excluded.payload,
        received_at = excluded.received_at
    `);
    this.#getLiveStatusStatement = database.prepare(`
      SELECT object_id, payload, received_at
      FROM camera_narrative_live_status
      WHERE object_id = @object_id
    `);
  }

  /**
   * The written row supersedes every stored row of the object that overlaps
   * its span (see the constructor). The only row refused is a stale partial:
   * one wholly inside a strictly longer stored row.
   */
  upsertEvent(row: CameraEventNarrativeRow): void {
    this.#upsertEvent({
      object_id: row.objectId, event_start: row.eventStart, event_end: row.eventEnd,
      summary: row.summary, confidence: row.confidence, thumbnail_filename: row.thumbnailFilename,
      model_version: row.modelVersion, generated_at: row.generatedAt,
    });
  }

  listEvents(objectId: number, startIso: string, endIso: string): CameraEventNarrativeRow[] {
    return (this.#listEventsStatement.all({ object_id: objectId, start: startIso, end: endIso }) as EventDbRow[]).map(fromEventDbRow);
  }

  /**
   * Every narrated event in the window that has a stored frame
   * (PLAN_GO2RTC_DATA.md §2.2's data-session scope builder: a day's `thumb:`
   * catalog entries). Ascending by event_start -- HELLO's own entries carry
   * no inherent order requirement, but ascending is the natural "earliest
   * first" reading order this project's other listings already use.
   */
  listThumbnailsBetween(objectId: number, startIso: string, endIso: string): CameraEventNarrativeRow[] {
    return (this.#listThumbnailsStatement.all({ object_id: objectId, start: startIso, end: endIso }) as EventDbRow[]).map(fromEventDbRow);
  }

  /**
   * Resolves a (object_id, event_start) instant -- exactly what the browser
   * already displays -- to the frame already on disk for it, or null when
   * there genuinely is none. "Nobody has narrated this instant" and "the VLM
   * batch job narrated it but stored no usable frame" (thumbnail_filename
   * NULL, PLAN_CAMERA.md §5.6) collapse into the same null on purpose: the
   * thumbnail route (PLAN_CAM_PLAYBACK_UI.md §2) treats "no filename" as one
   * honest answer, not two, and the caller cannot and need not tell them apart.
   *
   * This is the only lookup the thumbnail route performs -- the browser never
   * sends a filename, only this instant, which is what makes path traversal
   * structurally impossible rather than merely validated against.
   */
  findThumbnailFilename(objectId: number, eventStart: string): string | null {
    const row = this.#findThumbnailStatement.get({ object_id: objectId, event_start: eventStart }) as { thumbnail_filename: string | null } | undefined;
    return row?.thumbnail_filename ?? null;
  }

  upsertDaily(row: CameraDailyNarrativeRow): void {
    this.#upsertDailyStatement.run({
      object_id: row.objectId, date: row.date, status: row.status, summary: row.summary, model_version: row.modelVersion, generated_at: row.generatedAt,
    });
  }

  getDaily(objectId: number, date: string): CameraDailyNarrativeRow | null {
    const row = this.#getDailyStatement.get({ object_id: objectId, date }) as DailyDbRow | undefined;
    return row ? fromDailyDbRow(row) : null;
  }

  upsertLiveStatus(row: CameraNarrativeLiveStatusRow): void {
    this.#upsertLiveStatusStatement.run({ object_id: row.objectId, payload: row.payload, received_at: row.receivedAt });
  }

  getLiveStatus(objectId: number): CameraNarrativeLiveStatusRow | null {
    const row = this.#getLiveStatusStatement.get({ object_id: objectId }) as { object_id: number; payload: string; received_at: string } | undefined;
    return row ? { objectId: row.object_id, payload: row.payload, receivedAt: row.received_at } : null;
  }
}
