import { mkdirSync, readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { overlapsShanghaiNight } from "../../src/contracts/camera-detections";
import { cameraRecordingTimelineSchema } from "../../src/contracts/camera-recordings";
import { groupSegmentsIntoVisits, type Visit, type VisitSegment } from "../../src/domain/camera/visit-grouping";
import { openCameraDetail, shownDay } from "../support/camera-timeline-fixtures";
import { applyApprovedCameraSession } from "../support/camera-approved-session";

// Black-box checks of the YOLO half of the camera status pill and its sheet against the REAL local server (`pnpm start:local-e2e` with
// CAMERA_NARRATIVE_INGEST_TOKEN_FILE pointing at a temp token file whose path is in YOLO_E2E_TOKEN_FILE; YOLO_E2E_DB
// is that server's DASHBOARD_DB_PATH). No page.route, no stubbed fetch. The heartbeat is written the way `.11` writes
// it: a real `PUT /api/v1/camera/detections/status` with the ingest token. "Offline" is made the real way too: the
// stored heartbeat is aged in the server's own database, because online is the server's verdict on when it last heard.
//
// Collapsed: the camera status pill in the dialog's title row carries a YOLO dot (and a Qwen dot) after the camera's own state.
// Opened (a tap on the pill): the sheet has a Qwen block and a YOLO block, one under the other; the YOLO block has the state,
// the frontier, today's count and today's marks, each of which jumps to its moment like a toast does and closes the sheet.
//
// The live preview is put on the lowest tier (480) before the page loads, every page is open for under 20 s, and no
// recording is ever played: the player is closed the moment it has been asked to start.
const SHOTS = "E:/JETB/pythons/playground/homeassitant/.handfree-output/camera-yolo/status2";
mkdirSync(SHOTS, { recursive: true });

const TOKEN_FILE = process.env.YOLO_E2E_TOKEN_FILE ?? "";
const DB_PATH = process.env.YOLO_E2E_DB ?? "";
const PHONES = [
  { name: "360x780", width: 360, height: 780 },
  { name: "412x915", width: 412, height: 915 },
] as const;
const PAGE_BUDGET_MS = 20_000;

type Mark = { start: string; end: string; instant: string; patterns: string[]; reason: string; confidence: number; frame_filename: string };
type Run = { start: number; end: number };

function token(): string {
  if (!TOKEN_FILE) throw new Error("YOLO_E2E_TOKEN_FILE is not set");
  return readFileSync(TOKEN_FILE, "utf8").trim();
}

const iso = (ms: number) => new Date(ms).toISOString();
const two = (value: number) => String(value).padStart(2, "0");
const clock = (ms: number) => `${two(new Date(ms).getHours())}:${two(new Date(ms).getMinutes())}`;
const dateKey = (ms: number) => `${new Date(ms).getFullYear()}-${two(new Date(ms).getMonth() + 1)}-${two(new Date(ms).getDate())}`;

function heartbeat(extra: Record<string, unknown> = {}) {
  return {
    object_id: 2, updated_at: iso(Date.now()), state: "running", paused_reason: null, mode: "head",
    backlog: { oldest_instant: null, remaining: 0 }, fps: 2, realtime_x: 3.1, ...extra,
  };
}

const STATES = {
  running: { body: () => heartbeat(), short: "运行", label: "YOLO · 运行中" },
  paused: { body: () => heartbeat({ state: "paused", paused_reason: "直播优先", mode: "backlog", backlog: { oldest_instant: iso(Date.now() - 86_400_000), remaining: 640 } }), short: "暂停", label: "YOLO · 已暂停（直播优先）" },
  backlog: { body: () => heartbeat({ mode: "backlog", backlog: { oldest_instant: new Date(new Date().getFullYear(), 9, 8, 15, 0).toISOString(), remaining: 812 }, realtime_x: 2.9 }), short: "补录", label: "YOLO · 补录到 10月8日 15:00" },
  idle: { body: () => heartbeat({ state: "idle" }), short: "跟上", label: "YOLO · 已跟上" },
} as const;

async function putStatus(request: APIRequestContext, body: unknown) {
  const response = await request.put("/api/v1/camera/detections/status", { headers: { Authorization: `Bearer ${token()}` }, data: body });
  expect(response.status(), await response.text()).toBe(200);
}

/** The server's own idea of "last heard": aged here, in its database, never in the payload. */
function ageHeartbeat(seconds: number) {
  const database = new Database(DB_PATH);
  try {
    database.pragma("busy_timeout = 5000");
    database.prepare("UPDATE camera_detection_status SET received_at = ?").run(iso(Date.now() - seconds * 1000));
  } finally {
    database.close();
  }
}

function localMidnight(): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

/** A mark the way `build_marks` writes it for an episode [startMs, startMs + seconds]. */
function realMark(startMs: number, seconds: number): Mark {
  const endMs = startMs + seconds * 1000;
  const night = overlapsShanghaiNight(startMs, endMs);
  const linger = seconds >= 60;
  const patterns = ["person", ...(linger ? ["person_linger"] : []), ...(night ? ["person_night"] : [])];
  let reason = night ? "夜间有人" : "有人出现";
  if (linger) reason += ` · 停留约 ${Math.max(1, Math.round(seconds / 60))} 分钟`;
  const instant = iso(startMs + Math.floor(seconds / 2) * 1000);
  return { start: iso(startMs), end: iso(endMs), instant, patterns, reason, confidence: 0.9, frame_filename: `yolo_2_${instant.replace(/[:.]/g, "-")}.jpg` };
}

async function putToday(request: APIRequestContext, marks: Mark[]) {
  const dayStart = localMidnight();
  const response = await request.put("/api/v1/camera/detections", {
    headers: { Authorization: `Bearer ${token()}` },
    data: { object_id: 2, day_start: iso(dayStart), day_end: iso(dayStart + 24 * 3600_000), model_version: "yolo11n-onnx-e2e+rules-v1", marks },
  });
  expect(response.status(), await response.text()).toBe(200);
}

/** Marks placed minutes after midnight (old, so never a toast), for tests that only count and list them. */
const earlyMarks = (count: number) => Array.from({ length: count }, (_, index) => realMark(localMidnight() + (60 + index * 300) * 1000, 10));

let openedAt = 0;
function withinBudget() {
  expect(Date.now() - openedAt, "the camera page stayed open longer than the approved 20 s").toBeLessThan(PAGE_BUDGET_MS);
}

async function openCamera(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.localStorage.setItem("camera-preview-quality", "480");
    window.localStorage.setItem("camera-preview-quality-migrated-1080", "1");
  });
  await applyApprovedCameraSession(page);
  openedAt = Date.now();
  await openCameraDetail(page);
  await expect(shownDay(page)).toHaveCount(1, { timeout: 15_000 });
}

