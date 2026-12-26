import { afterEach, beforeEach, describe, expect, it } from "vitest";
import process from "node:process";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AddressInfo } from "node:net";
import { cameraRecordingTimelineSchema } from "@/contracts/camera-recordings";
import { agentDvrEventTicks } from "../support/agent-dvr-ticks";
import { serveCameraRecordings } from "@/app/api/v1/camera/recordings/route";
import { requestId } from "@/server/observability/request-id";

// PLAN_REF.MD §2 (pivot to /q/getEvents after the .11-push-bridge design was
// abandoned): a real local HTTP server standing in for Agent DVR, same
// discipline as camera-signal-route.test.ts's own header comment -- what's
// under test is precisely that this path makes a real HTTP request against a
// real server and translates its outcome correctly, which a stubbed fetch
// cannot prove.

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };
let upstream: Server | null = null;

interface FakeEventRow {
  fn: string;
  c: string; // .NET ticks, as a string -- matches the real server's observed shape
  d: number;
  dd: number;
  ca: number;
  ai: number;
}

interface FakeAgentDvrOptions {
  readonly username: string;
  readonly password: string;
  readonly rows: readonly FakeEventRow[]; // newest-first, matching the real server's observed order
  readonly pageSize: number;
  /** ms to wait before responding -- used to exercise the client's own timeout. */
  readonly delayMs?: number;
  /**
   * How the page is wrapped on the wire. Default `"envelope"` -- `{"events":
   * [...]}` -- because that is what the REAL `.11` server returns, measured
   * from inside the production container on 2026-09-11 (1336 rows for this
   * camera). Every fixture in this repo previously emitted a BARE ARRAY,
   * copied from the endpoint's own one-line summary ("Return json array"),
   * and so did the client's assertion -- which is exactly why a suite this
   * thorough still shipped a route that answered 503 on every single
   * production request. A fixture that agrees with the code's assumption
   * cannot test the assumption.
   */
  readonly bodyShape?: "envelope" | "bare-array" | "unrecognised";
}

async function startFakeAgentDvr(options: FakeAgentDvrOptions): Promise<string> {
  upstream = createServer((incoming, response) => {
    const url = new URL(incoming.url ?? "", "http://127.0.0.1");
    const respond = () => {
      if (url.pathname !== "/q/getEvents") {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end("{}");
        return;
      }
      const expectedAuth = `Basic ${Buffer.from(`${options.username}:${options.password}`).toString("base64")}`;
      if (incoming.headers.authorization !== expectedAuth) {
        response.writeHead(401, { "Content-Type": "application/json" });
        response.end("Unauthorized");
        return;
      }
      const enddate = url.searchParams.get("enddate");
      // Real, measured behaviour (team-lead, 2026-09-10): enddate=X returns
      // only rows with c < X, strictly exclusive. Faithfully reproduced here
      // so the pagination loop under test is exercised against the real
      // boundary, not a convenient stand-in for it.
      const filtered = enddate === null ? options.rows : options.rows.filter((row) => BigInt(row.c) < BigInt(enddate));
      const page = filtered.slice(0, options.pageSize);
      response.writeHead(200, { "Content-Type": "application/json" });
      const shape = options.bodyShape ?? "envelope";
      response.end(JSON.stringify(
        shape === "envelope" ? { events: page }
          : shape === "bare-array" ? page
            : { rows: page }, // "unrecognised": a plausible-looking object whose array is under another key
      ));
    };
    if (options.delayMs) {
      setTimeout(respond, options.delayMs);
    } else {
      respond();
    }
  });
  await new Promise<void>((ready) => upstream!.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
}

const USERNAME = "agent-dvr-test-user";
const PASSWORD = "agent-dvr-test-password";
const ANCHOR_MS = Date.UTC(2026, 8, 10, 16, 0, 0);
const min = (n: number) => n * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

function row(startMs: number, durationSeconds: number, opts: { containsAlert?: boolean; containsAiAlert?: boolean; filename?: string } = {}): FakeEventRow {
  return {
    fn: opts.filename ?? `2_${new Date(startMs).toISOString().replace(/[:.]/g, "-")}.mkv`,
    c: agentDvrEventTicks(startMs),
    d: durationSeconds,
    dd: durationSeconds,
    ca: opts.containsAlert ? 1 : 0,
    ai: opts.containsAiAlert ? 1 : 0,
  };
}

async function configureEnvironment(baseUrl: string, timeoutMs = 5_000): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "camera-recordings-agent-dvr-"));
  temporaryDirectories.push(directory);
  const credentialsPath = join(directory, "agent-dvr-credentials.json");
  await writeFile(credentialsPath, JSON.stringify({ username: USERNAME, password: PASSWORD }));

  process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
  process.env.AGENT_DVR_BASE_URL = baseUrl;
  process.env.AGENT_DVR_CREDENTIALS_FILE = credentialsPath;
  process.env.AGENT_DVR_TIMEOUT_MS = String(timeoutMs);
  process.env.AGENT_DVR_EVENTS_TIMEOUT_MS = String(timeoutMs);
  delete process.env.AGENT_DVR_FILEDB_PATH;
}

