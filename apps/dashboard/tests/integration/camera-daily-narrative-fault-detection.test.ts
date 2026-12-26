import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { countQualifyingRecordings, decideDailyNarrativeStatus, type PipelineLivenessCheck } from "@/domain/camera/daily-narrative-status";
import { dotNetTicksFromUnixMillis } from "@/domain/camera/dotnet-ticks";
import { getCameraRecordingTimeline } from "@/server/services/camera-recording-timeline";

// PLAN_CAMERA.md §5.7: "把故障说成平安是这个功能最危险的失效模式." This test
// wires the real stage-2 recording timeline service (real temp SQLite,
// real AgentFile schema) directly into the daily-narrative decision, on the
// real production data path a fault day and a quiet day would actually take
// -- not a synthetic literal like the pure unit test already covers.
//
// 2026-09-08 regression #1: this file used to assert "zero recorded
// segments => fault" unconditionally (fixed by adding PipelineLivenessCheck).
//
// 2026-09-08 regression #2 (same day, team-lead's ruling): activity used to
// be driven by alertEventCount (ContainsAlert), which turned out to be
// throttled by Agent DVR's own 60s alert cooldown and unrelated to real
// motion -- see daily-narrative-status.ts's header comment for the real
// evidence. Every case below now builds qualifyingRecordingCount from real
// segment durations via countQualifyingRecordings, the same as production
// code would, instead of counting alert tags.

const HEALTHY: PipelineLivenessCheck = { reachable: true, armed: true, detectorActive: true, alertsActive: true };
const DETECTOR_DOWN: PipelineLivenessCheck = { reachable: true, armed: true, detectorActive: false, alertsActive: true };
// The real minrecordtime on the machine as of 2026-09-08 (read live from
// objects.xml in production, never hardcoded there -- see
// countQualifyingRecordings' own doc comment). Used here only as a fixed
// input to a pure function under test, the same way a literal duration is.
const MIN_RECORD_TIME_SECONDS = 15;

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

async function fixtureFileDb(rows: Array<{ startMs: number; durationSeconds: number; containsAlert: number }>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "camera-daily-fault-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "fileDB.db3");
  const database = new Database(path);
  database.exec(`CREATE TABLE AgentFile (Filename TEXT, CreatedDateTicksUTC INTEGER, DurationSeconds INTEGER, ObjectId INTEGER, ObjectTypeId INTEGER, ContainsAlert INTEGER, ContainsAIAlert INTEGER)`);
  database.defaultSafeIntegers(true);
  const insert = database.prepare(`INSERT INTO AgentFile (Filename, CreatedDateTicksUTC, DurationSeconds, ObjectId, ObjectTypeId, ContainsAlert, ContainsAIAlert) VALUES (?, ?, ?, ?, ?, ?, 0)`);
  rows.forEach((row, index) => {
    insert.run(`seg${index}.mkv`, dotNetTicksFromUnixMillis(row.startMs), BigInt(row.durationSeconds), 2n, 2n, BigInt(row.containsAlert));
  });
  database.close();
  return path;
}

const DAY_START = Date.UTC(2026, 8, 8, 0, 0, 0);
const DAY_END = DAY_START + 24 * 60 * 60_000;

function segmentDurationSeconds(segment: { start: string; end: string }): number {
  return (new Date(segment.end).getTime() - new Date(segment.start).getTime()) / 1000;
}

async function decideAgainstRealTimeline(
  rows: Array<{ startMs: number; durationSeconds: number; containsAlert: number }>,
  liveness: PipelineLivenessCheck,
  minRecordTimeSeconds = MIN_RECORD_TIME_SECONDS,
) {
  const path = await fixtureFileDb(rows);
  const timeline = await getCameraRecordingTimeline(path, { objectId: 2, startMs: DAY_START, endMs: DAY_END });
  return decideDailyNarrativeStatus(
    {
      hasAnyRecording: timeline.segments.length > 0,
      alertEventCount: timeline.segments.filter((segment) => segment.contains_alert).length,
      qualifyingRecordingCount: countQualifyingRecordings(timeline.segments.map(segmentDurationSeconds), minRecordTimeSeconds),
    },
    liveness,
  );
}

