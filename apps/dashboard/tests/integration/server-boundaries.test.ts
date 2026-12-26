import { afterEach, describe, expect, it } from "vitest";
import process from "node:process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GET as cameraDailyNarrativeGet, POST as cameraDailyNarrativePost } from "@/app/api/v1/camera/narrative/daily/route";
import { GET as cameraEventNarrativeGet } from "@/app/api/v1/camera/narrative/events/route";
import { GET as cameraRecordingsGet } from "@/app/api/v1/camera/recordings/route";
import { GET as cameraSnapshotGet } from "@/app/api/v1/camera/snapshot/route";
import { POST as disabledPairingPost } from "@/app/api/v1/pair/route";
import { loadEntityMap } from "@/server/config/entity-map";
import { createDatabase } from "@/server/db/connection";
import { getServerEnvironment, readHomeAssistantToken } from "@/server/env";
import { apiError, etagFor, FAMILY_DATA_CACHE_CONTROL } from "@/server/http/api-response";
import { requestId } from "@/server/observability/request-id";
import { assertSameOrigin, consumePublicRefreshRateLimit, requestSubject } from "@/server/security/public-request";

process.loadEnvFile(".env.local");

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };

afterEach(async () => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnvironment)) delete process.env[key];
  }
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

async function useRealTemporaryDatabase(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "home-energy-server-boundaries-"));
  temporaryDirectories.push(directory);
  process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3100";
}

// Deliberately NOT folded into useRealTemporaryDatabase: the camera test below
// proves the device guard refuses a read *ahead of configuration*, and handing
// every test working credentials would quietly weaken exactly that claim.
//
// This exists because the credential-shaped failure it removes was permanently
// red on any machine whose .env.local lacks HA_BASE_URL/HA_TOKEN_FILE (line 18
// loads that file, so whether this suite passed depended on ambient state
// nobody declared). A test that is always red somewhere trains people to skip
// one red line, which is how the next real failure gets waved through.
//
// Returns the token it wrote so the caller can assert identity rather than
// `length > 0` -- reading the wrong source would satisfy a length check.
async function useRealTemporaryHomeAssistantToken(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "home-energy-ha-token-"));
  temporaryDirectories.push(directory);
  const tokenPath = join(directory, "home_assistant_token");
  const token = "test-only-home-assistant-token-never-a-real-credential";
  await writeFile(tokenPath, `${token}\n`, "utf8");
  process.env.HA_BASE_URL = "http://127.0.0.1:8123";
  process.env.HA_TOKEN_FILE = tokenPath;
  // A decoy rather than a delete. env.ts:205-207 prefers HA_TOKEN_FILE and only
  // falls back to HA_TOKEN, so leaving a DIFFERENT value here turns the
  // caller's identity assertion into a positive proof of this test's own title
  // -- "reads only the token file". Deleting it would merely have avoided the
  // question, and the "path in, value never read" convention this whole
  // deployment is built on is exactly the thing worth pinning.
  process.env.HA_TOKEN = "decoy-inline-token-that-must-lose-to-the-file";
  return token;
}

