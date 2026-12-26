import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { dotNetTicksFromUnixMillis } from "@/domain/camera/dotnet-ticks";
import { AgentDvrRecordingRepository } from "@/server/db/repositories/agent-dvr-recording-repository";

// Real SQLite, real disk, real better-sqlite3 -- no mocks. The schema is Agent
// DVR's own AgentFile shape, reproduced because the real fileDB.db3 on `.11` is
// read-only to us and must never be copied into the repo (it carries
// AI-generated descriptions of the household). All rows below are synthetic,
// but their column values follow the shapes measured on the live index
// (2026-09-10).
const temporaryDirectories: string[] = [];

const CAMERA_OBJECT_ID = 2;
const ANCHOR_MS = Date.UTC(2026, 8, 10, 10, 0, 0);

interface FixtureRow {
  filename: string;
  startMs: number;
  durationSeconds: number;
  sizeBytes: number | null;
  objectId?: number;
}

async function createFixtureDatabase(rows: FixtureRow[]): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "agent-dvr-playback-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "fileDB.db3");
  const database = new Database(path);
  database.exec(`
    CREATE TABLE AgentFile (
      Filename TEXT, CreatedDateTicksUTC INTEGER, DurationSeconds INTEGER,
      ObjectId INTEGER, ObjectTypeId INTEGER,
      ContainsAlert INTEGER, ContainsAIAlert INTEGER, SizeBytes INTEGER
    );
  `);
  database.defaultSafeIntegers(true);
  const insert = database.prepare(`
    INSERT INTO AgentFile (Filename, CreatedDateTicksUTC, DurationSeconds, ObjectId, ObjectTypeId, ContainsAlert, ContainsAIAlert, SizeBytes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of rows) {
    insert.run(
      row.filename,
      dotNetTicksFromUnixMillis(row.startMs),
      BigInt(row.durationSeconds),
      BigInt(row.objectId ?? CAMERA_OBJECT_ID),
      BigInt(2),
      BigInt(0),
      BigInt(0),
      row.sizeBytes === null ? null : BigInt(row.sizeBytes),
    );
  }
  database.close();
  return path;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

async function withRepository<T>(rows: FixtureRow[], run: (repository: AgentDvrRecordingRepository) => T): Promise<T> {
  const repository = new AgentDvrRecordingRepository(await createFixtureDatabase(rows));
  try {
    return run(repository);
  } finally {
    repository.close();
  }
}

const ONE_HOUR_MS = 60 * 60 * 1_000;

describe("AgentDvrRecordingRepository.listRecordingsCovering", () => {
  /**
   * The reason this query exists at all. A 172-second recording (measured on
   * .11: 64996700 B / 172.72 s) covers instants nearly three minutes after its
   * start. listRecordingsOverlapping widens its lower bound by only the
   * 2s duration-rounding margin, so a point query through it would miss this
   * row entirely and tell the viewer "no recording" about a segment they can
   * see on the timeline.
   */
  it("finds a long recording that started well before the requested instant", async () => {
    const rows = await withRepository(
      [{ filename: "long.mkv", startMs: ANCHOR_MS, durationSeconds: 172, sizeBytes: 64_996_700 }],
      (repository) => repository.listRecordingsCovering(CAMERA_OBJECT_ID, ANCHOR_MS + 150_000, ONE_HOUR_MS),
    );

    expect(rows.map((row) => row.filename)).toEqual(["long.mkv"]);
    expect(rows[0]).toMatchObject({ durationSeconds: 172, sizeBytes: 64_996_700 });
  });

  it("reads SizeBytes back as a number even though the connection returns bigints", async () => {
    const rows = await withRepository(
      [{ filename: "short.mkv", startMs: ANCHOR_MS, durationSeconds: 18, sizeBytes: 5_430_923 }],
      (repository) => repository.listRecordingsCovering(CAMERA_OBJECT_ID, ANCHOR_MS + 1_000, ONE_HOUR_MS),
    );

    expect(typeof rows[0]!.sizeBytes).toBe("number");
    expect(rows[0]!.sizeBytes).toBe(5_430_923);
  });

  /**
   * The in-progress row really does exist in the index while Agent DVR writes
   * it. It must come back from the query -- suppressing it here would turn
   * "still recording" into "no recording" and lose the distinction the viewer
   * message depends on -- and it must carry sizeBytes 0.
   */
  it("returns the row Agent DVR is still writing, flagged by a zero size", async () => {
    const rows = await withRepository(
      [{ filename: "in-progress.mkv", startMs: ANCHOR_MS, durationSeconds: 8, sizeBytes: 0 }],
      (repository) => repository.listRecordingsCovering(CAMERA_OBJECT_ID, ANCHOR_MS + 4_000, ONE_HOUR_MS),
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]!.sizeBytes).toBe(0);
  });

  it("treats a NULL SizeBytes as not finalised rather than as a valid length", async () => {
    const rows = await withRepository(
      [{ filename: "null-size.mkv", startMs: ANCHOR_MS, durationSeconds: 18, sizeBytes: null }],
      (repository) => repository.listRecordingsCovering(CAMERA_OBJECT_ID, ANCHOR_MS + 1_000, ONE_HOUR_MS),
    );

    expect(rows[0]!.sizeBytes).toBe(0);
  });

  it("excludes recordings that start after the requested instant", async () => {
    const rows = await withRepository(
      [
        { filename: "before.mkv", startMs: ANCHOR_MS, durationSeconds: 18, sizeBytes: 1_000 },
        { filename: "after.mkv", startMs: ANCHOR_MS + 60_000, durationSeconds: 18, sizeBytes: 1_000 },
      ],
      (repository) => repository.listRecordingsCovering(CAMERA_OBJECT_ID, ANCHOR_MS + 5_000, ONE_HOUR_MS),
    );

    expect(rows.map((row) => row.filename)).toEqual(["before.mkv"]);
  });

  it("includes a recording that starts exactly at the requested instant", async () => {
    const rows = await withRepository(
      [{ filename: "exact.mkv", startMs: ANCHOR_MS, durationSeconds: 18, sizeBytes: 1_000 }],
      (repository) => repository.listRecordingsCovering(CAMERA_OBJECT_ID, ANCHOR_MS, ONE_HOUR_MS),
    );

    expect(rows.map((row) => row.filename)).toEqual(["exact.mkv"]);
  });

  it("does not cross device boundaries", async () => {
    const rows = await withRepository(
      [
        { filename: "camera.mkv", startMs: ANCHOR_MS, durationSeconds: 18, sizeBytes: 1_000, objectId: CAMERA_OBJECT_ID },
        { filename: "microphone.mkv", startMs: ANCHOR_MS, durationSeconds: 18, sizeBytes: 1_000, objectId: 1 },
      ],
      (repository) => repository.listRecordingsCovering(CAMERA_OBJECT_ID, ANCHOR_MS + 1_000, ONE_HOUR_MS),
    );

    expect(rows.map((row) => row.filename)).toEqual(["camera.mkv"]);
  });

  it("bounds the scan by the lookback it was given", async () => {
    const rows = await withRepository(
      [{ filename: "ancient.mkv", startMs: ANCHOR_MS - 2 * ONE_HOUR_MS, durationSeconds: 18, sizeBytes: 1_000 }],
      (repository) => repository.listRecordingsCovering(CAMERA_OBJECT_ID, ANCHOR_MS, ONE_HOUR_MS),
    );

    expect(rows).toEqual([]);
  });

  it("refuses a negative lookback rather than silently scanning forwards", async () => {
    await withRepository([], (repository) => {
      expect(() => repository.listRecordingsCovering(CAMERA_OBJECT_ID, ANCHOR_MS, -1)).toThrow(/Invalid lookback/);
    });
  });
});