describe("daily narrative status against the real recording timeline", () => {
  // --- regression #1's previously-wrong cells ---

  it("[fixed cell] zero recorded segments + a healthy live pipeline is a genuine quiet day, never a fabricated fault", async () => {
    const decision = await decideAgainstRealTimeline([], HEALTHY);
    expect(decision).toEqual({ status: "reported", hasActivity: false });
  });

  it("[fixed cell] a real recording exists but the detector is confirmed down live -- must be a fault, never 'no activity today'", async () => {
    const decision = await decideAgainstRealTimeline(
      [{ startMs: DAY_START + 3600_000, durationSeconds: 600, containsAlert: 0 }],
      DETECTOR_DOWN,
    );
    expect(decision.status).toBe("fault");
  });

  it("zero recorded segments AND the detector is down live is still a fault (both signals agree)", async () => {
    const decision = await decideAgainstRealTimeline([], DETECTOR_DOWN);
    expect(decision.status).toBe("fault");
  });

  // --- regression #2's previously-wrong cell: real evidence, real SQLite,
  // real duration truncation, not a hand-built qualifyingRecordingCount ---

  it("[fixed cell] one visit produces two segments 25s apart, only one alert-tagged (Agent DVR's real 60s alert cooldown) -- still reported as activity", async () => {
    // Mirrors the real 2026-09-08 finding exactly: the untagged segment had
    // the HIGHER MaxAlarm score of the two, proving this is a cooldown
    // artifact, not a case where nothing happened.
    const decision = await decideAgainstRealTimeline(
      [
        { startMs: DAY_START + 3600_000, durationSeconds: 16, containsAlert: 1 },
        { startMs: DAY_START + 3600_000 + 25_000, durationSeconds: 19, containsAlert: 0 },
      ],
      HEALTHY,
    );
    expect(decision).toEqual({ status: "reported", hasActivity: true });
  });

  it("[boundary] a real 15s recording (DurationSeconds already truncated to an integer by Agent DVR) qualifies at minrecordtime=15", async () => {
    const decision = await decideAgainstRealTimeline([{ startMs: DAY_START + 3600_000, durationSeconds: 15, containsAlert: 0 }], HEALTHY);
    expect(decision).toEqual({ status: "reported", hasActivity: true });
  });

  it("[boundary] a real 14s recording still qualifies at minrecordtime=15 -- the whole reason for the -1 truncation margin", async () => {
    const decision = await decideAgainstRealTimeline([{ startMs: DAY_START + 3600_000, durationSeconds: 14, containsAlert: 0 }], HEALTHY);
    expect(decision).toEqual({ status: "reported", hasActivity: true });
  });

  it("[boundary] a real 13s recording does NOT qualify at minrecordtime=15", async () => {
    const decision = await decideAgainstRealTimeline([{ startMs: DAY_START + 3600_000, durationSeconds: 13, containsAlert: 0 }], HEALTHY);
    expect(decision).toEqual({ status: "reported", hasActivity: false });
  });

  it("the two known manual-test artifacts (6s and 3s) are excluded and do not count as activity", async () => {
    const decision = await decideAgainstRealTimeline(
      [
        { startMs: DAY_START + 3600_000, durationSeconds: 6, containsAlert: 0 },
        { startMs: DAY_START + 7200_000, durationSeconds: 3, containsAlert: 0 },
      ],
      HEALTHY,
    );
    expect(decision).toEqual({ status: "reported", hasActivity: false });
  });

  it("a day with real qualifying recordings but zero alert tags is still reported activity (not driven by alertEventCount)", async () => {
    const decision = await decideAgainstRealTimeline(
      [
        { startMs: DAY_START + 3600_000, durationSeconds: 600, containsAlert: 0 },
        { startMs: DAY_START + 7200_000, durationSeconds: 600, containsAlert: 0 },
      ],
      HEALTHY,
    );
    expect(decision).toEqual({ status: "reported", hasActivity: true });
  });

  it("a day where recording covers only part of the window is still reported, not a fault -- partial coverage is not zero coverage", async () => {
    // A late Agent DVR start (e.g. the service restarted mid-morning) leaves
    // a real, large gap but is not the same fact as "never recorded at all".
    const path = await fixtureFileDb([{ startMs: DAY_START + 10 * 3600_000, durationSeconds: 300, containsAlert: 0 }]);
    const timeline = await getCameraRecordingTimeline(path, { objectId: 2, startMs: DAY_START, endMs: DAY_END });
    expect(timeline.gaps.length).toBeGreaterThan(0); // the honest partial-coverage gap is still reported elsewhere
    const decision = decideDailyNarrativeStatus(
      {
        hasAnyRecording: timeline.segments.length > 0,
        alertEventCount: timeline.segments.filter((segment) => segment.contains_alert).length,
        qualifyingRecordingCount: countQualifyingRecordings(timeline.segments.map(segmentDurationSeconds), MIN_RECORD_TIME_SECONDS),
      },
      HEALTHY,
    );
    expect(decision.status).toBe("reported");
  });

  it("an unreachable liveness check is a fault regardless of what the real recording timeline shows", async () => {
    const decision = await decideAgainstRealTimeline(
      [{ startMs: DAY_START + 3600_000, durationSeconds: 600, containsAlert: 1 }],
      { reachable: false },
    );
    expect(decision.status).toBe("fault");
  });
});