describe("server security and HTTP boundaries", () => {
  it("serves a public-read contract while retaining same-origin enforcement", async () => {
    await useRealTemporaryDatabase();
    const origin = process.env.DASHBOARD_PUBLIC_ORIGIN!;
    const sameOriginRequest = new Request(`${origin}/api/v1/refresh`, { headers: { origin, "x-forwarded-for": "127.0.0.1, proxy" } });
    const subject = requestSubject(sameOriginRequest);

    assertSameOrigin(sameOriginRequest);
    expect(() => assertSameOrigin(new Request(`${origin}/api/v1/refresh`, { headers: { origin: "https://unexpected.invalid" } }))).toThrow("forbidden");
    expect(subject).toMatch(/^[a-f0-9]{64}$/);
    expect(requestSubject(new Request(`${origin}/api/v1/refresh`))).not.toBe(subject);

    const pairingResponse = await disabledPairingPost();
    expect(pairingResponse.status).toBe(410);
    await expect(pairingResponse.json()).resolves.toMatchObject({ error: { code: "pairing_disabled" } });
  });

  // Regression for a live exposure found on 2026-09-08: all four camera reads
  // ran under withPublicRequestContext with no guard, and narrative/daily was
  // serving real household narrative to the internet. snapshot and recordings
  // were answering 503 purely because AGENT_DVR_* was unset on the deployed
  // instance -- finishing the deployment config would have published the house.
  // PLAN_CAMERA.md §7.3: one check point, covering every camera endpoint.
  it("refuses every camera read from an unapproved device, ahead of configuration and validation", async () => {
    await useRealTemporaryDatabase();
    const origin = process.env.DASHBOARD_PUBLIC_ORIGIN!;

    // Deliberately malformed or argument-free requests. Each of these used to
    // produce a 400 or a 503, and every one of those answers tells an
    // anonymous caller something about the deployment. The guard has to run
    // first, so all of them are 401 instead.
    const responses = await Promise.all([
      cameraSnapshotGet(new Request(`${origin}/api/v1/camera/snapshot`)),
      cameraRecordingsGet(new Request(`${origin}/api/v1/camera/recordings`)),
      cameraDailyNarrativeGet(new Request(`${origin}/api/v1/camera/narrative/daily?date=2026-09-07`)),
      cameraDailyNarrativeGet(new Request(`${origin}/api/v1/camera/narrative/daily`)),
      cameraEventNarrativeGet(new Request(`${origin}/api/v1/camera/narrative/events`)),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "unauthorized" } });
    }

    // A device id cookie is an identifier, not a credential: presenting an
    // arbitrary one must not get anybody in.
    const withCookie = await cameraDailyNarrativeGet(
      new Request(`${origin}/api/v1/camera/narrative/daily?date=2026-09-07`, { headers: { cookie: "home_device_id=whatever-i-like" } }),
    );
    expect(withCookie.status).toBe(401);
  });

  it("leaves the narrative ingest write on its own machine credential, untouched by the device guard", async () => {
    // The VLM batch job on .11 writes through here. Guarding it with a device
    // check would break the pipeline that fills the tables the guard protects,
    // so POST keeps requireIngestToken and only GET gained the device check.
    await useRealTemporaryDatabase();
    const response = await cameraDailyNarrativePost(
      new Request(`${process.env.DASHBOARD_PUBLIC_ORIGIN}/api/v1/camera/narrative/daily`, { method: "POST", body: "{}" }),
    );
    // 403 when a token is configured, 503 when it is not -- never 200, and
    // never the 401 that would mean the device guard had swallowed this path.
    expect([403, 503]).toContain(response.status);
  });

  it("persists a per-source public refresh limit in the real SQLite database", async () => {
    await useRealTemporaryDatabase();
    const subject = requestSubject(new Request(`${process.env.DASHBOARD_PUBLIC_ORIGIN}/api/v1/refresh`, { headers: { "x-forwarded-for": "127.0.0.9" } }));
    expect(consumePublicRefreshRateLimit(subject)).toBe(true);
    expect(consumePublicRefreshRateLimit(subject)).toBe(false);

    const database = createDatabase(process.env.DASHBOARD_DB_PATH!);
    try {
      expect(database.prepare("select scope, attempts from rate_limits").get()).toEqual({ scope: "refresh_public", attempts: 1 });
    } finally {
      database.close();
    }
  });

  it("validates local server configuration, reads only the token file in server code, and emits redacted API responses", async () => {
    await useRealTemporaryDatabase();
    const expectedToken = await useRealTemporaryHomeAssistantToken();
    const environment = getServerEnvironment();
    const map = loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH);
    const token = readHomeAssistantToken(environment);
    const id = requestId();
    const response = apiError("forbidden", "请求来源不被允许。", id, 403);

    expect(map.subject_id.length).toBeGreaterThan(0);
    // Identity, not length: this test's name claims the server reads the token
    // FILE, and only comparing against the bytes we wrote can distinguish that
    // from having picked up HA_TOKEN or anything else non-empty. The trailing
    // newline the fixture writes must be trimmed off by env.ts, not returned.
    expect(token).toBe(expectedToken);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(etagFor("stable-snapshot")).toBe('"stable-snapshot"');
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe(FAMILY_DATA_CACHE_CONTROL);
    await expect(response.json()).resolves.toEqual({ error: { code: "forbidden", message: "请求来源不被允许。", request_id: id } });

    expect(() => getServerEnvironment({ ...process.env, DASHBOARD_PUBLIC_ORIGIN: "not-a-url" })).toThrow();
    expect(getServerEnvironment({ ...process.env }).DASHBOARD_PUBLIC_ORIGIN).toBe(process.env.DASHBOARD_PUBLIC_ORIGIN);
  });
});
