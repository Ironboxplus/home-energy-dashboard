import "server-only";

import Database from "better-sqlite3";
import { AGENT_DVR_DURATION_ROUNDING_MARGIN_MS } from "@/domain/camera/recording-timeline";
import { dotNetTicksFromUnixMillis, unixMillisFromDotNetTicks } from "@/domain/camera/dotnet-ticks";

/**
 * DEPLOYMENT NOTE: this repository opens a plain filesystem path. Agent
 * DVR's `fileDB.db3` lives on `.11` (Windows); the dashboard runs on `.88`
 * (Linux/Docker). Making `AGENT_DVR_FILEDB_PATH` resolve to a real, current
 * copy of that file from inside the dashboard's container is a deployment
 * concern (network mount, sync job, etc.) that is NOT solved here -- this
 * class only knows how to read whatever real SQLite file it's pointed at.
 *
 * One row of Agent DVR's own `AgentFile` table (`Media\XML\fileDB.db3`),
 * translated into JS-friendly types. Only Filename / CreatedDateTicksUTC /
 * DurationSeconds / ObjectId are treated as load-bearing (PLAN_CAMERA.md
 * §2.3: "私有存储格式不是公开 API" -- this is Agent DVR's own SQLite file,
 * not a documented interface, and could change shape on an update). The AI
 * columns are read defensively and are allowed to come back `null` if
 * they're missing, unreadable, or in an unexpected shape -- a parse failure
 * there must never take down the whole row.
 */
export interface AgentDvrRecordingRow {
  readonly filename: string;
  readonly objectId: number;
  readonly startMs: number;
  readonly durationSeconds: number;
  readonly containsAlert: boolean;
  readonly containsAiAlert: boolean;
}

/**
 * A recording row as playback needs it: the timeline shape plus the one extra
 * column playback cannot decide without.
 *
 * Separate from AgentDvrRecordingRow, and read by a separate query, on purpose.
 * `AgentFile` is Agent DVR's private storage format rather than a documented
 * interface, so every column this repository names is a coupling that an
 * upstream update could break. Keeping SizeBytes out of the timeline's query
 * means that if it ever disappears, playback fails and the timeline -- which
 * is the safety-critical "was anything recorded here" view -- keeps working.
 */
export interface AgentDvrPlaybackRow extends AgentDvrRecordingRow {
  /**
   * `AgentFile.SizeBytes`: 0 while Agent DVR is still writing the file, and
   * non-zero once the recording is finalised. Measured on `.11` 2026-09-10 --
   * exactly 1 of 840 camera rows was 0, the one being written, whose
   * DurationSeconds was also still growing between two queries.
   *
   * Deliberately NOT used as a file length. domain/camera/playback-selection.ts
   * reads it as a finalisation flag and nothing else; the agent measures the
   * real size on disk for itself, so a stale index value can never describe a
   * file it is not actually serving.
   */
  readonly sizeBytes: number;
}

/** One `AgentFile` row exactly as better-sqlite3 hands it back. */
interface AgentDvrRawRow {
  Filename: string;
  CreatedDateTicksUTC: bigint;
  DurationSeconds: bigint | number;
  SizeBytes: bigint | number | null;
  ContainsAlert: unknown;
  ContainsAIAlert: unknown;
}

function toSafeBoolean(value: unknown): boolean {
  // ContainsAlert/ContainsAIAlert are 0/1 INTEGER columns in the real
  // schema, but this is someone else's private storage format, not a
  // contract -- coerce rather than assume a specific SQLite type mapping.
  // `1n` (bigint) is real, not hypothetical: this connection runs with
  // `defaultSafeIntegers(true)` for CreatedDateTicksUTC's sake, which makes
  // EVERY INTEGER column on it come back as bigint, these two included.
  return value === 1 || value === 1n || value === "1" || value === true;
}

/**
 * Read-only view over Agent DVR's recording index. This class never issues a
 * write statement -- the underlying connection is opened with
 * `readonly: true` as a second, structural guard against that (PLAN_CAMERA.md
 * §5.2 "Read-only access to that DB. Never write to it.").
 */
export class AgentDvrRecordingRepository {
  private readonly database: Database.Database;

  constructor(databasePath: string) {
    this.database = new Database(databasePath, { readonly: true, fileMustExist: true });
    // CreatedDateTicksUTC values (e.g. 639243129436871581) are far past
    // Number.MAX_SAFE_INTEGER; without this, better-sqlite3 returns them as
    // plain `number`s and silently rounds to the nearest representable
    // double, corrupting the timestamp. See domain/camera/dotnet-ticks.ts.
    this.database.defaultSafeIntegers(true);
  }

  close(): void {
    this.database.close();
  }

  /**
   * Recording segments for one device (`ObjectId`, e.g. the camera is `2`
   * per PLAN_CAMERA.md §2.2) that could possibly overlap `[startMs, endMs)`.
   * Ordered oldest first, ready to feed straight into
   * `domain/camera/recording-timeline.ts`'s merge/gap functions.
   */
  listRecordingsOverlapping(objectId: number, startMs: number, endMs: number): AgentDvrRecordingRow[] {
    if (endMs < startMs) throw new Error(`Invalid range: endMs (${endMs}) is before startMs (${startMs})`);
    // Widen the lower bound only: a segment starting before `startMs` can
    // still overlap the range if it runs long enough, but nothing that
    // starts after `endMs` ever can (there is no matching upper-bound
    // slack needed for that side).
    const lowerBoundTicks = dotNetTicksFromUnixMillis(startMs - AGENT_DVR_DURATION_ROUNDING_MARGIN_MS);
    const upperBoundTicks = dotNetTicksFromUnixMillis(endMs);

    const rows = this.database.prepare(`
      SELECT Filename, CreatedDateTicksUTC, DurationSeconds, ContainsAlert, ContainsAIAlert
      FROM AgentFile
      WHERE ObjectId = ? AND CreatedDateTicksUTC >= ? AND CreatedDateTicksUTC <= ?
      ORDER BY CreatedDateTicksUTC ASC
    `).all(BigInt(objectId), lowerBoundTicks, upperBoundTicks) as AgentDvrRawRow[];

    return this.mapRows(rows, objectId);
  }