/** The pill is one line, inside the viewport, with both dots in it. */
async function expectCompactPill(page: Page, width: number) {
  const geometry = await page.evaluate(() => {
    const pill = document.querySelector('[data-testid="camera-observability-badge"]')!.getBoundingClientRect();
    return { top: pill.top, bottom: pill.bottom, left: pill.left, right: pill.right, height: pill.height };
  });
  console.log(`pill geometry ${width}:`, JSON.stringify(geometry));
  expect(geometry.right, "the pill leaves the viewport").toBeLessThanOrEqual(width + 0.5);
  expect(geometry.left).toBeGreaterThanOrEqual(0);
  expect(geometry.height, "the pill wrapped onto a second line").toBeLessThan(33);
  await expect(page.getByTestId("camera-qwen-dot")).toBeVisible();
  await expect(page.getByTestId("camera-yolo-dot")).toBeVisible();
}

/** Nothing in the panel is cut off or sticks out of the viewport. */
async function expectPanelFits(page: Page, width: number) {
  const problems = await page.evaluate((viewportWidth) => {
    const out: string[] = [];
    const panel = document.querySelector('[data-testid="camera-yolo-panel"]') as HTMLElement | null;
    if (!panel) return ["no yolo panel"];
    for (const element of Array.from(panel.querySelectorAll("*")) as HTMLElement[]) {
      const box = element.getBoundingClientRect();
      if (box.width === 0) continue;
      if (box.right > viewportWidth + 0.5 || box.left < -0.5) out.push(`${element.tagName} ${element.dataset.testid ?? ""} outside viewport`);
      if (element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).display !== "inline") out.push(`${element.tagName} ${element.dataset.testid ?? ""} clipped x`);
      if (getComputedStyle(element).textOverflow === "ellipsis") out.push(`${element.dataset.testid ?? element.tagName} ellipsis`);
    }
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth) out.push("page scrolls sideways");
    return out;
  }, width);
  expect(problems).toEqual([]);
}

