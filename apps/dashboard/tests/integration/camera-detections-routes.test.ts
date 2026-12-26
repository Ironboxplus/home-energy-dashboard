import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// Reads go through the serve* functions (the route exports sit behind
// requireCameraAccess and answer 401 here, checked in the last test); PUT goes
// through the real handler and its real ingest-token guard.
import { GET as getRoute, PUT, serveCameraDetections } from "@/app/api/v1/camera/detections/route";
import { GET as streamRoute, serveCameraDetectionStream } from "@/app/api/v1/camera/detections/stream/route";
import { cameraDetectionScopeEntries } from "@/server/services/camera-detections";
import { requestId } from "@/server/observability/request-id";

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };
const INGEST_TOKEN = "test-only-ingest-token-not-a-real-secret";
const URL_ = "http://localhost/api/v1/camera/detections";

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "camera-detections-routes-"));
  temporaryDirectories.push(directory);
  process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
  const tokenPath = join(directory, "ingest-token.txt");
  await writeFile(tokenPath, INGEST_TOKEN);
  process.env.CAMERA_NARRATIVE_INGEST_TOKEN_FILE = tokenPath;
});

afterEach(async () => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

const DAY_START = "2026-10-07T16:00:00.000Z"; // 2026-10-08 00:00 Asia/Shanghai
const DAY_END = "2026-10-08T16:00:00.000Z";
const NEXT_DAY_END = "2026-10-09T16:00:00.000Z";

function mark(startIso: string, seconds = 30, extra: Record<string, unknown> = {}) {
  const startMs = Date.parse(startIso);
  const at = (ms: number) => new Date(ms).toISOString();
  return {
    start: at(startMs), end: at(startMs + seconds * 1000), instant: at(startMs + Math.floor(seconds / 3) * 1000),
    patterns: ["person"], reason: "有人出现", confidence: 0.9, frame_filename: `yolo_2_${startIso.replace(/[:.]/g, "-")}.jpg`, ...extra,
  };
}

function put(body: unknown, token: string | null = INGEST_TOKEN) {
  return PUT(new Request(URL_, {
    method: "PUT",
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

const day = (marks: unknown[], from = DAY_START, to = DAY_END) => ({ object_id: 2, day_start: from, day_end: to, model_version: "test-model+rules-v1", marks });
const read = (start: string, end: string) => serveCameraDetections(new Request(`${URL_}?object_id=2&start=${start}&end=${end}`), requestId());

describe("PUT /api/v1/camera/detections", () => {
  it("rejects a request with no or the wrong token (403)", async () => {
    expect((await put(day([]), null)).status).toBe(403);
    expect((await put(day([]), "definitely-not-the-real-token")).status).toBe(403);
  });

  it("answers 503 when the ingest token is not configured, instead of accepting the write", async () => {
    delete process.env.CAMERA_NARRATIVE_INGEST_TOKEN_FILE;
    expect((await put(day([]))).status).toBe(503);
  });

  it("rejects malformed bodies with 400", async () => {
    expect((await put("{not json")).status).toBe(400);
    expect((await put(day([mark("2026-10-08T02:00:00.000Z", 30, { patterns: ["vehicle"] })]))).status).toBe(400);
    expect((await put(day([mark("2026-10-08T02:00:00.000Z", 30, { reason: "有".repeat(81) })]))).status).toBe(400);
    expect((await put({ ...day([]), extra: true })).status).toBe(400);
    // a label that is not true of the episode is refused, not stored
    expect((await put(day([mark("2026-10-08T09:29:00.000Z", 120, { patterns: ["person", "person_night"], reason: "夜间有人" })]))).status).toBe(400);
    expect((await put(day([mark("2026-10-08T02:00:00.000Z", 30, { patterns: ["person", "person_linger"], reason: "有人出现 · 停留约 1 分钟" })]))).status).toBe(400);
    // a mark that starts outside the day it is written for would never be replaced again
    expect((await put(day([mark("2026-10-08T16:00:00.000Z")]))).status).toBe(400);
  });

  it("stores a day and reads it back without any file name", async () => {
    const first = mark("2026-10-08T02:00:00.000Z", 90, { patterns: ["person", "person_linger"], reason: "有人出现 · 停留约 2 分钟" });
    const second = mark("2026-10-08T14:00:00.000Z", 20, { patterns: ["person", "person_night"], reason: "夜间有人" });
    const response = await put(day([second, first]));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, stored: 2 });

    const read200 = await read(DAY_START, DAY_END);
    expect(read200.status).toBe(200);
    const body = await read200.json() as { marks: Array<Record<string, unknown>> };
    expect(body.marks.map((m) => m.start)).toEqual([first.start, second.start]);
    expect(body.marks[0]).toEqual({ start: first.start, end: first.end, instant: first.instant, patterns: ["person", "person_linger"], reason: first.reason, confidence: 0.9 });
    expect(JSON.stringify(body)).not.toContain("yolo_2_");
    expect(JSON.stringify(body)).not.toContain("frame_filename");
  });

  it("replaces the whole day: a mark the new run no longer has disappears, a new one appears", async () => {
    const a = mark("2026-10-08T02:00:00.000Z");
    const b = mark("2026-10-08T03:00:00.000Z");
    const c = mark("2026-10-08T04:00:00.000Z");
    await put(day([a, b]));
    await put(day([b, c]));
    const body = await (await read(DAY_START, DAY_END)).json() as { marks: Array<{ start: string }> };
    expect(body.marks.map((m) => m.start)).toEqual([b.start, c.start]);
  });

  it("an empty day clears that day", async () => {
    await put(day([mark("2026-10-08T02:00:00.000Z")]));
    await put(day([]));
    expect(((await (await read(DAY_START, DAY_END)).json()) as { marks: unknown[] }).marks).toEqual([]);
  });

  it("never deletes another day's marks", async () => {
    const yesterday = mark("2026-10-07T10:00:00.000Z");
    const today = mark("2026-10-08T10:00:00.000Z");
    const tomorrow = mark("2026-10-09T10:00:00.000Z");
    await put(day([yesterday], "2026-10-06T16:00:00.000Z", DAY_START));
    await put(day([tomorrow], DAY_END, NEXT_DAY_END));
    await put(day([today]));
    await put(day([]));   // clear today only
    const all = await (await read("2026-10-06T16:00:00.000Z", NEXT_DAY_END)).json() as { marks: Array<{ start: string }> };
    expect(all.marks.map((m) => m.start)).toEqual([yesterday.start, tomorrow.start]);
  });

  it("a rejected body changes nothing (the replace is one transaction)", async () => {
    const keep = mark("2026-10-08T02:00:00.000Z");
    await put(day([keep]));
    // second mark has an invalid pattern: the whole PUT is refused, the old day stays
    expect((await put(day([mark("2026-10-08T03:00:00.000Z"), mark("2026-10-08T04:00:00.000Z", 30, { patterns: ["vehicle"] })]))).status).toBe(400);
    expect(((await (await read(DAY_START, DAY_END)).json()) as { marks: unknown[] }).marks).toHaveLength(1);
  });

  it("a wrongly labelled mark is refused with its issue named, and the stored day is untouched", async () => {
    const keep = mark("2026-10-08T02:00:00.000Z");
    await put(day([keep]));
    const night = await put(day([mark("2026-10-08T09:29:00.000Z", 120, { patterns: ["person", "person_night"] })]));
    expect(night.status).toBe(400);
    const linger = await put(day([mark("2026-10-08T09:29:00.000Z", 59, { patterns: ["person", "person_linger"] })]));
    expect(linger.status).toBe(400);
    // both labels true: accepted
    expect((await put(day([mark("2026-10-08T14:00:00.000Z", 61, { patterns: ["person", "person_linger", "person_night"], reason: "夜间有人 · 停留约 1 分钟" })]))).status).toBe(200);
    expect(((await (await read(DAY_START, DAY_END)).json()) as { marks: unknown[] }).marks).toHaveLength(1);
    // the old day was replaced only by the last, valid PUT
    const stored = await (await read(DAY_START, DAY_END)).json() as { marks: Array<{ start: string }> };
    expect(stored.marks[0]!.start).toBe("2026-10-08T14:00:00.000Z");
  });

  it("normalises instants so an offset-less millisecond form reads back identically", async () => {
    const odd = mark("2026-10-08T02:00:00.000Z", 30, { start: "2026-10-08T02:00:00Z", end: "2026-10-08T02:00:30Z", instant: "2026-10-08T02:00:10Z" });
    expect((await put(day([odd]))).status).toBe(200);
    const body = await (await read(DAY_START, DAY_END)).json() as { marks: Array<{ start: string; end: string }> };
    expect(body.marks[0]).toMatchObject({ start: "2026-10-08T02:00:00.000Z", end: "2026-10-08T02:00:30.000Z" });
  });
});

describe("GET /api/v1/camera/detections", () => {
  it("validates its query", async () => {
    expect((await serveCameraDetections(new Request(`${URL_}?start=x&end=y`), requestId())).status).toBe(400);
    expect((await read(DAY_END, DAY_START)).status).toBe(400);
    expect((await read("2026-01-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z")).status).toBe(400);
  });

  it("returns a mark that began before the window but overlaps it (a midnight-crossing visit)", async () => {
    const crossing = mark("2026-10-08T15:59:40.000Z", 60);
    await put(day([crossing]));
    const nextDay = await (await read(DAY_END, NEXT_DAY_END)).json() as { marks: Array<{ start: string }> };
    expect(nextDay.marks.map((m) => m.start)).toEqual([crossing.start]);
  });

  it("requires camera access through the route export", async () => {
    expect((await getRoute(new Request(`${URL_}?start=${DAY_START}&end=${DAY_END}`))).status).toBe(401);
  });
});

describe("data-session scope", () => {
  it("has a ymark: entry per stored mark, pointing at its frame in the thumbnails source", async () => {
    const m = mark("2026-10-08T02:00:00.000Z", 30);
    await put(day([m, mark("2026-10-09T02:00:00.000Z")], DAY_START, NEXT_DAY_END));
    const entries = cameraDetectionScopeEntries(2, Date.parse(DAY_START), Date.parse(DAY_END));
    expect(entries).toEqual([{ key: `ymark:${m.instant}`, kind: "image", source: "thumbnails", path: m.frame_filename }]);
  });
});

/** Reads SSE frames off a real ReadableStream until `count` named events arrived. */
async function readEvents(reader: ReadableStreamDefaultReader<Uint8Array>, count: number) {
  const decoder = new TextDecoder();
  const events: Array<{ event: string; data: { marks?: Array<{ start: string }>; start?: string } }> = [];
  let buffer = "";
  while (events.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end;
    while ((end = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const name = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (name && data) events.push({ event: name, data: JSON.parse(data) });
    }
  }
  return events;
}

describe("GET /api/v1/camera/detections/stream", () => {
  const streamUrl = `${URL_}/stream`;
  const todayWindow = () => {
    const now = Date.now();
    return { from: new Date(now - 60 * 60_000).toISOString(), to: new Date(now + 60 * 60_000).toISOString(), now };
  };

  it("sends the last ten minutes as a snapshot, then each new fresh mark; backlog and repeats are never pushed", async () => {
    const { from, to, now } = todayWindow();
    const recent = mark(new Date(now - 4 * 60_000).toISOString(), 20);
    const older = mark(new Date(now - 30 * 60_000).toISOString(), 20);
    await put(day([older, recent], from, to));

    const controller = new AbortController();
    const response = serveCameraDetectionStream(new Request(streamUrl, { signal: controller.signal }), requestId());
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const [snapshot] = await readEvents(reader, 1);
    expect(snapshot!.event).toBe("snapshot");
    expect(snapshot!.data.marks!.map((m) => m.start)).toEqual([recent.start]); // the 30 minute old one is not in it

    // a brand-new fresh mark is pushed ...
    const fresh = mark(new Date(now - 60_000).toISOString(), 20);
    await put(day([older, recent, fresh], from, to));
    const [pushed] = await readEvents(reader, 1);
    expect(pushed!.event).toBe("mark");
    expect(pushed!.data.start).toBe(fresh.start);

    // ... a repeat of the same day pushes nothing; a backlog mark (hours old) pushes nothing; the next real one is the next event.
    const backlog = mark(new Date(now - 50 * 60_000).toISOString(), 20);
    await put(day([older, recent, fresh, backlog], from, to));
    const newest = mark(new Date(now - 10_000).toISOString(), 5);
    await put(day([older, recent, fresh, backlog, newest], from, to));
    const [next] = await readEvents(reader, 1);
    expect(next!.data.start).toBe(newest.start);

    await reader.cancel();
    controller.abort();
  });

  it("CAMERA_DETECTION_FRESH_WINDOW_SECONDS widens what the snapshot and the push count as fresh", async () => {
    process.env.CAMERA_DETECTION_FRESH_WINDOW_SECONDS = String(3 * 3600);
    const { to, now } = todayWindow();
    const from = new Date(now - 4 * 3600_000).toISOString();   // the day window must hold the old marks
    const twoHoursOld = mark(new Date(now - 2 * 3600_000).toISOString(), 20);
    await put(day([twoHoursOld], from, to));
    const controller = new AbortController();
    const response = serveCameraDetectionStream(new Request(streamUrl, { signal: controller.signal }), requestId());
    const reader = response.body!.getReader();
    const [snapshot] = await readEvents(reader, 1);
    expect(snapshot!.data.marks!.map((m) => m.start)).toEqual([twoHoursOld.start]);
    const alsoOld = mark(new Date(now - 100 * 60_000).toISOString(), 20);
    expect((await (await put(day([twoHoursOld, alsoOld], from, to)) ).json())).toMatchObject({ pushed: 1 });
    await reader.cancel();
    controller.abort();
  });

  it("requires camera access through the route export", async () => {
    expect((await streamRoute(new Request(streamUrl))).status).toBe(401);
  });
});
