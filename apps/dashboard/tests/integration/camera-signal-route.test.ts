import { afterEach, beforeEach, describe, expect, it } from "vitest";
import process from "node:process";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AddressInfo } from "node:net";
import { GET as accessGet } from "@/app/api/v1/camera/access/route";
import { POST as devicesPost } from "@/app/api/v1/camera/devices/route";
import { POST as loginPost } from "@/app/api/v1/camera/login/route";
import { POST as signalPost } from "@/app/api/v1/camera/signal/route";

// PLAN_CAMERA.md §7.2. The upstream here is a real HTTP server rather than a
// stubbed fetch, because what is being tested is precisely that this route
// makes a real request and translates its outcome into the three cases the UI
// distinguishes -- 200 / 401 / 502-503. Stubbing fetch would test the mock.

const ORIGIN = "http://127.0.0.1:3199";
const HOME_EGRESS = "203.0.113.7";
const PASSWORD = "correct-horse-battery-staple";
const OFFER_SDP = "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";
const ANSWER_SDP = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=recvonly\r\n";

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };
let upstream: Server | null = null;

async function startUpstream(
  handler: (body: string, requestUrl: string) => { status: number; body: string; headers?: Record<string, string> },
): Promise<string> {
  upstream = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      // `requestUrl` (the path + query this server actually received) is what
      // the quality-mapping tests below assert on -- it's the only place the
      // rewritten `src=` shows up, since the route never puts it in the
      // response.
      const result = handler(Buffer.concat(chunks).toString("utf8"), incoming.url ?? "");
      response.writeHead(result.status, { "Content-Type": "application/sdp", ...(result.headers ?? {}) });
      response.end(result.body);
    });
  });
  await new Promise<void>((ready) => upstream!.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/whep/cam`;
}

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "camera-signal-"));
  temporaryDirectories.push(directory);
  const secretPath = join(directory, "session-secret");
  const passwordPath = join(directory, "camera-password");
  await writeFile(secretPath, "a-test-only-hmac-key");
  await writeFile(passwordPath, PASSWORD);

  process.env.DASHBOARD_DB_PATH = join(directory, "home-energy.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = resolve(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = ORIGIN;
  process.env.DASHBOARD_SESSION_SECRET_FILE = secretPath;
  process.env.DASHBOARD_CAMERA_PASSWORD_FILE = passwordPath;
});

afterEach(async () => {
  if (upstream) {
    await new Promise<void>((closed) => upstream!.close(() => closed()));
    upstream = null;
  }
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

function signalRequest(cookies: string, rung = "0", quality?: string): Request {
  const url = new URL(`${ORIGIN}/api/v1/camera/signal`);
  url.searchParams.set("rung", rung);
  if (quality !== undefined) url.searchParams.set("quality", quality);
  return new Request(url.toString(), {
    method: "POST",
    headers: { "content-type": "application/sdp", cookie: cookies, "x-forwarded-for": `${HOME_EGRESS}, proxy` },
    body: OFFER_SDP,
  });
}

/** Walks the §7.3 flow far enough to hold a working credential. */
async function approvedViewerCookies(): Promise<string> {
  const headers = { "x-forwarded-for": `${HOME_EGRESS}, proxy`, "user-agent": "Mozilla/5.0 (iPad)" };
  const first = await accessGet(new Request(`${ORIGIN}/api/v1/camera/access`, { headers }));
  const deviceId = first.headers.getSetCookie()[0]!.split(";")[0]!.split("=")[1]!;

  const login = await loginPost(
    new Request(`${ORIGIN}/api/v1/camera/login`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    }),
  );
  const userCookie = login.headers.getSetCookie()[0]!.split(";")[0]!;
  await devicesPost(
    new Request(`${ORIGIN}/api/v1/camera/devices`, {
      method: "POST",
      headers: { ...headers, origin: ORIGIN, "content-type": "application/json", cookie: userCookie },
      body: JSON.stringify({ device_id: deviceId, action: "approve" }),
    }),
  );

  const collected = await accessGet(
    new Request(`${ORIGIN}/api/v1/camera/access`, { headers: { ...headers, cookie: `home_device_id=${deviceId}` } }),
  );
  const sessionCookie = collected.headers
    .getSetCookie()
    .map((value) => value.split(";")[0]!)
    .find((pair) => pair.startsWith("home_camera_session="))!;
  return `home_device_id=${deviceId}; ${sessionCookie}`;
}

describe("POST /api/v1/camera/signal", () => {
  it("refuses an unapproved caller before contacting any upstream", async () => {
    // Ordering matters: an unauthorized caller must not be able to make this
    // server open a connection on their behalf, and must not learn from the
    // response whether a camera is deployed here at all.
    let reached = false;
    process.env.CAMERA_SIGNAL_RUNG0_URL = await startUpstream(() => {
      reached = true;
      return { status: 201, body: ANSWER_SDP };
    });

    const response = await signalPost(signalRequest(""));
    expect(response.status).toBe(401);
    expect(reached).toBe(false);
  });

  it("relays a real offer and returns the real answer to an approved device", async () => {
    let seenOffer = "";
    process.env.CAMERA_SIGNAL_RUNG0_URL = await startUpstream((body) => {
      seenOffer = body;
      // A real WHEP server answers 201 with a Location pointing at itself.
      return { status: 201, body: ANSWER_SDP, headers: { Location: "/whep/cam/resource-42" } };
    });

    const response = await signalPost(signalRequest(await approvedViewerCookies()));
    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toContain("application/sdp");
    await expect(response.text()).resolves.toBe(ANSWER_SDP);
    expect(seenOffer).toBe(OFFER_SDP);
    // The upstream's Location names an address on `.11`. The browser must
    // never see one -- the whole point of §7.2 is that it stops touching
    // private addresses entirely.
    expect(response.headers.get("location")).toBeNull();
  });

  it("answers 503 when no camera upstream is configured, distinctly from 401", async () => {
    // §7.2's third case. "等待授权" and "摄像头暂时不可用" send the viewer to
    // two different places; collapsing them is what produced the old guessed
    // "请确认在家中 Wi-Fi 下查看".
    delete process.env.CAMERA_SIGNAL_RUNG0_URL;
    const response = await signalPost(signalRequest(await approvedViewerCookies()));
    expect(response.status).toBe(503);
  });

  it("answers 502 when the upstream is configured but unreachable, and never leaks its address", async () => {
    const address = await startUpstream(() => ({ status: 201, body: ANSWER_SDP }));
    process.env.CAMERA_SIGNAL_RUNG0_URL = address;
    await new Promise<void>((closed) => upstream!.close(() => closed()));
    upstream = null;

    const response = await signalPost(signalRequest(await approvedViewerCookies()));
    expect(response.status).toBe(502);
    const body = await response.text();
    expect(body).not.toContain("127.0.0.1");
    expect(body).not.toContain(new URL(address).port);
  });

  it("answers 502 rather than passing an upstream failure through as success", async () => {
    process.env.CAMERA_SIGNAL_RUNG0_URL = await startUpstream(() => ({ status: 500, body: "boom" }));
    const response = await signalPost(signalRequest(await approvedViewerCookies()));
    expect(response.status).toBe(502);
    await expect(response.text()).resolves.not.toContain("boom");
  });

  it("routes rung 1 to its own configured upstream (go2rtc's nvenc stream, PLAN_GO2RTC.md §7.1①) and rejects any other rung", async () => {
    let rung1Hits = 0;
    process.env.CAMERA_SIGNAL_RUNG0_URL = await startUpstream(() => ({ status: 201, body: "rung0" }));
    const cookies = await approvedViewerCookies();

    // Start a second upstream for rung 1 on its own port.
    const second = createServer((incoming, response) => {
      incoming.resume();
      incoming.on("end", () => {
        rung1Hits += 1;
        response.writeHead(201, { "Content-Type": "application/sdp" });
        response.end(ANSWER_SDP);
      });
    });
    await new Promise<void>((ready) => second.listen(0, "127.0.0.1", ready));
    process.env.CAMERA_SIGNAL_RUNG1_URL = `http://127.0.0.1:${(second.address() as AddressInfo).port}/whep/cam`;
    try {
      const response = await signalPost(signalRequest(cookies, "1"));
      expect(response.status).toBe(201);
      expect(rung1Hits).toBe(1);

      const bogus = await signalPost(signalRequest(cookies, "7"));
      expect(bogus.status).toBe(400);
    } finally {
      await new Promise<void>((closed) => second.close(() => closed()));
    }
  });

  it("refuses an unapproved caller even carrying a bogus quality, before validation runs", async () => {
    // Same ordering property as the base "refuses an unapproved caller"
    // case above, exercised with an input that WOULD 400 for an approved
    // caller -- requireCameraAccess must still win, not just for the
    // well-formed requests.
    let reached = false;
    process.env.CAMERA_SIGNAL_RUNG0_URL = await startUpstream(() => {
      reached = true;
      return { status: 201, body: ANSWER_SDP };
    });

    const response = await signalPost(signalRequest("", "0", "not-a-real-quality"));
    expect(response.status).toBe(401);
    expect(reached).toBe(false);
  });

  describe("quality mapping (PLAN_CAMERA_QUALITY.md §2)", () => {
    // The four values the plan's table names, and the go2rtc stream each one
    // must resolve to -- deploy/camera-go2rtc/go2rtc.yaml.example defines
    // exactly these four stream names, all self-looped onto cam158's own
    // producer 0 so the camera only ever has one RTSP session open.
    const EXPECTED_STREAM: Record<string, string> = {
      passthrough: "cam158_hd",
      "1080": "cam158_1080",
      "720": "cam158_720",
      "480": "cam158_480",
    };

    for (const [quality, stream] of Object.entries(EXPECTED_STREAM)) {
      it(`maps quality=${quality} to src=${stream} on the upstream request`, async () => {
        let seenUrl = "";
        process.env.CAMERA_SIGNAL_RUNG0_URL = await startUpstream((_body, url) => {
          seenUrl = url;
          return { status: 201, body: ANSWER_SDP };
        });

        const response = await signalPost(signalRequest(await approvedViewerCookies(), "0", quality));
        expect(response.status).toBe(201);
        // seenUrl is whatever incoming.url actually was on the TEST upstream
        // server -- the only place the rewritten `src` shows up, since the
        // route strips the upstream's own Location header from the response
        // (asserted above) and never echoes the request URL back.
        expect(new URL(seenUrl, "http://127.0.0.1").searchParams.get("src")).toBe(stream);
      });
    }

    it("defaults to src=cam158_720 when quality is omitted", async () => {
      let seenUrl = "";
      process.env.CAMERA_SIGNAL_RUNG0_URL = await startUpstream((_body, url) => {
        seenUrl = url;
        return { status: 201, body: ANSWER_SDP };
      });

      const response = await signalPost(signalRequest(await approvedViewerCookies()));
      expect(response.status).toBe(201);
      expect(new URL(seenUrl, "http://127.0.0.1").searchParams.get("src")).toBe("cam158_720");
    });

    it("rejects an unrecognised quality with 400, the same shape as an invalid rung", async () => {
      let reached = false;
      process.env.CAMERA_SIGNAL_RUNG0_URL = await startUpstream(() => {
        reached = true;
        return { status: 201, body: ANSWER_SDP };
      });

      const response = await signalPost(signalRequest(await approvedViewerCookies(), "0", "4k"));
      expect(response.status).toBe(400);
      expect(reached).toBe(false);
    });

    it("ignores quality on rung 1 -- go2rtc's nvenc stream is one shared encoder session with its own control loop (WP4), not a per-viewer format to pick", async () => {
      const cookies = await approvedViewerCookies();
      process.env.CAMERA_SIGNAL_RUNG0_URL = await startUpstream(() => ({ status: 201, body: "rung0" }));

      let rung1Hits = 0;
      const second = createServer((incoming, response) => {
        incoming.resume();
        incoming.on("end", () => {
          rung1Hits += 1;
          response.writeHead(201, { "Content-Type": "application/sdp" });
          response.end(ANSWER_SDP);
        });
      });
      await new Promise<void>((ready) => second.listen(0, "127.0.0.1", ready));
      process.env.CAMERA_SIGNAL_RUNG1_URL = `http://127.0.0.1:${(second.address() as AddressInfo).port}/whep/cam`;
      try {
        // A quality value that would 400 on rung 0 must not be rejected here
        // -- rung 1 never looks at the param at all.
        const response = await signalPost(signalRequest(cookies, "1", "does-not-exist"));
        expect(response.status).toBe(201);
        expect(rung1Hits).toBe(1);
      } finally {
        await new Promise<void>((closed) => second.close(() => closed()));
      }
    });
  });

  it("rejects an SDP offer larger than 256 KiB with 413 before contacting upstream", async () => {
    let reached = false;
    process.env.CAMERA_SIGNAL_RUNG0_URL = await startUpstream(() => {
      reached = true;
      return { status: 201, body: ANSWER_SDP };
    });
    const cookies = await approvedViewerCookies();
    const oversized = "a".repeat(256 * 1024 + 1);
    const req = new Request(`${ORIGIN}/api/v1/camera/signal?rung=0&quality=720`, {
      method: "POST",
      headers: { "content-type": "application/sdp", cookie: cookies, "x-forwarded-for": `${HOME_EGRESS}, proxy` },
      body: oversized,
    });
    const response = await signalPost(req);
    expect(response.status).toBe(413);
    expect(reached).toBe(false);
  });
});