const titleRow = (page: Page) => page.getByTestId("detail-title-row");

async function openSheet(page: Page) {
  await page.getByTestId("camera-observability-badge").click();
  await expect(page.getByTestId("camera-observability-panel")).toBeVisible();
  await expect(page.getByTestId("camera-yolo-panel")).toBeVisible();
}

test.use({ serviceWorkers: "block" });

test.describe("the YOLO status route, over real HTTP", () => {
  test("rejects a missing or wrong token, a malformed body and a path in the reason; reads need camera access", async ({ request }) => {
    const url = "/api/v1/camera/detections/status";
    expect((await request.put(url, { data: heartbeat() })).status()).toBe(403);
    expect((await request.put(url, { headers: { Authorization: "Bearer not-the-token" }, data: heartbeat() })).status()).toBe(403);
    const auth = { Authorization: `Bearer ${token()}` };
    expect((await request.put(url, { headers: auth, data: heartbeat({ state: "paused" }) })).status()).toBe(400);
    expect((await request.put(url, { headers: auth, data: heartbeat({ state: "paused", paused_reason: "D:\\tools\\x" }) })).status()).toBe(400);
    expect((await request.put(url, { headers: auth, data: { ...heartbeat(), host: "x" } })).status()).toBe(400);
    expect((await request.put(url, { headers: auth, data: heartbeat() })).status()).toBe(200);
    expect((await request.get(url)).status()).toBe(401);       // no approved session on this bare request context
  });
});

