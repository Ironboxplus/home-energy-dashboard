import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// GET is read through serveCameraNarrativeLiveStream (the route export sits
// behind requireCameraAccess and answers 401 here, which the last test
// checks); POST goes through the real handler and its real ingest-token guard.
import { GET, POST, serveCameraNarrativeLiveStream } from "@/app/api/v1/camera/narrative/live-stream/route";
import { requestId } from "@/server/observability/request-id";

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };
const INGEST_TOKEN = "test-only-ingest-token-not-a-real-secret";
const URL_ = "http://localhost/api/v1/camera/narrative/live-stream";

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "camera-narrative-live-stream-"));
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

/** The shape live_narrator.RequestFeed.drain() produces for one request. */
function change(id: number, overrides: Record<string, unknown> = {}) {
  const opened = 1_791_312_440_000;
  return {
    id, kind: "segment", subject_start: "2026-10-06T10:00:00.000Z", frames: 22, state: "waiting",
    opened_at: opened, sent_at: null, first_token_at: null, updated_at: opened,
    prompt_tokens: null, completion_tokens: null, text_offset: 0, text: "", ...overrides,
  };
}

function push(runId: string, events: unknown[], token = INGEST_TOKEN) {
  return POST(new Request(URL_, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ object_id: 2, run_id: runId, events }),
  }));
}

/** Reads SSE frames off a real ReadableStream until `count` named events arrived. */
async function readEvents(reader: ReadableStreamDefaultReader<Uint8Array>, count: number) {
  const decoder = new TextDecoder();
  const events: Array<{ event: string; data: unknown }> = [];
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

describe("POST /api/v1/camera/narrative/live-stream", () => {
  it("rejects a push without the ingest token", async () => {
    expect((await push("run-auth", [change(1)], "wrong-token")).status).toBe(403);
  });

  it("rejects a push that does not match the contract", async () => {
    expect((await push("run-bad", [change(1, { state: "thinking" })])).status).toBe(400);
    expect((await push("run-bad", [{ ...change(1), extra: true }])).status).toBe(400);
  });
});

describe("GET /api/v1/camera/narrative/live-stream", () => {
  it("sends the current requests, then each pushed slice as it arrives", async () => {
    const runId = `run-${Date.now()}`;
    expect((await push(runId, [change(7)])).status).toBe(200);

    const controller = new AbortController();
    const response = serveCameraNarrativeLiveStream(new Request(URL_, { signal: controller.signal }), requestId());
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const [snapshot] = await readEvents(reader, 1);
    expect(snapshot!.event).toBe("snapshot");
    expect(snapshot!.data).toMatchObject({ run_id: runId, requests: [{ id: 7, state: "waiting", text: "" }] });

    await push(runId, [change(7, { state: "streaming", sent_at: 1_791_312_441_000, first_token_at: 1_791_312_443_000, text: "一名男子" })]);
    await push(runId, [change(7, { state: "done", text_offset: 4, text: "走进院子。", completion_tokens: 9, prompt_tokens: 19_402 })]);
    const changes = await readEvents(reader, 2);
    expect(changes.map((event) => event.event)).toEqual(["changes", "changes"]);
    expect((changes[1]!.data as { events: Array<{ text_offset: number; text: string }> }).events[0]).toMatchObject({ text_offset: 4, text: "走进院子。" });

    // A panel opened now gets the whole answer in its snapshot.
    const late = serveCameraNarrativeLiveStream(new Request(URL_), requestId()).body!.getReader();
    const [lateSnapshot] = await readEvents(late, 1);
    expect(lateSnapshot!.data).toMatchObject({ requests: [{ id: 7, state: "done", text: "一名男子走进院子。", completion_tokens: 9 }] });
    await late.cancel();
    controller.abort();
  });

  it("starts over when .11 restarts with a new run id", async () => {
    await push(`old-${Date.now()}`, [change(1, { state: "streaming", text: "旧的" })]);
    const reader = serveCameraNarrativeLiveStream(new Request(URL_), requestId()).body!.getReader();
    await readEvents(reader, 1);
    const fresh = `new-${Date.now()}`;
    await push(fresh, [change(1)]);
    const [restart] = await readEvents(reader, 1);
    expect(restart!.event).toBe("snapshot");
    expect(restart!.data).toMatchObject({ run_id: fresh, requests: [{ id: 1, state: "waiting", text: "" }] });
    await reader.cancel();
  });

  it("requires camera access through the route export", async () => {
    expect((await GET(new Request(URL_))).status).toBe(401);
  });
});