  /**
   * Recordings that could contain a single instant, for playback's
   * timestamp-to-file resolution.
   *
   * A separate query rather than `listRecordingsOverlapping(t, t)` because that
   * one widens its lower bound by only the duration-rounding margin: it answers
   * "which segments START near here", which is right for building a timeline
   * and wrong for this. A recording measured at 172 seconds long contains
   * instants nearly three minutes after its start, and a point query would miss
   * it entirely -- the viewer would be told "no recording" while looking
   * straight at the segment on the timeline.
   *
   * `lookbackMs` bounds how far back a segment may have started. It exists so
   * this stays an indexed range scan instead of a table scan; the caller picks
   * a value comfortably past the longest recording it expects. `lookaheadMs`
   * also returns segments starting shortly AFTER the instant, for a caller
   * that falls forward to the next segment when the instant sits in a gap.
   */
  listRecordingsCovering(objectId: number, instantMs: number, lookbackMs: number, lookaheadMs = 0): AgentDvrPlaybackRow[] {
    if (lookbackMs < 0) throw new Error(`Invalid lookback: ${lookbackMs}`);
    if (lookaheadMs < 0) throw new Error(`Invalid lookahead: ${lookaheadMs}`);
    const lowerBoundTicks = dotNetTicksFromUnixMillis(instantMs - lookbackMs);
    // Inclusive upper bound: a segment starting exactly at the instant covers it.
    const upperBoundTicks = dotNetTicksFromUnixMillis(instantMs + lookaheadMs);

    const rows = this.database.prepare(`
      SELECT Filename, CreatedDateTicksUTC, DurationSeconds, SizeBytes, ContainsAlert, ContainsAIAlert
      FROM AgentFile
      WHERE ObjectId = ? AND CreatedDateTicksUTC >= ? AND CreatedDateTicksUTC <= ?
      ORDER BY CreatedDateTicksUTC ASC
    `).all(BigInt(objectId), lowerBoundTicks, upperBoundTicks) as AgentDvrRawRow[];

    return rows
      .map((raw): AgentDvrPlaybackRow | null => {
        const row = mapRow(raw, objectId);
        if (!row) return null;
        // A missing or unreadable SizeBytes reads as 0, i.e. "not finalised".
        // That is the safe direction: playback refuses the segment rather than
        // opening a file that may still be growing.
        const sizeBytes = Number(raw.SizeBytes ?? 0);
        return { ...row, sizeBytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0 };
      })
      .filter((row): row is AgentDvrPlaybackRow => row !== null);
  }

  /**
   * Start of the oldest row this index still holds for `objectId`, over all
   * time, or null when it holds none. Backs the timeline contract's
   * `indexed_from`: a caller that only ever sees rows inside its own query
   * window cannot tell "this stretch was empty" from "this stretch was deleted
   * by Agent DVR's storage GC" (PLAN_CAMERA.md §2.9), and those two must not
   * render alike.
   *
   * Deliberately unfiltered by time -- the answer is a property of the index,
   * not of any one query -- and deliberately a second statement rather than a
   * widened version of the range query: MIN() over an indexed column is
   * cheap, while dropping the range bounds to derive it from the same rows
   * would pull the entire table into memory for every timeline request.
   */
  earliestRecordingStartMs(objectId: number): number | null {
    const row = this.database.prepare(`
      SELECT MIN(CreatedDateTicksUTC) AS EarliestTicks
      FROM AgentFile
      WHERE ObjectId = ?
    `).get(BigInt(objectId)) as { EarliestTicks: bigint | null } | undefined;
    // MIN() over zero rows is SQL NULL, which is the "index holds nothing for
    // this device" case, not an error.
    if (!row || row.EarliestTicks === null || row.EarliestTicks === undefined) return null;
    return unixMillisFromDotNetTicks(row.EarliestTicks);
  }

  private mapRows(rows: AgentDvrRawRow[], objectId: number): AgentDvrRecordingRow[] {
    return rows
      .map((row) => mapRow(row, objectId))
      .filter((row): row is AgentDvrRecordingRow => row !== null);
  }
}

function mapRow(row: AgentDvrRawRow, objectId: number): AgentDvrRecordingRow | null {
  // Defensive: a row with an unreadable stable column is dropped, not
  // fatal to the whole query -- but this should never actually happen
  // for Filename/CreatedDateTicksUTC/DurationSeconds, which is why it's
  // a filtered-out `null` rather than a substituted placeholder value.
  if (typeof row.Filename !== "string" || row.Filename.length === 0) return null;
  const durationSeconds = Number(row.DurationSeconds);
  if (!Number.isFinite(durationSeconds) || durationSeconds < 0) return null;
  return {
    filename: row.Filename,
    objectId,
    startMs: unixMillisFromDotNetTicks(row.CreatedDateTicksUTC),
    durationSeconds,
    containsAlert: toSafeBoolean(row.ContainsAlert),
    containsAiAlert: toSafeBoolean(row.ContainsAIAlert),
  };
}
