import { afterEach, beforeEach, describe, expect, it } from "vitest";
import process from "node:process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GET as accessGet } from "@/app/api/v1/camera/access/route";
import { POST as devicesPost } from "@/app/api/v1/camera/devices/route";
import { POST as loginPost } from "@/app/api/v1/camera/login/route";

// PLAN_CAMERA_MEDIA.md §4 S2: ice_servers rides GET /api/v1/camera/access,
// gated by the exact same resolveDeviceAccess decision §7.3 already proved
// end to end in device-access-flow.test.ts. This file is only about the
// field itself: it must never appear before the decision is "allowed" --
// that is the regression the plan calls out by name -- and it must appear,
// correctly shaped, once it is.

const ORIGIN = "http://127.0.0.1:3199";
const HOME_EGRESS = "203.0.113.7";
const PASSWORD = "correct-horse-battery-staple";

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "camera-access-ice-"));
  temporaryDirectories.push(directory);
  const secretPath = join(directory, "session-secret");
  const passwordPath = join(directory, "camera-password");
  const turnSecretPath = join(directory, "turn-secret");
  await writeFile(secretPath, "a-test-only-hmac-key");
  await writeFile(passwordPath, PASSWORD);
  await writeFile(turnSecretPath, "camera-turn-shared-secret-for-tests");

  process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = ORIGIN;
  process.env.DASHBOARD_SESSION_SECRET_FILE = secretPath;
  process.env.DASHBOARD_CAMERA_PASSWORD_FILE = passwordPath;
  process.env.CAMERA_TURN_URLS = "turn:203.0.113.10:61000?transport=udp";
  process.env.OPERA_TURN_SECRET_FILE = turnSecretPath;
});

afterEach(async () => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  // Best-effort: on Windows a SQLite handle can outlive close() by a moment,
  // and rm(recursive) then fails with ENOTEMPTY -- which has been failing an
  // arbitrary test per full-suite run in this repo. These directories live in
  // the OS temp folder and are the OS's to reclaim, so a failed cleanup must
  // not fail a passing test.
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)),
  );
});

function request(path: string, options: { cookies?: string; body?: unknown } = {}): Request {
  const headers: Record<string, string> = { "user-agent": "Mozilla/5.0 (iPad)", "x-forwarded-for": `${HOME_EGRESS}, proxy` };
  if (options.cookies) headers.cookie = options.cookies;
  if (options.body !== undefined) {
    headers.origin = ORIGIN;
    headers["content-type"] = "application/json";
  }
  return new Request(`${ORIGIN}${path}`, {
    method: options.body === undefined ? "GET" : "POST",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

function jar() {
  const cookies = new Map<string, string>();
  return {
    absorb(response: Response) {
      for (const value of response.headers.getSetCookie()) {
        const [pair] = value.split(";");
        const separator = pair!.indexOf("=");
        if (separator > 0) cookies.set(pair!.slice(0, separator).trim(), pair!.slice(separator + 1).trim());
      }
    },
    header(): string {
      return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
    },
    get(name: string): string | undefined {
      return cookies.get(name);
    },
  };
}

/** Walks the §7.3 approval flow (deliberately not the S3 direct-grant path -- that has its own test coverage) to a working credential. */
async function approvedViewer(): Promise<ReturnType<typeof jar>> {
  const viewer = jar();
  const user = jar();
  viewer.absorb(await accessGet(request("/api/v1/camera/access")));
  user.absorb(await loginPost(request("/api/v1/camera/login", { body: { password: PASSWORD } })));
  const deviceId = viewer.get("home_device_id")!;
  await devicesPost(request("/api/v1/camera/devices", { cookies: user.header(), body: { device_id: deviceId, action: "approve" } }));
  viewer.absorb(await accessGet(request("/api/v1/camera/access", { cookies: viewer.header() })));
  return viewer;
}

describe("GET /api/v1/camera/access ice_servers", () => {
  it("never mentions ice_servers or a turn: URL while the caller is not yet allowed -- the regression this slice exists to prevent", async () => {
    const response = await accessGet(request("/api/v1/camera/access"));
    expect(response.status).toBe(401);
    const raw = await response.text();
    expect(raw).not.toContain("ice_servers");
    expect(raw).not.toContain("turn:");
    const body = JSON.parse(raw) as Record<string, unknown>;
    expect(body).not.toHaveProperty("ice_servers");
  });

  it("hands an approved caller a cam-prefixed TURN credential alongside the allow decision", async () => {
    const viewer = await approvedViewer();
    const response = await accessGet(request("/api/v1/camera/access", { cookies: viewer.header() }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { state: string; ice_servers: Array<{ urls: string[]; username: string; credential: string; credentialType: string }> };
    expect(body.state).toBe("allowed");
    expect(body.ice_servers).toHaveLength(1);
    expect(body.ice_servers[0]!.urls).toEqual(["turn:203.0.113.10:61000?transport=udp"]);
    expect(body.ice_servers[0]!.username).toMatch(/^\d+:cam:[0-9a-f-]{36}$/i);
    expect(body.ice_servers[0]!.credentialType).toBe("password");
  });

  it("still allows access with an empty ice_servers list when TURN is not configured -- an absent relay must not block a viewer at home", async () => {
    delete process.env.CAMERA_TURN_URLS;
    const viewer = await approvedViewer();
    const response = await accessGet(request("/api/v1/camera/access", { cookies: viewer.header() }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { state: string; ice_servers: unknown[] };
    expect(body.state).toBe("allowed");
    expect(body.ice_servers).toEqual([]);
  });

  it("still allows access with an empty ice_servers list when the TURN secret file cannot be read", async () => {
    process.env.OPERA_TURN_SECRET_FILE = join(tmpdir(), "camera-access-ice-does-not-exist");
    const viewer = await approvedViewer();
    const response = await accessGet(request("/api/v1/camera/access", { cookies: viewer.header() }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { state: string; ice_servers: unknown[] };
    expect(body.state).toBe("allowed");
    expect(body.ice_servers).toEqual([]);
  });
});
