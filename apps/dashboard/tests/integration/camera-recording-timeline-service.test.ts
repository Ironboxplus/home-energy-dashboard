import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { dotNetTicksFromUnixMillis } from "@/domain/camera/dotnet-ticks";
import { getCameraRecordingTimeline } from "@/server/services/camera-recording-timeline";

const temporaryDirectories: string[] = [];

async function createFixtureDatabase(rows: Array<{ filename: string; startMs: number; durationSeconds: number; objectId: number; containsAlert?: number }>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "camera-timeline-service-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "fileDB.db3");
  const database = new Database(path);
  database.exec(`
    CREATE TABLE AgentFile (
      Filename TEXT, CreatedDateTicksUTC INTEGER, DurationSeconds INTEGER,
      ObjectId INTEGER, ObjectTypeId INTEGER, ContainsAlert INTEGER, ContainsAIAlert INTEGER
    );
  `);
  database.defaultSafeIntegers(true);
  const insert = database.prepare(`INSERT INTO AgentFile (Filename, CreatedDateTicksUTC, DurationSeconds, ObjectId, ObjectTypeId, ContainsAlert, ContainsAIAlert) VALUES (?, ?, ?, ?, ?, ?, 0)`);
  for (const row of rows) {
    insert.run(row.filename, dotNetTicksFromUnixMillis(row.startMs), BigInt(row.durationSeconds), BigInt(row.objectId), BigInt(row.objectId), BigInt(row.containsAlert ?? 0));
  }
  database.close();
  return path;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

const ANCHOR_MS = Date.UTC(2026, 8, 6, 0, 0, 0);
const min = (n: number) => n * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

describe("getCameraRecordingTimeline", () => {
  it("returns a validated timeline with segments and a gap for real, mixed data", async () => {
    const path = await createFixtureDatabase([
      { filename: "a.mkv", startMs: ANCHOR_MS, durationSeconds: 600, objectId: 2, containsAlert: 1 }, // 0-10min, alert
      { filename: "b.mkv", startMs: ANCHOR_MS + min(30), durationSeconds: 600, objectId: 2 }, // 30-40min
    ]);
    const timeline = await getCameraRecordingTimeline(path, {
      objectId: 2,
      startMs: ANCHOR_MS,
      endMs: ANCHOR_MS + min(60),
    });

    expect(timeline.object_id).toBe(2);
    expect(timeline.range).toEqual({ start: iso(ANCHOR_MS), end: iso(ANCHOR_MS + min(60)) });
    expect(timeline.segments).toEqual([
      { start: iso(ANCHOR_MS), end: iso(ANCHOR_MS + min(10)), contains_alert: true, contains_ai_alert: false },
      { start: iso(ANCHOR_MS + min(30)), end: iso(ANCHOR_MS + min(40)), contains_alert: false, contains_ai_alert: false },
    ]);
    // The gap is measured between the two segments' TRUE (rounding-margin
    // widened) coverage, not the raw stored boundaries -- see the dedicated
    // margin test below for why that distinction matters. There's also a
    // trailing gap from the end of segment b to the end of the requested range.
    expect(timeline.gaps).toEqual([
      { start: iso(ANCHOR_MS + min(10) + 2_000), end: iso(ANCHOR_MS + min(30)) },
      { start: iso(ANCHOR_MS + min(40) + 2_000), end: iso(ANCHOR_MS + min(60)) },
    ]);
  });

  it("a range with zero recordings comes back as one gap spanning the whole range -- never silently empty", async () => {
    const path = await createFixtureDatabase([]);
    const timeline = await getCameraRecordingTimeline(path, { objectId: 2, startMs: ANCHOR_MS, endMs: ANCHOR_MS + min(60) });
    expect(timeline.segments).toEqual([]);
    expect(timeline.gaps).toEqual([{ start: iso(ANCHOR_MS), end: iso(ANCHOR_MS + min(60)) }]);
  });

  it("does not report a phantom gap between two back-to-back segments despite DurationSeconds truncation", async () => {
    // A real recorder rolls from one segment straight into the next; the
    // stored (truncated) duration can make segment A's end appear a hair
    // before segment B's start even though there was no real gap. The
    // rounding margin absorbs exactly that.
    const path = await createFixtureDatabase([
      { filename: "a.mkv", startMs: ANCHOR_MS, durationSeconds: 899, objectId: 2 }, // truncated from e.g. 899.8s
      { filename: "b.mkv", startMs: ANCHOR_MS + min(15), durationSeconds: 600, objectId: 2 },
    ]);
    const timeline = await getCameraRecordingTimeline(path, { objectId: 2, startMs: ANCHOR_MS, endMs: ANCHOR_MS + min(25) });
    expect(timeline.gaps).toEqual([]);
  });

  it("produces output that satisfies the public Zod contract exactly", async () => {
    const { cameraRecordingTimelineSchema } = await import("@/contracts/camera-recordings");
    const path = await createFixtureDatabase([{ filename: "a.mkv", startMs: ANCHOR_MS, durationSeconds: 60, objectId: 2 }]);
    const timeline = await getCameraRecordingTimeline(path, { objectId: 2, startMs: ANCHOR_MS, endMs: ANCHOR_MS + min(5) });
    expect(() => cameraRecordingTimelineSchema.parse(timeline)).not.toThrow();
    // The public shape must never carry the on-disk filename.
    expect(JSON.stringify(timeline)).not.toContain("a.mkv");
  });
});

// PLAN_CAMERA.md §2.9: Agent DVR's storage GC deletes old recordings, so a
// consumer holding only `gaps` cannot tell an empty stretch from a deleted
// one. `indexed_from` is the boundary that makes the difference expressible.
describe("getCameraRecordingTimeline: indexed_from", () => {
  it("reports the oldest row the index still holds, even when it predates the query window", async () => {
    const path = await createFixtureDatabase([
      { filename: "old.mkv", startMs: ANCHOR_MS - min(10_000), durationSeconds: 30, objectId: 2 },
      { filename: "recent.mkv", startMs: ANCHOR_MS, durationSeconds: 30, objectId: 2 },
    ]);
    const timeline = await getCameraRecordingTimeline(path, { objectId: 2, startMs: ANCHOR_MS, endMs: ANCHOR_MS + min(60) });
    expect(timeline.indexed_from).toBe(iso(ANCHOR_MS - min(10_000)));
  });

  it("is null -- not omitted, not a fabricated instant -- when the index holds nothing for this device", async () => {
    const path = await createFixtureDatabase([]);
    const timeline = await getCameraRecordingTimeline(path, { objectId: 2, startMs: ANCHOR_MS, endMs: ANCHOR_MS + min(60) });
    expect(timeline.indexed_from).toBeNull();
    expect("indexed_from" in timeline).toBe(true);
  });

  it("is scoped to the requested device, not to whatever is oldest in the whole file", async () => {
    const path = await createFixtureDatabase([
      { filename: "mic.mkv", startMs: ANCHOR_MS - min(90_000), durationSeconds: 30, objectId: 1 },
      { filename: "cam.mkv", startMs: ANCHOR_MS, durationSeconds: 30, objectId: 2 },
    ]);
    const timeline = await getCameraRecordingTimeline(path, { objectId: 2, startMs: ANCHOR_MS, endMs: ANCHOR_MS + min(60) });
    expect(timeline.indexed_from).toBe(iso(ANCHOR_MS));
  });
});
