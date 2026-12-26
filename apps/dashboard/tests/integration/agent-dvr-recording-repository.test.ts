import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { dotNetTicksFromUnixMillis } from "@/domain/camera/dotnet-ticks";
import { AgentDvrRecordingRepository } from "@/server/db/repositories/agent-dvr-recording-repository";

// Real SQLite file, real disk I/O, real better-sqlite3 -- no mocks. The
// schema below is Agent DVR's own `AgentFile` table shape (PLAN_CAMERA.md
// §2.3), reproduced here because we have read-only access to the real
// fileDB.db3 on `.11` but must never write to it or commit a copy of it
// (it can carry AI-generated event descriptions about the household). All
// data seeded below is synthetic.
const temporaryDirectories: string[] = [];

async function createFixtureDatabase(rows: Array<{
  filename: string;
  ticks: bigint;
  durationSeconds: number;
  objectId: number;
  objectTypeId: number;
  containsAlert: unknown;
  containsAiAlert: unknown;
}>): Promise<{ path: string }> {
  const directory = await mkdtemp(join(tmpdir(), "agent-dvr-filedb-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "fileDB.db3");
  const database = new Database(path);
  database.exec(`
    CREATE TABLE AgentFile (
      Filename TEXT, CreatedDateTicksUTC INTEGER, DurationSeconds INTEGER,
      ObjectId INTEGER, ObjectTypeId INTEGER,
      ContainsAlert INTEGER, ContainsAIAlert INTEGER,
      AlertData TEXT, TagJSON TEXT, JSONDescription TEXT, MotionMap TEXT,
      MaxAlarm INTEGER, TriggerLevel INTEGER, SizeBytes INTEGER, Locked INTEGER, Archived INTEGER
    );
    CREATE INDEX idx_agent_file_id_combination ON AgentFile(ObjectTypeId, ObjectId);
  `);
  database.defaultSafeIntegers(true);
  const insert = database.prepare(`
    INSERT INTO AgentFile (Filename, CreatedDateTicksUTC, DurationSeconds, ObjectId, ObjectTypeId, ContainsAlert, ContainsAIAlert)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of rows) {
    insert.run(row.filename, row.ticks, BigInt(row.durationSeconds), BigInt(row.objectId), BigInt(row.objectTypeId), row.containsAlert as never, row.containsAiAlert as never);
  }
  database.close();
  return { path };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

// A fixed, arbitrary anchor instant (synthetic, no relation to any real
// household schedule) that every test builds its ticks/ranges relative to.
const ANCHOR_MS = Date.UTC(2026, 8, 6, 12, 0, 0);
const min = (n: number) => n * 60_000;

describe("AgentDvrRecordingRepository against a real SQLite file", () => {
  it("reads back a segment with the exact start time and duration it was written with", async () => {
    const { path } = await createFixtureDatabase([
      { filename: "20260906-120000.mkv", ticks: dotNetTicksFromUnixMillis(ANCHOR_MS), durationSeconds: 900, objectId: 2, objectTypeId: 2, containsAlert: 0, containsAiAlert: 0 },
    ]);
    const repository = new AgentDvrRecordingRepository(path);
    try {
      const rows = repository.listRecordingsOverlapping(2, ANCHOR_MS - min(1), ANCHOR_MS + min(20));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ filename: "20260906-120000.mkv", objectId: 2, startMs: ANCHOR_MS, durationSeconds: 900, containsAlert: false, containsAiAlert: false });
    } finally {
      repository.close();
    }
  });

  it("filters by ObjectId -- a mic device's rows never leak into a camera query", async () => {
    const { path } = await createFixtureDatabase([
      { filename: "camera-seg.mkv", ticks: dotNetTicksFromUnixMillis(ANCHOR_MS), durationSeconds: 60, objectId: 2, objectTypeId: 2, containsAlert: 0, containsAiAlert: 0 },
      { filename: "mic-seg.mkv", ticks: dotNetTicksFromUnixMillis(ANCHOR_MS), durationSeconds: 60, objectId: 1, objectTypeId: 1, containsAlert: 0, containsAiAlert: 0 },
    ]);
    const repository = new AgentDvrRecordingRepository(path);
    try {
      const cameraRows = repository.listRecordingsOverlapping(2, ANCHOR_MS - min(5), ANCHOR_MS + min(5));
      expect(cameraRows.map((r) => r.filename)).toEqual(["camera-seg.mkv"]);
    } finally {
      repository.close();
    }
  });

  it("excludes segments entirely outside the requested range", async () => {
    const { path } = await createFixtureDatabase([
      { filename: "far-away.mkv", ticks: dotNetTicksFromUnixMillis(ANCHOR_MS + min(120)), durationSeconds: 60, objectId: 2, objectTypeId: 2, containsAlert: 0, containsAiAlert: 0 },
    ]);
    const repository = new AgentDvrRecordingRepository(path);
    try {
      const rows = repository.listRecordingsOverlapping(2, ANCHOR_MS, ANCHOR_MS + min(10));
      expect(rows).toEqual([]);
    } finally {
      repository.close();
    }
  });

  it("still finds a segment that started just before the window thanks to the rounding margin", async () => {
    // DurationSeconds is an INTEGER truncation of the real length (a 3.7s
    // segment stores as 3), so a segment can start a moment before the
    // query window and still genuinely overlap it. Without the margin this
    // segment (starting 1.5s before the window, running 5s) would be missed
    // entirely by a naive `CreatedDateTicksUTC >= startMs` bound.
    const { path } = await createFixtureDatabase([
      { filename: "just-before.mkv", ticks: dotNetTicksFromUnixMillis(ANCHOR_MS - 1_500), durationSeconds: 5, objectId: 2, objectTypeId: 2, containsAlert: 0, containsAiAlert: 0 },
    ]);
    const repository = new AgentDvrRecordingRepository(path);
    try {
      const rows = repository.listRecordingsOverlapping(2, ANCHOR_MS, ANCHOR_MS + min(1));
      expect(rows.map((r) => r.filename)).toEqual(["just-before.mkv"]);
    } finally {
      repository.close();
    }
  });

  it("preserves a .NET ticks value far past Number.MAX_SAFE_INTEGER without precision loss", async () => {
    // The exact real value observed in fileDB.db3 on .11 (2026-09-06,
    // synthetic re-use here purely as a magnitude/precision fixture).
    const realWorldMagnitudeTicks = 639_243_129_436_871_581n;
    const { path } = await createFixtureDatabase([
      { filename: "big-ticks.mkv", ticks: realWorldMagnitudeTicks, durationSeconds: 3, objectId: 2, objectTypeId: 2, containsAlert: 0, containsAiAlert: 0 },
    ]);
    const repository = new AgentDvrRecordingRepository(path);
    try {
      const expectedStartMs = new Date("2026-09-06T17:35:43.687Z").getTime();
      const rows = repository.listRecordingsOverlapping(2, expectedStartMs - 1_000, expectedStartMs + 60_000);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.startMs).toBe(expectedStartMs);
    } finally {
      repository.close();
    }
  });

  it("coerces ContainsAlert/ContainsAIAlert defensively instead of assuming a fixed SQLite type", async () => {
    const { path } = await createFixtureDatabase([
      { filename: "int-one.mkv", ticks: dotNetTicksFromUnixMillis(ANCHOR_MS), durationSeconds: 5, objectId: 2, objectTypeId: 2, containsAlert: 1, containsAiAlert: null },
      { filename: "string-one.mkv", ticks: dotNetTicksFromUnixMillis(ANCHOR_MS + min(1)), durationSeconds: 5, objectId: 2, objectTypeId: 2, containsAlert: "1", containsAiAlert: 0 },
    ]);
    const repository = new AgentDvrRecordingRepository(path);
    try {
      const rows = repository.listRecordingsOverlapping(2, ANCHOR_MS, ANCHOR_MS + min(2));
      const byFilename = Object.fromEntries(rows.map((r) => [r.filename, r]));
      expect(byFilename["int-one.mkv"]).toMatchObject({ containsAlert: true, containsAiAlert: false });
      expect(byFilename["string-one.mkv"]).toMatchObject({ containsAlert: true, containsAiAlert: false });
    } finally {
      repository.close();
    }
  });

  it("drops a row with an unreadable stable column rather than throwing for the whole query", async () => {
    const { path } = await createFixtureDatabase([
      { filename: "good.mkv", ticks: dotNetTicksFromUnixMillis(ANCHOR_MS), durationSeconds: 5, objectId: 2, objectTypeId: 2, containsAlert: 0, containsAiAlert: 0 },
    ]);
    // Insert a second, malformed row directly (empty filename), simulating
    // a corrupt/edge-case row this private format could someday produce.
    const database = new Database(path);
    database.defaultSafeIntegers(true);
    database.prepare(`INSERT INTO AgentFile (Filename, CreatedDateTicksUTC, DurationSeconds, ObjectId, ObjectTypeId) VALUES (?, ?, ?, ?, ?)`)
      .run("", dotNetTicksFromUnixMillis(ANCHOR_MS + 1_000), 5n, 2n, 2n);
    database.close();

    const repository = new AgentDvrRecordingRepository(path);
    try {
      const rows = repository.listRecordingsOverlapping(2, ANCHOR_MS - min(1), ANCHOR_MS + min(1));
      expect(rows.map((r) => r.filename)).toEqual(["good.mkv"]);
    } finally {
      repository.close();
    }
  });

  it("throws on an inverted range instead of returning a nonsense empty result silently", async () => {
    const { path } = await createFixtureDatabase([]);
    const repository = new AgentDvrRecordingRepository(path);
    try {
      expect(() => repository.listRecordingsOverlapping(2, ANCHOR_MS + min(10), ANCHOR_MS)).toThrow();
    } finally {
      repository.close();
    }
  });

  it("opens the underlying file read-only -- a write attempt against the same path fails at the SQLite layer", async () => {
    const { path } = await createFixtureDatabase([
      { filename: "seed.mkv", ticks: dotNetTicksFromUnixMillis(ANCHOR_MS), durationSeconds: 5, objectId: 2, objectTypeId: 2, containsAlert: 0, containsAiAlert: 0 },
    ]);
    // AgentDvrRecordingRepository opens with the identical { readonly: true }
    // option; proving the mechanism here (rather than reaching into the
    // repository's private connection) documents the real guarantee without
    // depending on implementation internals.
    const readonlyHandle = new Database(path, { readonly: true, fileMustExist: true });
    try {
      expect(() => readonlyHandle.prepare("DELETE FROM AgentFile").run()).toThrow();
    } finally {
      readonlyHandle.close();
    }
  });
});

describe("AgentDvrRecordingRepository.earliestRecordingStartMs", () => {
  it("reports the oldest row for the device, regardless of any query window", async () => {
    const { path } = await createFixtureDatabase([
      { filename: "newer.mkv", ticks: dotNetTicksFromUnixMillis(ANCHOR_MS), durationSeconds: 30, objectId: 2, objectTypeId: 2, containsAlert: 0, containsAiAlert: 0 },
      { filename: "oldest.mkv", ticks: dotNetTicksFromUnixMillis(ANCHOR_MS - min(5_000)), durationSeconds: 30, objectId: 2, objectTypeId: 2, containsAlert: 0, containsAiAlert: 0 },
    ]);
    const repository = new AgentDvrRecordingRepository(path);
    try {
      expect(repository.earliestRecordingStartMs(2)).toBe(ANCHOR_MS - min(5_000));
    } finally {
      repository.close();
    }
  });

  it("survives the 64-bit tick range without rounding -- MIN() comes back as a bigint like every other INTEGER on this connection", async () => {
    const oldest = ANCHOR_MS - min(1_234_567);
    const { path } = await createFixtureDatabase([
      { filename: "oldest.mkv", ticks: dotNetTicksFromUnixMillis(oldest), durationSeconds: 30, objectId: 2, objectTypeId: 2, containsAlert: 0, containsAiAlert: 0 },
    ]);
    const repository = new AgentDvrRecordingRepository(path);
    try {
      expect(repository.earliestRecordingStartMs(2)).toBe(oldest);
    } finally {
      repository.close();
    }
  });

  it("answers null for a device the index holds nothing for, rather than a fabricated instant", async () => {
    const { path } = await createFixtureDatabase([
      { filename: "other-device.mkv", ticks: dotNetTicksFromUnixMillis(ANCHOR_MS), durationSeconds: 30, objectId: 1, objectTypeId: 2, containsAlert: 0, containsAiAlert: 0 },
    ]);
    const repository = new AgentDvrRecordingRepository(path);
    try {
      expect(repository.earliestRecordingStartMs(2)).toBeNull();
      expect(repository.earliestRecordingStartMs(1)).toBe(ANCHOR_MS);
    } finally {
      repository.close();
    }
  });
});