test.describe("the YOLO state in the status pill and its sheet", () => {
  test.afterEach(async ({ request }) => {
    await putToday(request, []);
    ageHeartbeat(3600);
  });

  for (const phone of PHONES) {
    for (const [name, state] of Object.entries(STATES)) {
      test(`${name}: a compact pill and YOLO details in its sheet at ${phone.name}`, async ({ page, request }) => {
        await page.setViewportSize({ width: phone.width, height: phone.height });
        await putToday(request, earlyMarks(2));
        await putStatus(request, state.body());
        await openCamera(page);

        await expectCompactPill(page, phone.width);
        await titleRow(page).screenshot({ path: `${SHOTS}/pill-${name}-${phone.name}.png` });
        await openSheet(page);
        const dot = page.getByTestId("camera-yolo-dot");
        await expect(dot).toHaveAttribute("data-state", name === "backlog" ? "backlog" : name);
        await expect(dot).toHaveAttribute("aria-label", expect.stringContaining(state.label));
        await expect(page.getByTestId("camera-qwen-section")).toBeVisible();        // the Qwen block is above it in the same sheet
        await expect(page.getByTestId("camera-qwen-progress")).toBeVisible();
        await expect(page.getByTestId("camera-yolo-label")).toHaveText(state.label);
        await expect(page.getByTestId("camera-yolo-count")).toHaveText("今天 2 个标记");
        // The sentence carries the remaining count; there is no second line repeating it, and no "0 left".
        await expect(page.getByTestId("camera-yolo-remaining")).toHaveCount(0);
        if (name === "backlog") await expect(page.getByTestId("camera-yolo-detail")).toContainText("还剩 812 段");
        await expect(page.getByTestId("camera-yolo-panel")).not.toContainText("还要查");
        await expect(page.getByTestId("camera-yolo-panel")).not.toContainText("0 段");
        await expect(page.getByTestId("camera-yolo-mark")).toHaveCount(2);
        await expectPanelFits(page, phone.width);
        await titleRow(page).screenshot({ path: `${SHOTS}/panel-yolo-${name}-${phone.name}.png` });
        withinBudget();
      });
    }

    test(`offline (aged by the server's own clock): 离线 in the sheet at ${phone.name}`, async ({ page, request }) => {
      await page.setViewportSize({ width: phone.width, height: phone.height });
      await putToday(request, earlyMarks(1));
      await putStatus(request, heartbeat({ updated_at: iso(Date.now()) }));   // the payload claims to be fresh
      ageHeartbeat(46);
      await openCamera(page);
      await expectCompactPill(page, phone.width);
      await titleRow(page).screenshot({ path: `${SHOTS}/pill-offline-${phone.name}.png` });
      await openSheet(page);
      await expect(page.getByTestId("camera-yolo-dot")).toHaveAttribute("data-state", "offline");
      await expect(page.getByTestId("camera-yolo-label")).toHaveText("YOLO · 离线");
      await expect(page.getByTestId("camera-yolo-count")).toHaveText("今天 1 个标记");
      await expectPanelFits(page, phone.width);
      await titleRow(page).screenshot({ path: `${SHOTS}/panel-yolo-offline-${phone.name}.png` });
      withinBudget();
    });

    test(`both blocks are in the sheet at once, Qwen first, and its live stream only runs while the sheet is open at ${phone.name}`, async ({ page, request }) => {
      await page.setViewportSize({ width: phone.width, height: phone.height });
      await putToday(request, earlyMarks(1));
      await putStatus(request, STATES.running.body());
      const streams: string[] = [];
      page.on("request", (req) => { if (new URL(req.url()).pathname === "/api/v1/camera/narrative/live-stream") streams.push(req.url()); });
      await openCamera(page);
      expect(streams, "the Qwen stream must not be open before the sheet is").toEqual([]);

      await openSheet(page);
      await expect(page.getByTestId("qwen-live-panel")).toBeVisible();
      const qwenBox = (await page.getByTestId("camera-qwen-section").boundingBox())!;
      const yoloBox = (await page.getByTestId("camera-yolo-section").boundingBox())!;
      expect(qwenBox.y, "Qwen is above YOLO").toBeLessThan(yoloBox.y);
      await expect.poll(() => streams.length).toBeGreaterThan(0);
      await titleRow(page).screenshot({ path: `${SHOTS}/sheet-${phone.name}.png` });
      withinBudget();
    });
  }

  test("the pill follows the marker through the page's own 10 s poll (no reload)", async ({ page, request }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    await putStatus(request, STATES.running.body());
    await openCamera(page);
    await expect(page.getByTestId("camera-yolo-dot")).toHaveAttribute("data-state", "running");
    await putStatus(request, STATES.paused.body());
    await expect(page.getByTestId("camera-yolo-dot")).toHaveAttribute("data-state", "paused", { timeout: 12_000 });
    await expectCompactPill(page, 360);
    withinBudget();
  });

  test("with no heartbeat ever received the pill says 离线", async ({ page }) => {
    const database = new Database(DB_PATH);
    try {
      database.prepare("DELETE FROM camera_detection_status").run();
    } finally {
      database.close();
    }
    await page.setViewportSize({ width: 360, height: 780 });
    await openCamera(page);
    await expect(page.getByTestId("camera-yolo-dot")).toHaveAttribute("data-state", "offline");
    await expectCompactPill(page, 360);
    withinBudget();
  });
});

