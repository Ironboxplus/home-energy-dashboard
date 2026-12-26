import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { CameraNarrativeRepository } from "@/server/db/repositories/camera-narrative-repository";

const temporaryDirectories: string[] = [];
const openDatabases: Array<{ close(): void }> = [];
afterEach(async () => {
  // Windows holds an exclusive lock on WAL-mode files until close() runs --
  // deleting the directory first (as sqlite-energy-repository.test.ts's own
  // pattern warns) fails with EBUSY, unlike POSIX where an unlinked-but-open
  // file just quietly disappears once the handle closes.
  openDatabases.splice(0).forEach((database) => database.close());
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

async function freshRepository(): Promise<CameraNarrativeRepository> {
  const directory = await mkdtemp(join(tmpdir(), "camera-narrative-db-"));
  temporaryDirectories.push(directory);
  const database = createDatabase(join(directory, "home-energy.db"));
  openDatabases.push(database);
  migrateDatabase(database, join(process.cwd(), "migrations"));
  return new CameraNarrativeRepository(database);
}

const NOW = new Date().toISOString();

describe("CameraNarrativeRepository on a real disk database", () => {
  it("upserts an event narrative idempotently on (object_id, event_start)", async () => {
    const repository = await freshRepository();
    repository.upsertEvent({ objectId: 2, eventStart: "2026-09-08T01:00:00.000Z", eventEnd: "2026-09-08T01:00:10.000Z", summary: "有人经过", confidence: 0.7, thumbnailFilename: "2_2026-09-08T01-00-00-000Z.jpg", modelVersion: "v1", generatedAt: NOW });
    // Re-running the batch job for the same event (e.g. after a model
    // upgrade) must replace the row, not create a second one.
    repository.upsertEvent({ objectId: 2, eventStart: "2026-09-08T01:00:00.000Z", eventEnd: "2026-09-08T01:00:12.000Z", summary: "有人经过，停留几秒", confidence: 0.9, thumbnailFilename: "2_2026-09-08T01-00-00-000Z-v2.jpg", modelVersion: "v2", generatedAt: NOW });
    const rows = repository.listEvents(2, "2026-09-08T00:00:00.000Z", "2026-09-08T23:59:59.000Z");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ summary: "有人经过，停留几秒", modelVersion: "v2", thumbnailFilename: "2_2026-09-08T01-00-00-000Z-v2.jpg" });
  });

  it("replaces the partial rows a longer visit now covers", async () => {
    const repository = await freshRepository();
    const row = (objectId: number, start: string, end: string, summary: string) =>
      ({ objectId, eventStart: start, eventEnd: end, summary, confidence: null, thumbnailFilename: null, modelVersion: "v1", generatedAt: NOW });
    // 2026-10-09 20:00-20:45 as it was stored when a 20-minute cap split it
    // in three, plus a visit well after it and a camera that is not this one.
    repository.upsertEvent(row(2, "2026-10-09T12:00:00.000Z", "2026-10-09T12:15:00.000Z", "前十五分钟"));
    repository.upsertEvent(row(2, "2026-10-09T12:15:00.000Z", "2026-10-09T12:30:00.000Z", "中间十五分钟"));
    repository.upsertEvent(row(2, "2026-10-09T12:30:00.000Z", "2026-10-09T12:45:00.000Z", "后十五分钟"));
    repository.upsertEvent(row(2, "2026-10-09T13:30:00.000Z", "2026-10-09T13:40:00.000Z", "之后的另一次来访"));
    repository.upsertEvent(row(3, "2026-10-09T12:15:00.000Z", "2026-10-09T12:30:00.000Z", "别的摄像头"));
    // The whole visit, narrated once.
    repository.upsertEvent(row(2, "2026-10-09T12:00:00.000Z", "2026-10-09T12:45:00.000Z", "整段四十五分钟的活动"));
    expect(repository.listEvents(2, "2026-10-09T00:00:00.000Z", "2026-10-10T00:00:00.000Z").map((event) => event.summary))
      .toEqual(["之后的另一次来访", "整段四十五分钟的活动"]);
    expect(repository.listEvents(3, "2026-10-09T00:00:00.000Z", "2026-10-10T00:00:00.000Z")).toHaveLength(1);
  });

  it("ignores a shorter or covered repost of a visit that is already stored longer", async () => {
    const repository = await freshRepository();
    const row = (start: string, end: string, summary: string) =>
      ({ objectId: 2, eventStart: start, eventEnd: end, summary, confidence: null, thumbnailFilename: null, modelVersion: "v1", generatedAt: NOW });
    repository.upsertEvent(row("2026-10-09T12:00:00.000Z", "2026-10-09T12:45:00.000Z", "整段"));
    // A visit still growing reposted late, and a stale piece of it.
    repository.upsertEvent(row("2026-10-09T12:00:00.000Z", "2026-10-09T12:20:00.000Z", "只有前二十分钟"));
    repository.upsertEvent(row("2026-10-09T12:15:00.000Z", "2026-10-09T12:30:00.000Z", "中间一段"));
    expect(repository.listEvents(2, "2026-10-09T00:00:00.000Z", "2026-10-10T00:00:00.000Z"))
      .toMatchObject([{ eventStart: "2026-10-09T12:00:00.000Z", eventEnd: "2026-10-09T12:45:00.000Z", summary: "整段" }]);
    // Same end re-narrated (a model upgrade) still replaces; a longer end still grows it.
    repository.upsertEvent(row("2026-10-09T12:00:00.000Z", "2026-10-09T12:45:00.000Z", "重新叙述"));
    repository.upsertEvent(row("2026-10-09T12:00:00.000Z", "2026-10-09T13:00:00.000Z", "更长"));
    expect(repository.listEvents(2, "2026-10-09T00:00:00.000Z", "2026-10-10T00:00:00.000Z"))
      .toMatchObject([{ eventEnd: "2026-10-09T13:00:00.000Z", summary: "更长" }]);
  });

  it("lets a re-narrated visit supersede every overlapping row, including one that runs past its end", async () => {
    const repository = await freshRepository();
    const row = (start: string, end: string, summary: string) =>
      ({ objectId: 2, eventStart: start, eventEnd: end, summary, confidence: null, thumbnailFilename: null, modelVersion: "v1", generatedAt: NOW });
    repository.upsertEvent(row("2026-10-09T12:30:00.000Z", "2026-10-09T13:10:00.000Z", "越过末尾的一行"));
    repository.upsertEvent(row("2026-10-09T12:00:00.000Z", "2026-10-09T12:45:00.000Z", "整段"));
    repository.upsertEvent(row("2026-10-09T15:00:00.000Z", "2026-10-09T15:10:00.000Z", "无关的另一次"));
    expect(repository.listEvents(2, "2026-10-09T00:00:00.000Z", "2026-10-10T00:00:00.000Z").map((event) => event.summary))
      .toEqual(["无关的另一次", "整段"]);
  });

  it("keeps neighbours that only touch the written visit's span", async () => {
    const repository = await freshRepository();
    const row = (start: string, end: string, summary: string) =>
      ({ objectId: 2, eventStart: start, eventEnd: end, summary, confidence: null, thumbnailFilename: null, modelVersion: "v1", generatedAt: NOW });
    repository.upsertEvent(row("2026-10-09T12:00:00.000Z", "2026-10-09T12:20:00.000Z", "前一次"));
    repository.upsertEvent(row("2026-10-09T12:40:00.000Z", "2026-10-09T13:00:00.000Z", "后一次"));
    // Ends exactly where the next begins and starts exactly where the previous ends.
    repository.upsertEvent(row("2026-10-09T12:20:00.000Z", "2026-10-09T12:40:00.000Z", "中间一次"));
    expect(repository.listEvents(2, "2026-10-09T00:00:00.000Z", "2026-10-10T00:00:00.000Z").map((event) => event.summary))
      .toEqual(["后一次", "中间一次", "前一次"]);
  });

  it("accepts the shifted visits of a night after a recorder-cut chain merged earlier pieces (2026-10-09)", async () => {
    const repository = await freshRepository();
    const day = "2026-10-09T";
    const row = (start: string, end: string, summary: string) =>
      ({ objectId: 2, eventStart: `${day}${start}Z`, eventEnd: `${day}${end}Z`, summary, confidence: null, thumbnailFilename: null, modelVersion: "v1", generatedAt: NOW });
    // The rows production held before the chain was posted: the cut files'
    // own pieces, then the night's 20-minute visits.
    const old: Array<[string, string]> = [
      ["11:15:49.000", "11:30:49.000"], ["11:30:49.000", "11:45:50.000"], ["11:45:52.000", "12:00:52.000"],
      ["12:00:53.000", "12:15:53.000"], ["12:15:55.000", "12:30:55.000"],
      ["12:30:57.003", "12:50:52.602"], ["12:51:18.578", "13:11:07.814"], ["13:11:34.945", "13:31:23.718"],
      ["13:31:26.855", "13:50:59.173"], ["13:51:18.654", "14:11:07.656"], ["14:11:34.751", "14:31:23.131"],
      ["14:31:51.178", "14:51:38.896"], ["14:52:06.945", "15:11:55.006"], ["15:11:55.841", "15:31:23.044"],
      ["15:31:49.009", "15:51:42.203"], ["15:52:06.205", "16:11:55.504"], ["16:12:21.266", "16:32:10.341"],
    ];
    for (const [start, end] of old) repository.upsertEvent(row(start, end, `旧 ${start}`));
    // The chain, then the visits the new rule cuts from 12:48:35 on.
    repository.upsertEvent(row("11:15:49.000", "12:48:28.000", "整段连续的活动"));
    const shifted: Array<[string, string]> = Array.from({ length: 12 }, (_, index) => {
      const at = (offsetSeconds: number) => new Date(Date.parse(`${day}12:48:35.000Z`) + offsetSeconds * 1000).toISOString().slice(11, 23);
      return [at(index * 1210), at(index * 1210 + 1195)];
    });
    for (const [start, end] of shifted) repository.upsertEvent(row(start, end, `新 ${start}`));

    const rows = repository.listEvents(2, `${day}00:00:00.000Z`, "2026-10-10T00:00:00.000Z").reverse();
    expect(rows).toHaveLength(1 + shifted.length);
    expect(rows[0]).toMatchObject({ eventStart: `${day}11:15:49.000Z`, eventEnd: `${day}12:48:28.000Z`, summary: "整段连续的活动" });
    expect(rows.slice(1).map((event) => event.eventStart)).toEqual(shifted.map(([start]) => `${day}${start}Z`));
    for (let index = 1; index < rows.length; index += 1) {
      expect(rows[index]!.eventStart > rows[index - 1]!.eventEnd).toBe(true); // nothing overlaps
    }
  });

  it("stores a genuine model non-answer as null, not an invented value", async () => {
    const repository = await freshRepository();
    repository.upsertEvent({ objectId: 2, eventStart: "2026-09-08T02:00:00.000Z", eventEnd: "2026-09-08T02:00:05.000Z", summary: null, confidence: null, thumbnailFilename: null, modelVersion: "v1", generatedAt: NOW });
    const [row] = repository.listEvents(2, "2026-09-08T00:00:00.000Z", "2026-09-08T23:59:59.000Z");
    expect(row?.summary).toBeNull();
    expect(row?.confidence).toBeNull();
    expect(row?.thumbnailFilename).toBeNull();
  });

  it("only returns events inside the requested window", async () => {
    const repository = await freshRepository();
    repository.upsertEvent({ objectId: 2, eventStart: "2026-09-07T01:00:00.000Z", eventEnd: "2026-09-07T01:00:05.000Z", summary: "昨天", confidence: null, thumbnailFilename: null, modelVersion: "v1", generatedAt: NOW });
    repository.upsertEvent({ objectId: 2, eventStart: "2026-09-08T01:00:00.000Z", eventEnd: "2026-09-08T01:00:05.000Z", summary: "今天", confidence: null, thumbnailFilename: null, modelVersion: "v1", generatedAt: NOW });
    const rows = repository.listEvents(2, "2026-09-08T00:00:00.000Z", "2026-09-08T23:59:59.000Z");
    expect(rows.map((row) => row.summary)).toEqual(["今天"]);
  });

  it("upserts a daily narrative idempotently on (object_id, date), and getDaily returns null before any row exists", async () => {
    const repository = await freshRepository();
    expect(repository.getDaily(2, "2026-09-08")).toBeNull();
    repository.upsertDaily({ objectId: 2, date: "2026-09-08", status: "reported", summary: "今天一天没有活动。", modelVersion: "v1", generatedAt: NOW });
    repository.upsertDaily({ objectId: 2, date: "2026-09-08", status: "reported", summary: "上午有人来过一次。", modelVersion: "v2", generatedAt: NOW });
    expect(repository.getDaily(2, "2026-09-08")).toMatchObject({ summary: "上午有人来过一次。", modelVersion: "v2" });
  });

  it("stores a fault row with a null model_version, distinct from a reported row", async () => {
    const repository = await freshRepository();
    repository.upsertDaily({ objectId: 2, date: "2026-09-08", status: "fault", summary: "今天没有任何录像文件，疑似侦测或录像链路中断。", modelVersion: null, generatedAt: NOW });
    const row = repository.getDaily(2, "2026-09-08");
    expect(row).toMatchObject({ status: "fault", modelVersion: null });
  });

  describe("findThumbnailFilename (PLAN_CAM_PLAYBACK_UI.md §2 -- the thumbnail route's only lookup)", () => {
    it("finds the filename for an exact (object_id, event_start) match", async () => {
      const repository = await freshRepository();
      repository.upsertEvent({ objectId: 2, eventStart: "2026-09-17T01:00:00.000Z", eventEnd: "2026-09-17T01:00:10.000Z", summary: "有人经过", confidence: 0.7, thumbnailFilename: "2_2026-09-17_01-00-00_000.jpg", modelVersion: "v1", generatedAt: NOW });
      expect(repository.findThumbnailFilename(2, "2026-09-17T01:00:00.000Z")).toBe("2_2026-09-17_01-00-00_000.jpg");
    });

    it("returns null when nobody has ever narrated that instant", async () => {
      const repository = await freshRepository();
      expect(repository.findThumbnailFilename(2, "2026-09-17T01:00:00.000Z")).toBeNull();
    });

    it("returns null when the row exists but the VLM batch job stored no frame for it", async () => {
      const repository = await freshRepository();
      repository.upsertEvent({ objectId: 2, eventStart: "2026-09-17T02:00:00.000Z", eventEnd: "2026-09-17T02:00:05.000Z", summary: "有人经过", confidence: 0.6, thumbnailFilename: null, modelVersion: "v1", generatedAt: NOW });
      expect(repository.findThumbnailFilename(2, "2026-09-17T02:00:00.000Z")).toBeNull();
    });

    it("does not match a different object_id at the same instant", async () => {
      const repository = await freshRepository();
      repository.upsertEvent({ objectId: 2, eventStart: "2026-09-17T03:00:00.000Z", eventEnd: "2026-09-17T03:00:05.000Z", summary: "有人经过", confidence: 0.6, thumbnailFilename: "2_2026-09-17_03-00-00_000.jpg", modelVersion: "v1", generatedAt: NOW });
      expect(repository.findThumbnailFilename(1, "2026-09-17T03:00:00.000Z")).toBeNull();
    });
  });
});
