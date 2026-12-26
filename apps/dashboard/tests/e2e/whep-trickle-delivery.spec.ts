import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";

// WhepSignaling (features/media/whep-signaling.ts) in a real Chromium with a
// real RTCPeerConnection, talking to a real local HTTP server that plays the
// WHEP endpoint. No page.route(), no mocked fetch or RTCPeerConnection: the
// browser really gathers candidates and really sends PATCH/DELETE over the
// wire, and the server scripts only what a WHEP server decides (status codes,
// delays, whether a Location is named).
//
// The `.88` forwarding routes are not in this loop; their behaviour is covered
// by tests/integration/camera-signal-trickle.test.ts against a real loopback
// go2rtc stand-in.

type Seen = { method: string; url: string; body: string };
type Script = {
  /** Status for each successive PATCH; the last entry repeats. */
  patchStatuses: number[];
  postDelayMs: number;
  location: string | null;
};

let server: Server;
let origin: string;
let bundle = "";
let seen: Seen[] = [];
let script: Script;

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

test.beforeAll(async () => {
  const built = await build({
    entryPoints: [join(process.cwd(), "src/features/media/whep-signaling.ts")],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "WhepSignalingKit",
    alias: { "@": join(process.cwd(), "src") },
    target: "es2022",
  });
  bundle = built.outputFiles[0]!.text;

  server = createServer(async (request, response) => {
    const url = request.url ?? "";
    if (request.method === "GET" && url === "/page") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end('<!doctype html><script src="/bundle.js"></script>');
      return;
    }
    if (request.method === "GET" && url === "/bundle.js") {
      response.writeHead(200, { "Content-Type": "text/javascript" });
      response.end(bundle);
      return;
    }
    const body = await readBody(request);
    seen.push({ method: request.method ?? "", url, body });
    if (request.method === "POST") {
      await new Promise((resolve) => setTimeout(resolve, script.postDelayMs));
      const headers: Record<string, string> = { "Content-Type": "application/sdp", ETag: '"e1"' };
      if (script.location !== null) headers.Location = script.location;
      response.writeHead(201, headers);
      response.end("v=0\r\n");
    } else if (request.method === "PATCH") {
      const index = seen.filter((entry) => entry.method === "PATCH").length - 1;
      const status = script.patchStatuses[Math.min(index, script.patchStatuses.length - 1)] ?? 204;
      response.writeHead(status);
      response.end();
    } else {
      response.writeHead(204);
      response.end();
    }
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  await new Promise<void>((closed) => server.close(() => closed()));
});

test.beforeEach(() => {
  seen = [];
  script = { patchStatuses: [204], postDelayMs: 0, location: "/whep/res-1" };
});

type PageApi = {
  start(): Promise<void>;
  closeNow(): void;
  result(): Promise<{ negotiateError: string | null; generated: string[]; trickleEnded: string | null }>;
};

/** Opens the page and wires one pc + WhepSignaling; negotiate() runs in the background. */
async function open(page: import("@playwright/test").Page): Promise<void> {
  await page.goto(`${origin}/page`);
  await page.evaluate(() => {
    const kit = (window as unknown as { WhepSignalingKit: typeof import("@/features/media/whep-signaling") }).WhepSignalingKit;
    const state = { negotiateError: null as string | null, generated: [] as string[], trickleEnded: null as string | null };
    const pc = new RTCPeerConnection({ iceServers: [] });
    pc.addEventListener("icecandidate", (event) => {
      if (event.candidate?.candidate) state.generated.push(event.candidate.candidate);
    });
    const signaling = new kit.WhepSignaling(pc, "/whep", {}, {}, "application/sdp", {
      onTrickleEnded: (reason) => { state.trickleEnded = `${reason.kind}:${reason.kind === "rejected" ? reason.status : reason.failures}`; },
    });
    let negotiating: Promise<void> | null = null;
    (window as unknown as { api: PageApi }).api = {
      async start() {
        pc.createDataChannel("probe");
        await pc.setLocalDescription(await pc.createOffer());
        negotiating = signaling.negotiate().then(
          () => undefined,
          (error: Error) => { state.negotiateError = `${error.name}: ${error.message}`; },
        );
      },
      closeNow() { signaling.close(); },
      async result() {
        await negotiating;
        return state;
      },
    };
  });
}

const candidateLines = (body: string) => body.split(/\r?\n/).filter((line) => line.startsWith("a=candidate:")).map((line) => line.slice(2));
const patches = () => seen.filter((entry) => entry.method === "PATCH");

test("a PATCH that fails once is sent again, and every candidate the browser made reaches the server", async ({ page }) => {
  script.patchStatuses = [502, 204];
  await open(page);
  await page.evaluate(() => (window as unknown as { api: PageApi }).api.start());

  // The end-of-candidates marker only goes out in an acknowledged PATCH once
  // the retry (0.5s after the 502) succeeded.
  await expect.poll(() => patches().some((entry, index) => index > 0 && entry.body.includes("a=end-of-candidates")), { timeout: 10_000 }).toBe(true);

  const result = await page.evaluate(() => (window as unknown as { api: PageApi }).api.result());
  expect(result.negotiateError).toBeNull();
  expect(result.generated.length).toBeGreaterThan(0);

  expect(patches()[0]).toBeDefined();
  const acknowledged = patches().slice(1).flatMap((entry) => candidateLines(entry.body));
  expect(new Set(acknowledged)).toEqual(new Set(result.generated));
  // The failed batch was resent, not skipped: what the 502 answered is inside what was acknowledged.
  for (const line of candidateLines(patches()[0]!.body)) expect(acknowledged).toContain(line);
  expect(result.trickleEnded).toBeNull();
});

test("a PATCH the server refuses ends delivery and says why, with no further PATCH", async ({ page }) => {
  script.patchStatuses = [404];
  await open(page);
  await page.evaluate(() => (window as unknown as { api: PageApi }).api.start());

  await expect.poll(() => patches().length, { timeout: 10_000 }).toBe(1);
  // Longer than the first backoff step (0.5s): a retry would have shown up by now.
  await page.waitForTimeout(1_500);
  expect(patches()).toHaveLength(1);

  const result = await page.evaluate(() => (window as unknown as { api: PageApi }).api.result());
  expect(result.trickleEnded).toBe("rejected:404");
});

test("closing while the offer is still on the wire deletes the resource the server then created", async ({ page }) => {
  script.postDelayMs = 800;
  await open(page);
  await page.evaluate(() => (window as unknown as { api: PageApi }).api.start());
  await page.evaluate(() => (window as unknown as { api: PageApi }).api.closeNow());

  const result = await page.evaluate(() => (window as unknown as { api: PageApi }).api.result());
  expect(result.negotiateError).toContain("WhepSignalingClosedError");
  await expect.poll(() => seen.filter((entry) => entry.method === "DELETE").map((entry) => entry.url), { timeout: 5_000 }).toEqual(["/whep/res-1"]);
  expect(patches()).toHaveLength(0);
});

test("a 201 that names no resource is a failed negotiation", async ({ page }) => {
  script.location = null;
  await open(page);
  await page.evaluate(() => (window as unknown as { api: PageApi }).api.start());

  const result = await page.evaluate(() => (window as unknown as { api: PageApi }).api.result());
  expect(result.negotiateError).toContain("WhepSignalingNegotiationError");
  expect(result.negotiateError).toContain("Location");
  await page.waitForTimeout(500);
  expect(patches()).toHaveLength(0);
});
