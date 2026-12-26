import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import process from "node:process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GET as accessGet } from "@/app/api/v1/camera/access/route";
import { GET as devicesGet, POST as devicesPost } from "@/app/api/v1/camera/devices/route";
import { POST as loginPost } from "@/app/api/v1/camera/login/route";
import { GET as narrativeGet, POST as narrativeDailyPost } from "@/app/api/v1/camera/narrative/daily/route";
import { HOME_EGRESS_OBSERVATION_MAX_AGE_MS } from "@/domain/device-authorization";

// The whole of PLAN_CAMERA.md §7.3 exercised as one story, because the parts
// only mean something together: a device that never types anything, a user who
// is somewhere else, and a password that is the only root of trust. Each step
// below is a thing that has to be true for the elderly viewer to end up
// looking at their camera without ever being asked for anything.

const ORIGIN = "http://127.0.0.1:3199";
const HOME_EGRESS = "203.0.113.7";
const PASSWORD = "correct-horse-battery-staple";

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "device-access-flow-"));
  temporaryDirectories.push(directory);
  const secretPath = join(directory, "session-secret");
  const passwordPath = join(directory, "camera-password");
  await writeFile(secretPath, "a-test-only-hmac-key");
  await writeFile(passwordPath, `${PASSWORD}\n`);

  process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = ORIGIN;
  process.env.DASHBOARD_SESSION_SECRET_FILE = secretPath;
  process.env.DASHBOARD_CAMERA_PASSWORD_FILE = passwordPath;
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

/** Collects cookies the way a browser would, so each actor keeps its own jar. */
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