/** Today's real recordings, read the way the page reads them: joined into runs and grouped into visits. */
async function readRecordedDay(page: Page): Promise<{ runs: Run[]; visits: Visit<VisitSegment>[] }> {
  await applyApprovedCameraSession(page);
  const midnight = localMidnight();
  const query = `object_id=2&start=${encodeURIComponent(iso(midnight))}&end=${encodeURIComponent(iso(Date.now()))}`;
  const response = await page.request.get(`/api/v1/camera/recordings?${query}`, { timeout: 15_000 });
  expect(response.status(), "the recordings read").toBe(200);
  const parsed = cameraRecordingTimelineSchema.parse(await response.json());
  const segments: VisitSegment[] = parsed.segments
    .map((segment) => ({ start: Date.parse(segment.start), end: Date.parse(segment.end) }))
    .filter((segment) => segment.start >= midnight && segment.end > segment.start)
    .sort((a, b) => a.start - b.start);
  const runs: Run[] = [];
  for (const segment of segments) {
    const last = runs[runs.length - 1];
    if (last && segment.start - last.end <= 1500) last.end = Math.max(last.end, segment.end);
    else runs.push({ start: segment.start, end: segment.end });
  }
  return { runs, visits: groupSegmentsIntoVisits(segments) };
}

test.describe("today's marks in the YOLO tab jump like a toast", () => {
  test.afterEach(async ({ request }) => {
    await putToday(request, []);
    ageHeartbeat(3600);
  });

  for (const phone of PHONES) {
    test(`tapping a listed mark opens that visit and asks the player to start 3 s before it at ${phone.name}`, async ({ page, request }) => {
      await page.setViewportSize({ width: phone.width, height: phone.height });
      const day = await readRecordedDay(page);
      // Older than the server's ten-minute toast window, so listing them raises no toast.
      const old = day.runs.filter((run) => run.end < Date.now() - 15 * 60_000 && run.end - run.start >= 14_000);
      test.skip(old.length < 2, `fewer than two recordings older than 15 minutes today (${old.length}): no realistic marks to place`);
      const marks = [old[0]!, old[old.length - 1]!].map((run) => realMark(run.start + 2000, run.end - run.start >= 72_000 ? 65 : 10));
      await putToday(request, marks);
      await putStatus(request, STATES.running.body());
      await openCamera(page);
      await openSheet(page);

      const items = page.getByTestId("camera-yolo-mark");
      await expect(items).toHaveCount(2);
      // Newest first, each with its clock time and reason in full.
      const newest = marks[1]!;
      const oldest = marks[0]!;
      await expect(items.nth(0)).toContainText(`${clock(Date.parse(newest.start))}`);
      await expect(items.nth(0)).toContainText(newest.reason);
      await expect(items.nth(1)).toContainText(`${clock(Date.parse(oldest.start))}`);
      await expect(items.nth(1)).toContainText(oldest.reason);
      await expectPanelFits(page, phone.width);
      await titleRow(page).screenshot({ path: `${SHOTS}/marks-list-${phone.name}.png` });

      const instantMs = Date.parse(oldest.instant);
      const visit = day.visits.find((candidate) => candidate.start <= instantMs && instantMs <= candidate.end);
      expect(visit, "the mark's instant is inside a real visit of the day").toBeTruthy();
      await items.nth(1).click();
      await expect(shownDay(page)).toHaveAttribute("data-testid", `camera-day-${dateKey(instantMs)}`);
      await expect(page.getByTestId("camera-visit-focus")).toHaveAttribute("data-visit-start", iso(visit!.start));
      const player = page.getByTestId("camera-playback");
      await expect(player).toHaveAttribute("data-visit-start", iso(visit!.start));
      const expectedStart = instantMs - 3000 > visit!.start && instantMs - 3000 < visit!.end ? instantMs - 3000 : visit!.start;
      await expect(player).toHaveAttribute("data-start-at", iso(expectedStart));
      await expect(page.getByTestId("camera-jump-missing")).toHaveCount(0);
      await expect(page.getByTestId("camera-observability-panel")).toHaveCount(0);   // the sheet closed so the player is in view
      await page.screenshot({ path: `${SHOTS}/marks-jump-${phone.name}.png` });

      // Not approved to play: closed the moment it has been asked to start. No media is waited for.
      await page.getByTestId("camera-playback-close").click();
      await expect(player).toHaveCount(0);
      withinBudget();
    });
  }
});