beforeEach(() => {
  // Nothing configured yet -- each test calls configureEnvironment once the
  // fake server's address is known.
});

afterEach(async () => {
  if (upstream) {
    await new Promise<void>((closed) => upstream!.close(() => closed()));
    upstream = null;
  }
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

describe("GET /api/v1/camera/recordings, sourced from Agent DVR's /q/getEvents (PLAN_REF.MD §2)", () => {
  it("allows a slow index page without extending the snapshot timeout", async () => {
    const baseUrl = await startFakeAgentDvr({ username: USERNAME, password: PASSWORD, rows: [row(ANCHOR_MS, 20)], pageSize: 400, delayMs: 650 });
    await configureEnvironment(baseUrl, 500);
    process.env.AGENT_DVR_EVENTS_TIMEOUT_MS = "2000";
    const response = await serveCameraRecordings(new Request(`http://localhost/api/v1/camera/recordings?object_id=2&start=${iso(ANCHOR_MS)}&end=${iso(ANCHOR_MS + min(5))}`), requestId());
    expect(response.status).toBe(200);
    expect(cameraRecordingTimelineSchema.parse(await response.json()).segments).toHaveLength(1);
    expect(process.env.AGENT_DVR_TIMEOUT_MS).toBe("500");
  });
  it("returns a contract-valid timeline for a single-page response, with ca/ai mapped to contains_alert/contains_ai_alert and d mapped to duration", async () => {
    const rows = [
      row(ANCHOR_MS + min(30), 172, { containsAlert: true }),
      row(ANCHOR_MS, 60, { containsAiAlert: true }),
    ];
    const baseUrl = await startFakeAgentDvr({ username: USERNAME, password: PASSWORD, rows, pageSize: 400 });
    await configureEnvironment(baseUrl);

    const request = new Request(`http://localhost/api/v1/camera/recordings?object_id=2&start=${iso(ANCHOR_MS)}&end=${iso(ANCHOR_MS + min(60))}`);
    const response = await serveCameraRecordings(request, requestId());
    expect(response.status).toBe(200);
    const body = cameraRecordingTimelineSchema.parse(await response.json());
    expect(body.segments).toEqual([
      { start: iso(ANCHOR_MS), end: iso(ANCHOR_MS + 60_000), contains_alert: false, contains_ai_alert: true },
      { start: iso(ANCHOR_MS + min(30)), end: iso(ANCHOR_MS + min(30) + 172_000), contains_alert: true, contains_ai_alert: false },
    ]);
  });

  it("never lets Agent DVR's filename (fn) reach the public response, whether or not an alert is present", async () => {
    const rows = [row(ANCHOR_MS, 60, { filename: "2_2026-09-10_16-00-00_000.mkv" })];
    const baseUrl = await startFakeAgentDvr({ username: USERNAME, password: PASSWORD, rows, pageSize: 400 });
    await configureEnvironment(baseUrl);

    const request = new Request(`http://localhost/api/v1/camera/recordings?object_id=2&start=${iso(ANCHOR_MS)}&end=${iso(ANCHOR_MS + min(5))}`);
    const response = await serveCameraRecordings(request, requestId());
    const raw = await response.text();
    expect(raw).not.toContain(".mkv");
    expect(raw).not.toContain("fn");
  });

  it("paginates across a full page and a partial second page using the SAME small page size the fake server enforces (not the spec's 400) -- proving the loop does not key off any particular row count", async () => {
    // 7 rows spaced 10 minutes apart, newest first; the fake server hands out
    // at most 3 per call, so covering an hour-wide query requires 3 real
    // round trips (3 + 3 + 1). If the real implementation checked
    // `page.length === 400` (or any other hardcoded count) instead of
    // "did this page make backward progress / is the window covered", this
    // test would only ever see page 1 and silently miss the older rows.
    const rows = Array.from({ length: 7 }, (_, i) => row(ANCHOR_MS - min(10 * i), 30));
    const baseUrl = await startFakeAgentDvr({ username: USERNAME, password: PASSWORD, rows, pageSize: 3 });
    await configureEnvironment(baseUrl);

    const request = new Request(`http://localhost/api/v1/camera/recordings?object_id=2&start=${iso(ANCHOR_MS - min(65))}&end=${iso(ANCHOR_MS + min(5))}`);
    const response = await serveCameraRecordings(request, requestId());
    expect(response.status).toBe(200);
    const body = cameraRecordingTimelineSchema.parse(await response.json());
    expect(body.segments).toHaveLength(7);
    // Oldest row's start must be present -- proof pagination actually walked
    // all the way back rather than stopping after the first page.
    expect(body.segments.map((s) => s.start)).toContain(iso(ANCHOR_MS - min(60)));
  });

  it("forces a genuine second page at exactly the spec's own documented page size (400), which the real server does not actually enforce (measured 2026-09-10: 988/988 events in one response) -- the loop must not assume that number is load-bearing either way", async () => {
    // 401 rows, 5 minutes apart; fake server caps each page at 400 (the
    // spec's own claimed number), so this specific fixture needs exactly two
    // real round trips regardless of how the implementation is written --
    // this is the literal "fixture that forces a second page" case.
    const rows = Array.from({ length: 401 }, (_, i) => row(ANCHOR_MS - min(5 * i), 30));
    const baseUrl = await startFakeAgentDvr({ username: USERNAME, password: PASSWORD, rows, pageSize: 400 });
    await configureEnvironment(baseUrl);

    const oldestStartMs = ANCHOR_MS - min(5 * 400);
    const request = new Request(`http://localhost/api/v1/camera/recordings?object_id=2&start=${iso(oldestStartMs - min(5))}&end=${iso(ANCHOR_MS + min(5))}`);
    const response = await serveCameraRecordings(request, requestId());
    expect(response.status).toBe(200);
    const body = cameraRecordingTimelineSchema.parse(await response.json());
    expect(body.segments).toHaveLength(401);
    expect(body.segments.map((s) => s.start)).toContain(iso(oldestStartMs));
  });

  it("reports indexed_from as the oldest row actually fetched once the fake server's history is exhausted (an empty page)", async () => {
    const rows = [row(ANCHOR_MS, 60), row(ANCHOR_MS - min(20), 60)];
    const baseUrl = await startFakeAgentDvr({ username: USERNAME, password: PASSWORD, rows, pageSize: 400 });
    await configureEnvironment(baseUrl);

    // Requested window starts well before anything the fake server holds --
    // pagination must walk until the page comes back empty, not stop early.
    const request = new Request(`http://localhost/api/v1/camera/recordings?object_id=2&start=${iso(ANCHOR_MS - min(24 * 60))}&end=${iso(ANCHOR_MS + min(5))}`);
    const response = await serveCameraRecordings(request, requestId());
    const body = cameraRecordingTimelineSchema.parse(await response.json());
    expect(body.indexed_from).toBe(iso(ANCHOR_MS - min(20)));
  });

  it("degrades to the same honest 503 (not a crash) when Agent DVR rejects the credentials", async () => {
    const baseUrl = await startFakeAgentDvr({ username: USERNAME, password: "a-different-password", rows: [], pageSize: 400 });
    await configureEnvironment(baseUrl);

    const request = new Request(`http://localhost/api/v1/camera/recordings?start=${iso(ANCHOR_MS)}&end=${iso(ANCHOR_MS + min(5))}`);
    const response = await serveCameraRecordings(request, requestId());
    expect(response.status).toBe(503);
  });

  it("times out quickly against a hung Agent DVR instead of hanging the whole request -- AGENT_DVR_TIMEOUT_MS applies to this path exactly like the snapshot route", async () => {
    const baseUrl = await startFakeAgentDvr({ username: USERNAME, password: PASSWORD, rows: [], pageSize: 400, delayMs: 5_000 });
    // 500 is server/env.ts's own schema floor for AGENT_DVR_TIMEOUT_MS -- the
    // smallest budget this route could ever be configured with -- against a
    // server that waits 5s, still ten times over.
    await configureEnvironment(baseUrl, 500);

    const request = new Request(`http://localhost/api/v1/camera/recordings?start=${iso(ANCHOR_MS)}&end=${iso(ANCHOR_MS + min(5))}`);
    const started = Date.now();
    const response = await serveCameraRecordings(request, requestId());
    expect(response.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(4_000); // nowhere near the fake server's 5s delay
  });

  // --- the top-level wire shape, which this suite used to get wrong -------
  //
  // Regression cover for a defect that reached production and stayed there:
  // the client required `/q/getEvents` to answer with a BARE JSON ARRAY, the
  // real `.11` server answers `{"events": [...]}`, and so every single
  // `GET /api/v1/camera/recordings` returned 503 -- F5's whole recording
  // index, dead, silently, because the route's catch-all reports "暂时无法读取
  // 摄像头录像索引" for any client throw. It was found by a public black-box
  // run from a real public vantage point (txcloud), never by this suite,
  // because this suite's own fake server emitted the same bare array the
  // client demanded. Two artefacts agreeing with each other is not evidence
  // when both were written from the same unverified assumption.
  //
  // Both shapes are now asserted, in both directions, so neither can be
  // dropped without a red test.

  it("reads the REAL measured envelope shape -- {events: [...]} -- as recordings, not as an error (the production defect this suite missed)", async () => {
    const rows = [row(ANCHOR_MS, 60, { containsAlert: true })];
    const baseUrl = await startFakeAgentDvr({ username: USERNAME, password: PASSWORD, rows, pageSize: 400, bodyShape: "envelope" });
    await configureEnvironment(baseUrl);

    const request = new Request(`http://localhost/api/v1/camera/recordings?object_id=2&start=${iso(ANCHOR_MS)}&end=${iso(ANCHOR_MS + min(5))}`);
    const response = await serveCameraRecordings(request, requestId());
    expect(response.status).toBe(200);
    const body = cameraRecordingTimelineSchema.parse(await response.json());
    expect(body.segments).toHaveLength(1);
  });

  it("still reads a bare JSON array -- the endpoint is undocumented and a build that returns one must not silently re-break this route", async () => {
    const rows = [row(ANCHOR_MS, 60)];
    const baseUrl = await startFakeAgentDvr({ username: USERNAME, password: PASSWORD, rows, pageSize: 400, bodyShape: "bare-array" });
    await configureEnvironment(baseUrl);

    const request = new Request(`http://localhost/api/v1/camera/recordings?object_id=2&start=${iso(ANCHOR_MS)}&end=${iso(ANCHOR_MS + min(5))}`);
    const response = await serveCameraRecordings(request, requestId());
    expect(response.status).toBe(200);
    const body = cameraRecordingTimelineSchema.parse(await response.json());
    expect(body.segments).toHaveLength(1);
  });

  it("errors honestly on a shape it does not recognise, rather than degrading to an empty timeline -- 'zero recordings' and 'could not read the index' must not look alike", async () => {
    const rows = [row(ANCHOR_MS, 60)];
    const baseUrl = await startFakeAgentDvr({ username: USERNAME, password: PASSWORD, rows, pageSize: 400, bodyShape: "unrecognised" });
    await configureEnvironment(baseUrl);

    const request = new Request(`http://localhost/api/v1/camera/recordings?object_id=2&start=${iso(ANCHOR_MS)}&end=${iso(ANCHOR_MS + min(5))}`);
    const response = await serveCameraRecordings(request, requestId());
    expect(response.status).toBe(503);
  });

  it("still answers the pre-existing honest 503 when nothing is configured at all -- no flag was added on top of this (PLAN_REF.MD §2, team-lead's ruling)", async () => {
    const directory = await mkdtemp(join(tmpdir(), "camera-recordings-agent-dvr-unconfigured-"));
    temporaryDirectories.push(directory);
    process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
    process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
    process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
    process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
    delete process.env.AGENT_DVR_FILEDB_PATH;
    delete process.env.AGENT_DVR_BASE_URL;
    delete process.env.AGENT_DVR_CREDENTIALS_FILE;

    const request = new Request(`http://localhost/api/v1/camera/recordings?start=${iso(ANCHOR_MS)}&end=${iso(ANCHOR_MS + min(5))}`);
    const response = await serveCameraRecordings(request, requestId());
    expect(response.status).toBe(503);
  });
});