function request(path: string, options: { cookies?: string; egress?: string; body?: unknown; method?: string } = {}): Request {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { "user-agent": "Mozilla/5.0 (iPad; CPU OS 17_0) AppleWebKit/605 Safari/605.1" };
  if (options.cookies) headers.cookie = options.cookies;
  headers["x-forwarded-for"] = `${options.egress ?? HOME_EGRESS}, proxy`;
  if (method === "POST") headers.origin = ORIGIN;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

describe("§7.3 device approval, end to end", () => {
  it("carries a device that never types anything from first visit to watching, and back out again on revoke", async () => {
    const viewer = jar();
    const user = jar();

    // 1. The elderly viewer opens the dashboard. Nothing is prompted. The
    //    device is handed an identity and told to wait.
    const firstVisit = await accessGet(request("/api/v1/camera/access"));
    viewer.absorb(firstVisit);
    expect(firstVisit.status).toBe(401);
    await expect(firstVisit.json()).resolves.toMatchObject({ state: "awaiting-approval", can_approve_devices: false });
    expect(viewer.get("home_device_id")).toBeTruthy();
    // Critically: no credential yet. Registering must grant nothing.
    expect(viewer.get("home_camera_session")).toBeUndefined();

    // 2. Camera data stays refused while it waits.
    const beforeApproval = await narrativeGet(request("/api/v1/camera/narrative/daily?date=2026-09-07", { cookies: viewer.header() }));
    expect(beforeApproval.status).toBe(401);

    // 3. The approval list is not visible to an anonymous caller -- and would
    //    not become visible to the viewer's device either.
    const listAnonymous = await devicesGet(request("/api/v1/camera/devices", { cookies: viewer.header() }));
    expect(listAnonymous.status).toBe(401);

    // 4. The user, somewhere else, types the one password on their own device.
    const badLogin = await loginPost(request("/api/v1/camera/login", { body: { password: "not-it" } }));
    expect(badLogin.status).toBe(401);
    const login = await loginPost(request("/api/v1/camera/login", { body: { password: PASSWORD } }));
    user.absorb(login);
    expect(login.status).toBe(200);
    expect(user.get("home_camera_session")).toBeTruthy();

    // 5. They see exactly one pending device -- what the normal flow produces.
    const list = await devicesGet(request("/api/v1/camera/devices", { cookies: user.header() }));
    expect(list.status).toBe(200);
    const listed = (await list.json()) as {
      pending: Array<{ device_id: string; label: string; previously_revoked: boolean }>;
      hidden_by_cap: number;
      flood_suspected: boolean;
    };
    expect(listed.pending).toHaveLength(1);
    expect(listed.pending[0]!.device_id).toBe(viewer.get("home_device_id"));
    expect(listed.pending[0]!.label).toBe("平板 · Safari");
    expect(listed.pending[0]!.previously_revoked).toBe(false);
    expect(listed.hidden_by_cap).toBe(0);
    expect(listed.flood_suspected).toBe(false);

    // 6. One click.
    const approve = await devicesPost(
      request("/api/v1/camera/devices", { cookies: user.header(), body: { device_id: viewer.get("home_device_id"), action: "approve" } }),
    );
    expect(approve.status).toBe(200);

    // 7. The viewer's device collects its credential on its own next poll,
    //    with no interaction. This is the step that makes the whole design
    //    work: nobody can touch that device, so it has to come and get it.
    const afterApproval = await accessGet(request("/api/v1/camera/access", { cookies: viewer.header() }));
    viewer.absorb(afterApproval);
    expect(afterApproval.status).toBe(200);
    await expect(afterApproval.json()).resolves.toMatchObject({ state: "allowed" });
    expect(viewer.get("home_camera_session")).toBeTruthy();

    // 8. And now it can actually see the camera.
    const allowed = await narrativeGet(request("/api/v1/camera/narrative/daily?date=2026-09-07", { cookies: viewer.header() }));
    expect(allowed.status).toBe(200);

    // 9. The user revokes it. Both the standing decision and the live token
    //    have to die, or the device keeps working / immediately re-collects.
    const revoke = await devicesPost(
      request("/api/v1/camera/devices", { cookies: user.header(), body: { device_id: viewer.get("home_device_id"), action: "revoke" } }),
    );
    expect(revoke.status).toBe(200);

    const afterRevoke = await narrativeGet(request("/api/v1/camera/narrative/daily?date=2026-09-07", { cookies: viewer.header() }));
    expect(afterRevoke.status).toBe(401);
    // Told the truth about why, rather than "等待授权" for an approval that
    // already happened and was taken away.
    await expect(afterRevoke.json()).resolves.toMatchObject({ error: { message: "这台设备的授权已被撤销。" } });

    // 10. Polling after revocation must not hand back a fresh credential.
    const pollAfterRevoke = await accessGet(request("/api/v1/camera/access", { cookies: viewer.header() }));
    expect(pollAfterRevoke.status).toBe(401);
    await expect(pollAfterRevoke.json()).resolves.toMatchObject({ state: "revoked" });
  });

  it("registers a device it cannot place, and grants it nothing, rather than refusing it outright", async () => {
    // 2026-09-08 correction. An earlier version made the egress comparison a
    // hard gate against a CONFIGURED home address. Home broadband addresses
    // move -- PPPoE redials, lease renewals, carrier changes -- so that value
    // drifts, and when it does the elderly viewer's device is refused
    // registration, sits on 等待授权 forever, and never appears in the list
    // that the one person who could fix it is looking at from another city.
    // The defence caused every failure the design exists to prevent.
    //
    // So registration is not gated on it. What contains a flooded list is
    // everything that does not depend on a moving value: the few-minute
    // window, deduplication, the cap that reports what it hid, the flood
    // signal, and a human looking at the list right after asking one person to
    // open one page. Registering still grants nothing at all.
    const stranger = jar();
    const response = await accessGet(request("/api/v1/camera/access", { egress: "198.51.100.2" }));
    stranger.absorb(response);
    expect(response.status).toBe(401);
    expect(stranger.get("home_device_id")).toBeTruthy();
    expect(stranger.get("home_camera_session")).toBeUndefined();
    await expect(response.json()).resolves.toMatchObject({ state: "awaiting-approval" });

    // And it still cannot read anything by virtue of having registered.
    const attempt = await narrativeGet(
      request("/api/v1/camera/narrative/daily?date=2026-09-07", { cookies: stranger.header(), egress: "198.51.100.2" }),
    );
    expect(attempt.status).toBe(401);
  });

  it("labels an unplaceable device as unknown rather than vouching for it", async () => {
    // Nothing observes home's current address yet, so "unknown" is the honest
    // answer and the UI shows it as such. It must never be silently upgraded
    // to "来自家里的网络".
    const viewer = jar();
    const user = jar();
    viewer.absorb(await accessGet(request("/api/v1/camera/access")));
    user.absorb(await loginPost(request("/api/v1/camera/login", { body: { password: PASSWORD } })));
    const list = await devicesGet(request("/api/v1/camera/devices", { cookies: user.header() }));
    const listed = (await list.json()) as { pending: Array<{ endorsement: string }> };
    expect(listed.pending[0]!.endorsement).toBe("unknown");
  });

  it("shows a re-registering revoked device as previously revoked rather than as a stranger", async () => {
    const viewer = jar();
    const user = jar();
    viewer.absorb(await accessGet(request("/api/v1/camera/access")));
    user.absorb(await loginPost(request("/api/v1/camera/login", { body: { password: PASSWORD } })));
    const deviceId = viewer.get("home_device_id");
    await devicesPost(request("/api/v1/camera/devices", { cookies: user.header(), body: { device_id: deviceId, action: "approve" } }));
    await devicesPost(request("/api/v1/camera/devices", { cookies: user.header(), body: { device_id: deviceId, action: "revoke" } }));

    // It comes back -- an accidental revoke has to be undoable -- but it must
    // not come back looking like a device the user has never seen.
    await accessGet(request("/api/v1/camera/access", { cookies: viewer.header() }));
    const list = await devicesGet(request("/api/v1/camera/devices", { cookies: user.header() }));
    const listed = (await list.json()) as { pending: Array<{ device_id: string; previously_revoked: boolean }> };
    expect(listed.pending).toHaveLength(1);
    expect(listed.pending[0]!.device_id).toBe(deviceId);
    expect(listed.pending[0]!.previously_revoked).toBe(true);
  });

  it("refuses everyone when the credential store is unconfigured, instead of opening the door", async () => {
    // The exact shape of the 2026-09-08 exposure: three camera routes looked
    // closed only because an environment variable was missing. A missing
    // variable must never be what is protecting the house.
    delete process.env.DASHBOARD_SESSION_SECRET_FILE;
    const response = await accessGet(request("/api/v1/camera/access"));
    expect(response.status).toBe(401);
    const narrative = await narrativeGet(request("/api/v1/camera/narrative/daily?date=2026-09-07"));
    expect(narrative.status).toBe(401);
  });

  it("does not let an approved device see or use the approval surface", async () => {
    // Otherwise any approved device could approve the next one and the
    // password would stop being the only root of trust.
    const viewer = jar();
    const user = jar();
    viewer.absorb(await accessGet(request("/api/v1/camera/access")));
    user.absorb(await loginPost(request("/api/v1/camera/login", { body: { password: PASSWORD } })));
    const deviceId = viewer.get("home_device_id");
    await devicesPost(request("/api/v1/camera/devices", { cookies: user.header(), body: { device_id: deviceId, action: "approve" } }));
    viewer.absorb(await accessGet(request("/api/v1/camera/access", { cookies: viewer.header() })));
    expect(viewer.get("home_camera_session")).toBeTruthy();

    const list = await devicesGet(request("/api/v1/camera/devices", { cookies: viewer.header() }));
    expect(list.status).toBe(401);
    const approveAttempt = await devicesPost(
      request("/api/v1/camera/devices", { cookies: viewer.header(), body: { device_id: "someone-else", action: "approve" } }),
    );
    expect(approveAttempt.status).toBe(401);
  });

  it("treats a device id as an identifier and not a credential", async () => {
    // Knowing an id must buy nothing: it is handed to anyone who loads the
    // page and it is displayed in the user's approval list.
    const viewer = jar();
    const user = jar();
    viewer.absorb(await accessGet(request("/api/v1/camera/access")));
    user.absorb(await loginPost(request("/api/v1/camera/login", { body: { password: PASSWORD } })));
    const deviceId = viewer.get("home_device_id")!;
    await devicesPost(request("/api/v1/camera/devices", { cookies: user.header(), body: { device_id: deviceId, action: "approve" } }));

    // An attacker who somehow learned the id, but holds no credential, still
    // gets nothing from the data routes.
    const impostor = await narrativeGet(
      request("/api/v1/camera/narrative/daily?date=2026-09-07", { cookies: `home_device_id=${deviceId}` }),
    );
    expect(impostor.status).toBe(401);
  });

  it("refuses cross-origin or missing-Origin POST /api/v1/camera/devices with 403 (CSRF defense-in-depth)", async () => {
    const viewer = jar();
    const user = jar();
    viewer.absorb(await accessGet(request("/api/v1/camera/access")));
    user.absorb(await loginPost(request("/api/v1/camera/login", { body: { password: PASSWORD } })));
    const deviceId = viewer.get("home_device_id")!;

    const crossOrigin = new Request(`${ORIGIN}/api/v1/camera/devices`, {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        cookie: user.header(),
        "content-type": "application/json",
        "x-forwarded-for": `${HOME_EGRESS}, proxy`,
      },
      body: JSON.stringify({ device_id: deviceId, action: "approve" }),
    });
    expect((await devicesPost(crossOrigin)).status).toBe(403);

    const missingOrigin = new Request(`${ORIGIN}/api/v1/camera/devices`, {
      method: "POST",
      headers: {
        cookie: user.header(),
        "content-type": "application/json",
        "x-forwarded-for": `${HOME_EGRESS}, proxy`,
      },
      body: JSON.stringify({ device_id: deviceId, action: "approve" }),
    });
    expect((await devicesPost(missingOrigin)).status).toBe(403);
  });
});

// The endorsement half of §7.3, which is the part the user overruled: home's
// egress address is OBSERVED, never configured, because "谁家 IP 是静态的？".
// The observer is the narrative ingest job at home -- it already proves it is
// home with a machine credential, so the address it arrives from is the
// observation.
//
// Until PLAN_CAMERA_MEDIA.md §4 S3, none of this ever granted anything -- it
// only decided what the approval screen said next to a device. That is still
// true for 'elsewhere' and 'unknown': they only ever change the label the
// user sees before clicking approve. 'home-network' no longer does, and the
// "endorses a device..." case below was rewritten for that -- a device with
// that endorsement is granted directly (§S3 has its own describe block
// covering the mechanism) and so never reaches THIS describe block's
// pending-list observation point at all.
describe("§7.3 home egress endorsement", () => {
  const INGEST_TOKEN = "test-only-ingest-token-not-a-real-secret";

  async function configureIngestToken(): Promise<void> {
    const directory = await mkdtemp(join(tmpdir(), "device-access-ingest-"));
    temporaryDirectories.push(directory);
    const tokenPath = join(directory, "ingest-token.txt");
    await writeFile(tokenPath, INGEST_TOKEN);
    process.env.CAMERA_NARRATIVE_INGEST_TOKEN_FILE = tokenPath;
  }

  function ingestRequest(egress: string): Request {
    return new Request(`${ORIGIN}/api/v1/camera/narrative/daily`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        "content-type": "application/json",
        "x-forwarded-for": `${egress}, proxy`,
      },
      body: JSON.stringify({
        object_id: 2,
        date: "2026-09-07",
        status: "reported",
        summary: "占位文本，非真实叙事。",
        model_version: "test",
        generated_at: new Date().toISOString(),
      }),
    });
  }

  async function endorsementOf(egress: string): Promise<string> {
    const user = jar();
    user.absorb(await loginPost(request("/api/v1/camera/login", { body: { password: PASSWORD } })));
    await accessGet(request("/api/v1/camera/access", { egress }));
    const list = await devicesGet(request("/api/v1/camera/devices", { cookies: user.header() }));
    const body = (await list.json()) as { pending: Array<{ endorsement: string }> };
    return body.pending[0]!.endorsement;
  }

  it("says unknown until something has actually observed home, and never guesses", async () => {
    // The default state, and it must stay the honest one: nothing has reported
    // in from home yet, so the screen says nothing rather than either answer.
    expect(await endorsementOf(HOME_EGRESS)).toBe("unknown");
  });

  it("endorses a device NOT sharing the address home last posted narrative from as elsewhere", async () => {
    await configureIngestToken();
    expect((await narrativeDailyPost(ingestRequest(HOME_EGRESS))).status).toBe(200);
    expect(await endorsementOf("198.51.100.2")).toBe("elsewhere");
  });

  // A device sharing the address home last posted narrative from is the
  // 'home-network' case -- since §S3 that is no longer just a label on a
  // pending entry, it is an instant grant, so endorsementOf's pending-list
  // read does not apply here at all. See "§S3 direct grant" for the
  // mechanism; this is only the narrower claim that belongs to THIS
  // describe block: the address comparison this file exercises really is
  // what feeds it.
  it("a device sharing the address home last posted narrative from is granted, not merely endorsed", async () => {
    await configureIngestToken();
    expect((await narrativeDailyPost(ingestRequest(HOME_EGRESS))).status).toBe(200);

    const viewer = jar();
    const response = await accessGet(request("/api/v1/camera/access", { egress: HOME_EGRESS }));
    viewer.absorb(response);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ state: "allowed" });
  });

  it("ignores an observation that arrived over the overlay instead of the public internet", async () => {
    // The failure this prevents is worse than having no endorsement at all.
    // Point the ingest job at the overlay and its source address becomes
    // 10.10.10.11; recorded, that would make every browser mismatch, and the
    // approval screen would tell the user -- confidently, from another city --
    // that the device in their parent's living room is not on the home network.
    await configureIngestToken();
    expect((await narrativeDailyPost(ingestRequest("10.10.10.11"))).status).toBe(200);
    expect(await endorsementOf(HOME_EGRESS)).toBe("unknown");
  });

  it("does not let an unauthenticated caller steer where home appears to be", async () => {
    // Without the token the write is refused, and the observation must not be
    // taken from it either -- otherwise anyone could nominate their own address
    // as home's and have the screen vouch for them.
    const forged = new Request(`${ORIGIN}/api/v1/camera/narrative/daily`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.2, proxy" },
      body: "{}",
    });
    await configureIngestToken();
    expect((await narrativeDailyPost(forged)).status).toBe(403);
    expect(await endorsementOf("198.51.100.2")).toBe("unknown");
  });
});

// PLAN_CAMERA_MEDIA.md §4 S3, "直连即凭证": the user's own words were "直连和
// 输入密码都可以获得凭证", and only the password path existed -- a remote
// approval step nobody asked for sat in front of the other one. A
// registration whose egress matches home's currently observed one is now
// granted a credential on the spot, in the SAME request that registered it,
// with no click, no /login, and no /devices call anywhere in between.
describe("§S3 direct grant: home-network endorsement skips approval entirely", () => {
  const INGEST_TOKEN = "test-only-ingest-token-not-a-real-secret";

  async function configureIngestToken(): Promise<void> {
    const directory = await mkdtemp(join(tmpdir(), "device-access-direct-grant-"));
    temporaryDirectories.push(directory);
    const tokenPath = join(directory, "ingest-token.txt");
    await writeFile(tokenPath, INGEST_TOKEN);
    process.env.CAMERA_NARRATIVE_INGEST_TOKEN_FILE = tokenPath;
  }

  function ingestRequest(egress: string): Request {
    return new Request(`${ORIGIN}/api/v1/camera/narrative/daily`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        "content-type": "application/json",
        "x-forwarded-for": `${egress}, proxy`,
      },
      body: JSON.stringify({
        object_id: 2,
        date: "2026-09-07",
        status: "reported",
        summary: "占位文本，非真实叙事。",
        model_version: "test",
        generated_at: new Date().toISOString(),
      }),
    });
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("grants a working credential on the very first request, with zero calls to /login or /devices", async () => {
    await configureIngestToken();
    expect((await narrativeDailyPost(ingestRequest(HOME_EGRESS))).status).toBe(200);

    const viewer = jar();
    const response = await accessGet(request("/api/v1/camera/access", { egress: HOME_EGRESS }));
    viewer.absorb(response);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ state: "allowed" });
    expect(viewer.get("home_device_id")).toBeTruthy();
    expect(viewer.get("home_camera_session")).toBeTruthy();

    // The proof of zero interaction: this device can already read camera
    // data, and nothing anywhere above this line ever called loginPost or
    // devicesPost.
    const narrative = await narrativeGet(request("/api/v1/camera/narrative/daily?date=2026-09-07", { cookies: viewer.header() }));
    expect(narrative.status).toBe(200);
  });

  it("leaves no approval action behind, but leaves the device visible and revocable", async () => {
    await configureIngestToken();
    expect((await narrativeDailyPost(ingestRequest(HOME_EGRESS))).status).toBe(200);

    const viewer = jar();
    viewer.absorb(await accessGet(request("/api/v1/camera/access", { egress: HOME_EGRESS })));
    const deviceId = viewer.get("home_device_id")!;

    const user = jar();
    user.absorb(await loginPost(request("/api/v1/camera/login", { body: { password: PASSWORD } })));

    const listed = await devicesGet(request("/api/v1/camera/devices", { cookies: user.header() }));
    const body = (await listed.json()) as { pending: Array<{ device_id: string }>; approved: Array<{ device_id: string }> };
    // Not sitting in the pending list waiting for a click -- there is nothing
    // left to click, it already has access.
    expect(body.pending.find((entry) => entry.device_id === deviceId)).toBeUndefined();
    // But not invisible either. The CGNAT risk this path accepts knowingly
    // (another customer on the same carrier can share home's observed egress
    // address) means the user has to be able to find and undo this, and the
    // existing approved-devices list plus revoke path is how -- unchanged,
    // because grantDirectCredential reuses the same approved_at/revoked_at
    // standing an approved device already gets.
    expect(body.approved.find((entry) => entry.device_id === deviceId)).toBeTruthy();

    const revoke = await devicesPost(request("/api/v1/camera/devices", { cookies: user.header(), body: { device_id: deviceId, action: "revoke" } }));
    expect(revoke.status).toBe(200);
    const afterRevoke = await narrativeGet(request("/api/v1/camera/narrative/daily?date=2026-09-07", { cookies: viewer.header() }));
    expect(afterRevoke.status).toBe(401);
  });

  it("does not silently re-grant a device the user already revoked, even though it keeps registering from home", async () => {
    await configureIngestToken();
    expect((await narrativeDailyPost(ingestRequest(HOME_EGRESS))).status).toBe(200);

    const viewer = jar();
    viewer.absorb(await accessGet(request("/api/v1/camera/access", { egress: HOME_EGRESS })));
    const deviceId = viewer.get("home_device_id")!;

    const user = jar();
    user.absorb(await loginPost(request("/api/v1/camera/login", { body: { password: PASSWORD } })));
    const revoke = await devicesPost(request("/api/v1/camera/devices", { cookies: user.header(), body: { device_id: deviceId, action: "revoke" } }));
    expect(revoke.status).toBe(200);

    // Same device id, still the home-network egress, polling again -- a
    // revoke must not be undoable just by asking again from an address that
    // currently looks like home.
    const again = await accessGet(request("/api/v1/camera/access", { cookies: `home_device_id=${deviceId}`, egress: HOME_EGRESS }));
    expect(again.status).toBe(401);
    await expect(again.json()).resolves.toMatchObject({ state: "revoked" });
  });

  it("still requires approval when the egress does not match home's observed one", async () => {
    await configureIngestToken();
    expect((await narrativeDailyPost(ingestRequest(HOME_EGRESS))).status).toBe(200);

    const stranger = jar();
    const response = await accessGet(request("/api/v1/camera/access", { egress: "198.51.100.9" }));
    stranger.absorb(response);
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ state: "awaiting-approval" });
    expect(stranger.get("home_camera_session")).toBeUndefined();
  });

  it("stops auto-granting once the home-egress observation is older than HOME_EGRESS_OBSERVATION_MAX_AGE_MS", async () => {
    await configureIngestToken();
    const observedAt = new Date("2026-09-01T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(observedAt);
    expect((await narrativeDailyPost(ingestRequest(HOME_EGRESS))).status).toBe(200);

    // One millisecond past the window (domain/device-authorization.ts's own
    // constant, not a hard-coded duration here) -- evaluateRegistrationEndorsement
    // itself already returns 'unknown' past this point, and this proves the
    // wiring honours that instead of caching the earlier 'home-network' read.
    vi.setSystemTime(new Date(observedAt.getTime() + HOME_EGRESS_OBSERVATION_MAX_AGE_MS + 1));
    const viewer = jar();
    const response = await accessGet(request("/api/v1/camera/access", { egress: HOME_EGRESS }));
    viewer.absorb(response);
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ state: "awaiting-approval" });
    expect(viewer.get("home_camera_session")).toBeUndefined();
  });
});
