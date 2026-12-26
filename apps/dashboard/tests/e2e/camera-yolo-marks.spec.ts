import { mkdirSync, readFileSync } from "node:fs";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { overlapsShanghaiNight } from "../../src/contracts/camera-detections";
import { cameraRecordingTimelineSchema } from "../../src/contracts/camera-recordings";
import { groupSegmentsIntoVisits, type Visit, type VisitSegment } from "../../src/domain/camera/visit-grouping";
import { openCameraDetail, shownDay } from "../support/camera-timeline-fixtures";
import { applyApprovedCameraSession } from "../support/camera-approved-session";

// Black-box checks of the YELLOW MARKS (docs/plans/PLAN_CAM_YOLO.md §5) against the REAL local server
// (`pnpm start:local-e2e` started with CAMERA_NARRATIVE_INGEST_TOKEN_FILE pointing at a temp token file whose
// path is in YOLO_E2E_TOKEN_FILE, and CAMERA_DETECTION_FRESH_WINDOW_SECONDS=10800). No page.route, no stubbed
// fetch. The marks are written the way `.11` writes them: a real `PUT /api/v1/camera/detections` with the
// ingest token.
//
// The marks are REALISTIC: each one sits inside a real recording of today, read from the page's own
// /api/v1/camera/recordings response, and its patterns and reason follow `build_marks` exactly (night only when
// the episode overlaps 22:00-06:00 Shanghai, linger only from 60 s).
//
// Recording playback is not approved. The strip is only pressed and held (a release plays a visit). The toast
// tap DOES make the page ask its player to start; the assertion is made from the player's own attributes the
// moment it is asked, and the player is closed straight away, no media is waited for. The live preview is put on
// the lowest tier (480) before the page loads, and every page is open for under 20 s.
const SHOTS = "E:/JETB/pythons/playground/homeassitant/.handfree-output/camera-yolo/dashboard";
mkdirSync(SHOTS, { recursive: true });

const TOKEN_FILE = process.env.YOLO_E2E_TOKEN_FILE ?? "";
const PHONES = [
  { name: "360x780", width: 360, height: 780 },
  { name: "412x915", width: 412, height: 915 },
] as const;

/** The server's toast window (CAMERA_DETECTION_FRESH_WINDOW_SECONDS of the local test server). */
const FRESH_WINDOW_MS = 3 * 3600_000;
const PAGE_BUDGET_MS = 20_000;

type Mark = { start: string; end: string; instant: string; patterns: string[]; reason: string; confidence: number; frame_filename: string };
type Run = { start: number; end: number };
type RecordedDay = { runs: Run[]; visits: Visit<VisitSegment>[]; midnight: number };

function token(): string {
  if (!TOKEN_FILE) throw new Error("YOLO_E2E_TOKEN_FILE is not set: start the local server with a temp CAMERA_NARRATIVE_INGEST_TOKEN_FILE and export the same path");
  return readFileSync(TOKEN_FILE, "utf8").trim();
}

const iso = (ms: number) => new Date(ms).toISOString();
const two = (value: number) => String(value).padStart(2, "0");
const clock = (ms: number) => `${two(new Date(ms).getHours())}:${two(new Date(ms).getMinutes())}`;
const dateKey = (ms: number) => `${new Date(ms).getFullYear()}-${two(new Date(ms).getMonth() + 1)}-${two(new Date(ms).getDate())}`;

/**
 * A mark the way `build_marks` writes it for an episode [startMs, startMs + seconds]: night when it overlaps
 * 22:00-06:00 Shanghai, linger from 60 s, the reason built from both.
 */
function realMark(startMs: number, seconds: number, instantOffsetSeconds = Math.floor(seconds / 2), confidence = 0.9): Mark {
  const endMs = startMs + seconds * 1000;
  const night = overlapsShanghaiNight(startMs, endMs);
  const linger = seconds >= 60;
  const patterns = ["person", ...(linger ? ["person_linger"] : []), ...(night ? ["person_night"] : [])];
  let reason = night ? "夜间有人" : "有人出现";
  if (linger) reason += ` · 停留约 ${Math.max(1, Math.round(seconds / 60))} 分钟`;
  const instant = iso(startMs + instantOffsetSeconds * 1000);
  return { start: iso(startMs), end: iso(endMs), instant, patterns, reason, confidence, frame_filename: `yolo_2_${instant.replace(/[:.]/g, "-")}.jpg` };
}

function localMidnight(): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

/** Replace today's marks with `marks` (the writer's own whole-day semantics). */
async function putToday(request: APIRequestContext, marks: Mark[]) {
  const dayStart = localMidnight();
  const response = await request.put("/api/v1/camera/detections", {
    headers: { Authorization: `Bearer ${token()}` },
    data: { object_id: 2, day_start: iso(dayStart), day_end: iso(dayStart + 24 * 3600_000), model_version: "yolo11n-onnx-e2e+rules-v1", marks },
  });
  expect(response.status(), await response.text()).toBe(200);
  return response.json() as Promise<{ ok: boolean; stored: number; pushed: number }>;
}

let openedAt = 0;
const usedBudget = () => Date.now() - openedAt;
function withinBudget() {
  expect(usedBudget(), "the camera page stayed open longer than the approved 20 s").toBeLessThan(PAGE_BUDGET_MS);
}

/**
 * Today's real recordings, read from the same endpoint the page reads (with the approved viewer's cookie, before
 * any camera view is open). Segments are joined into continuous runs (a mark never spans a recording gap) and
 * grouped into visits the way the page does it.
 */
async function readRecordedDay(page: Page): Promise<RecordedDay> {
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
  return { runs, visits: groupSegmentsIntoVisits(segments), midnight };
}

/** Lowest live tier, set before the page loads: nothing here ever opens a better picture than it has to. */
async function lowestLiveQuality(page: Page) {
  await page.addInitScript(() => {
    window.localStorage.setItem("camera-preview-quality", "480");
    window.localStorage.setItem("camera-preview-quality-migrated-1080", "1");
  });
}

async function openStrip(page: Page): Promise<void> {
  await lowestLiveQuality(page);
  await applyApprovedCameraSession(page);
  openedAt = Date.now();
  await openCameraDetail(page);
  // The real recording index is read over the LAN: allow it a while.
  await expect(shownDay(page)).toHaveCount(1, { timeout: 15_000 });
  await expect(page.getByTestId("camera-timeline-density")).toBeVisible({ timeout: 10_000 });
}

/** Runs old enough that a mark in them is backlog, not news (outside the toast window). */
const oldRuns = (day: RecordedDay, now: number) => day.runs.filter((run) => run.end < now - FRESH_WINDOW_MS - 10 * 60_000 && run.end - run.start >= 14_000);
/** Runs inside the toast window, newest last. */
const recentRuns = (day: RecordedDay, now: number) => day.runs.filter((run) => run.start > now - FRESH_WINDOW_MS + 10 * 60_000 && run.end - run.start >= 14_000);

/** A mark placed inside `run`: 65 s when the run is long enough to hold it, else 10 s. */
function markInRun(run: Run): Mark {
  const length = (run.end - run.start) / 1000;
  const seconds = length >= 72 ? 65 : 10;
  return realMark(run.start + 2000, seconds);
}

async function pixel(page: Page, testId: string) {
  return page.getByTestId(testId).first().evaluate((element) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d")!;
    context.fillStyle = getComputedStyle(element).backgroundColor;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
    return { r, g, b, a };
  });
}

test.use({ serviceWorkers: "block" });

test.describe("marks are consistent with their patterns (build_marks), at the strip's source", () => {
  test("every mark this suite writes is one build_marks could have written", () => {
    // Guards the seeds themselves: a night label only in 22:00-06:00 Shanghai, a linger label only from 60 s.
    const day = Date.UTC(2026, 9, 8, 0, 0, 0);          // 2026-10-08 08:00 Shanghai
    expect(realMark(day, 10).patterns).toEqual(["person"]);
    expect(realMark(day, 65).patterns).toEqual(["person", "person_linger"]);
    expect(realMark(day, 65).reason).toBe("有人出现 · 停留约 1 分钟");
    const night = Date.UTC(2026, 9, 7, 18, 30, 0);      // 2026-10-08 02:30 Shanghai
    expect(realMark(night, 10).patterns).toEqual(["person", "person_night"]);
    expect(realMark(night, 10).reason).toBe("夜间有人");
    expect(realMark(night, 130).reason).toBe("夜间有人 · 停留约 2 分钟");
  });
});

test.describe("yellow marks on the day strip", () => {
  test.afterEach(async ({ request }) => {
    await putToday(request, []);
  });

  for (const phone of PHONES) {
    test(`the lane sits above the track, solid yellow, one bar per mark at ${phone.name}`, async ({ page, request }) => {
      await page.setViewportSize({ width: phone.width, height: phone.height });
      const day = await readRecordedDay(page);
      const old = oldRuns(day, Date.now());
      test.skip(old.length < 3, `fewer than three recordings older than the toast window today (${old.length}): no realistic marks to place`);
      const marks = [old[0]!, old[Math.floor(old.length / 2)]!, old[old.length - 1]!].map(markInRun);
      // Stored before the page opens: that is how a returning viewer gets them (and they are backlog, so nothing pops).
      await putToday(request, marks);
      await openStrip(page);

      const lane = page.getByTestId("camera-timeline-density-marks");
      await expect(lane).toBeVisible();
      await expect(lane).toHaveAttribute("aria-label", "3 个黄色标记");
      const bars = page.getByTestId("camera-timeline-density-mark");
      await expect(bars).toHaveCount(3);

      const geometry = await page.evaluate(() => {
        const track = document.querySelector('[data-testid="camera-timeline-density"] [data-slot="slider-track"]')!.getBoundingClientRect();
        const laneBox = document.querySelector('[data-testid="camera-timeline-density-marks"]')!.getBoundingClientRect();
        const bars = [...document.querySelectorAll('[data-testid="camera-timeline-density-mark"]')].map((element) => element.getBoundingClientRect());
        return { track: { top: track.top, left: track.left, right: track.right }, lane: { top: laneBox.top, bottom: laneBox.bottom, height: laneBox.height }, bars: bars.map((box) => ({ left: box.left, right: box.right, width: box.width })) };
      });
      console.log(`lane ${phone.name}:`, JSON.stringify(geometry));
      expect(geometry.lane.bottom).toBeLessThanOrEqual(geometry.track.top + 0.5);   // above the colour track, not on it
      expect(geometry.lane.height).toBeCloseTo(6, 0);
      for (const bar of geometry.bars) {
        expect(bar.width).toBeGreaterThanOrEqual(2.9);                              // a 10 s mark on a whole day is still a mark
        expect(bar.left).toBeGreaterThanOrEqual(geometry.track.left - 0.5);
        expect(bar.right).toBeLessThanOrEqual(geometry.track.right + 0.5);
      }
      expect(geometry.bars[0]!.left).toBeLessThan(geometry.bars[1]!.left);
      expect(geometry.bars[1]!.left).toBeLessThan(geometry.bars[2]!.left);

      // A solid yellow, not the pale hatch an unreadable stretch uses.
      const yellow = await pixel(page, "camera-timeline-density-mark");
      expect(yellow.a).toBe(255);
      expect(yellow.r).toBeGreaterThan(200);
      expect(yellow.g).toBeGreaterThan(170);
      expect(yellow.b).toBeLessThan(120);
      const hatch = await page.getByTestId("camera-timeline-density-mark").first().evaluate((element) => getComputedStyle(element).backgroundImage);
      expect(hatch).toBe("none");

      await page.getByTestId("camera-timeline-density").screenshot({ path: `${SHOTS}/strip-lane-${phone.name}.png` });
      withinBudget();
    });

    test(`pressing the strip on a mark shows why it was marked, and off it does not, at ${phone.name}`, async ({ page, request }) => {
      await page.setViewportSize({ width: phone.width, height: phone.height });
      const day = await readRecordedDay(page);
      const old = oldRuns(day, Date.now());
      test.skip(old.length < 1, "no recording older than the toast window today: no realistic mark to press");
      // The earliest recording of the day is a night one when the camera recorded before 06:00.
      const mark = markInRun(old[0]!);
      await putToday(request, [mark]);
      await openStrip(page);
      await expect(page.getByTestId("camera-timeline-density-mark")).toHaveCount(1, { timeout: 10_000 });

      const bar = await page.getByTestId("camera-timeline-density-mark").boundingBox();
      const track = await page.locator('[data-testid="camera-timeline-density"] [data-slot="slider-track"]').boundingBox();
      expect(bar && track).toBeTruthy();
      const y = track!.y + track!.height / 2;
      // Press and hold on the mark: a release would play the nearest recording, which this suite never does.
      await page.mouse.move(bar!.x + bar!.width / 2, y);
      await page.mouse.down();
      await page.mouse.move(bar!.x + bar!.width / 2 + 1, y, { steps: 2 });

      const reason = page.getByTestId("camera-timeline-density-preview-mark-reason");
      await expect(reason).toBeVisible();
      await expect(reason).toHaveText(`为什么标记：${mark.reason}`);
      console.log(`reason ${phone.name}: ${JSON.stringify(mark.reason)} patterns=${mark.patterns.join(",")} at ${clock(Date.parse(mark.start))}`);
      const head = await pixel(page, "camera-timeline-density-preview-mark");
      expect(head.r).toBeGreaterThan(200);
      expect(head.b).toBeLessThan(120);
      await expect(page.getByTestId("camera-timeline-density-preview")).toHaveCSS("opacity", "1");
      await page.screenshot({ path: `${SHOTS}/strip-reason-${phone.name}.png` });

      // Off the mark (well clear of its 8 px slop) the yellow head goes, the rest of the card stays.
      const far = bar!.x + bar!.width / 2 < track!.x + track!.width / 2 ? track!.x + track!.width - 20 : track!.x + 20;
      await page.mouse.move(far, y, { steps: 8 });
      await expect(page.getByTestId("camera-timeline-density-preview")).toBeVisible();
      await expect(page.getByTestId("camera-timeline-density-preview-mark")).toHaveCount(0);
      // The press is never released: the page (and its context) is closed with it.
      expect(await page.getByTestId("camera-playback").count()).toBe(0);
      withinBudget();
    });
  }

  test("no marks, no lane (the strip is the strip it always was)", async ({ page, request }) => {
    await putToday(request, []);
    await openStrip(page);
    await expect(page.getByTestId("camera-timeline-density-marks")).toHaveCount(0);
    withinBudget();
  });
});

test.describe("new-mark toast", () => {
  test.afterEach(async ({ request }) => {
    await putToday(request, []);
  });

  for (const phone of PHONES) {
    test(`a mark inside a real visit pops once; tapping it opens that day, that visit, and asks the player to start 3 s before the mark, at ${phone.name}`, async ({ page, request }) => {
      await page.setViewportSize({ width: phone.width, height: phone.height });
      const day = await readRecordedDay(page);
      await putToday(request, []);
      await openStrip(page);
      const toasts = page.getByTestId("camera-detection-toast");
      await expect(toasts).toHaveCount(0);

      const recent = recentRuns(day, Date.now());
      test.skip(recent.length < 1, "no recording inside the toast window today: no real visit to jump to");
      const mark = markInRun(recent[recent.length - 1]!);
      const instantMs = Date.parse(mark.instant);
      const visit = day.visits.find((candidate) => candidate.start <= instantMs && instantMs <= candidate.end);
      expect(visit, "the mark's instant is inside a real visit of the day").toBeTruthy();

      const result = await putToday(request, [mark]);
      expect(result.pushed).toBe(1);
      await expect(toasts).toHaveCount(1);
      const text = (await toasts.first().innerText()).trim();
      console.log(`toast ${phone.name}: ${JSON.stringify(text)}`);
      expect(text).toBe(`🟡 ${clock(Date.parse(mark.start))} ${mark.reason} · 点此查看`);

      // D: big, whole, nothing truncated -- the time and the reason are both there in full.
      const box = await toasts.first().boundingBox();
      expect(box!.width).toBeGreaterThan(phone.width * 0.8);
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(phone.width);
      expect(box!.y).toBeGreaterThanOrEqual(0);
      const open = toasts.first().getByTestId("camera-detection-toast-open");
      const fit = await open.evaluate((element) => {
        const style = getComputedStyle(element);
        const title = element.querySelector("*") as HTMLElement | null;
        const titleStyle = title ? getComputedStyle(title) : style;
        return {
          overflowX: element.scrollWidth - element.clientWidth,
          overflowY: element.scrollHeight - element.clientHeight,
          height: element.getBoundingClientRect().height,
          textOverflow: style.textOverflow,
          titleTextOverflow: titleStyle.textOverflow,
          lineClamp: titleStyle.getPropertyValue("-webkit-line-clamp"),
          whiteSpace: style.whiteSpace,
        };
      });
      console.log(`toast fit ${phone.name}: ${JSON.stringify(fit)}`);
      expect(fit.overflowX).toBeLessThanOrEqual(1);
      expect(fit.overflowY).toBeLessThanOrEqual(1);
      expect(fit.textOverflow).not.toBe("ellipsis");
      expect(fit.titleTextOverflow).not.toBe("ellipsis");
      expect(["normal", "none", ""]).toContain(fit.lineClamp);
      expect(fit.whiteSpace).toBe("normal");
      expect(fit.height).toBeGreaterThanOrEqual(44);                               // a finger-sized target
      await expect(toasts.first()).toHaveCSS("opacity", "1");                      // not mid-fade
      await page.screenshot({ path: `${SHOTS}/toast-${phone.name}.png` });

      // A repeat of the same PUT is not news again.
      expect((await putToday(request, [mark])).pushed).toBe(0);
      await expect(toasts).toHaveCount(1);

      // Tap: the day, the visit and the player's requested start are all the mark's.
      await open.click();
      await expect(shownDay(page)).toHaveAttribute("data-testid", `camera-day-${dateKey(instantMs)}`);
      const focus = page.getByTestId("camera-visit-focus");
      await expect(focus).toHaveAttribute("data-visit-start", iso(visit!.start));
      const player = page.getByTestId("camera-playback");
      await expect(player).toHaveAttribute("data-visit-start", iso(visit!.start));
      const expectedStart = instantMs - 3000 > visit!.start && instantMs - 3000 < visit!.end ? instantMs - 3000 : visit!.start;
      await expect(player).toHaveAttribute("data-start-at", iso(expectedStart));
      expect(expectedStart).toBe(instantMs - 3000);                                // this mark is well inside its visit
      await expect(page.getByTestId("camera-jump-missing")).toHaveCount(0);
      await expect(toasts).toHaveCount(0);                                         // the tapped one closed
      await page.screenshot({ path: `${SHOTS}/toast-tapped-${phone.name}.png` });

      // Not approved to play: the player is closed the moment it has been asked to start. No media is waited for.
      await page.getByTestId("camera-playback-close").click();
      await expect(player).toHaveCount(0);
      withinBudget();
    });
  }

  test("a mark in the first seconds of its visit starts the player at the visit's start (the 3 s lead is clamped)", async ({ page, request }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    const day = await readRecordedDay(page);
    await putToday(request, []);
    await openStrip(page);
    const now = Date.now();
    const visit = day.visits.filter((candidate) => candidate.start > now - FRESH_WINDOW_MS + 10 * 60_000 && candidate.segments[0]!.end - candidate.start >= 14_000).pop();
    test.skip(!visit, "no visit inside the toast window whose first recording is 14 s or longer");
    // An episode that begins the moment the visit does; its best frame is one second in.
    const mark = realMark(visit!.start, 10, 1);
    await putToday(request, [mark]);
    const toast = page.getByTestId("camera-detection-toast");
    await expect(toast).toHaveCount(1);
    await toast.getByTestId("camera-detection-toast-open").click();
    const player = page.getByTestId("camera-playback");
    await expect(player).toHaveAttribute("data-visit-start", iso(visit!.start));
    await expect(player).toHaveAttribute("data-start-at", iso(visit!.start));       // instant - 3 s is before the visit: clamped
    await expect(page.getByTestId("camera-visit-focus")).toHaveAttribute("data-visit-start", iso(visit!.start));
    await page.getByTestId("camera-playback-close").click();
    await expect(player).toHaveCount(0);
    withinBudget();
  });

  test("a mark with no recording behind it says so instead of inventing one", async ({ page, request }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    await putToday(request, []);
    await openStrip(page);
    const toasts = page.getByTestId("camera-detection-toast");
    // Two minutes ahead of now: nothing can have been recorded there yet.
    await putToday(request, [realMark(Date.now() + 2 * 60_000, 10)]);
    await expect(toasts).toHaveCount(1);
    await toasts.first().getByTestId("camera-detection-toast-open").click();
    const missing = page.getByTestId("camera-jump-missing");
    await expect(missing).toBeVisible();
    await expect(missing).toHaveText("那一刻的录像读不到");
    expect(await page.getByTestId("camera-playback").count()).toBe(0);
    withinBudget();
  });

  test("a backlog mark never pops a toast", async ({ page, request }) => {
    const day = await readRecordedDay(page);
    await putToday(request, []);
    await openStrip(page);
    const old = oldRuns(day, Date.now());
    test.skip(old.length < 1, "no recording older than the toast window today");
    const backlog = markInRun(old[0]!);
    expect((await putToday(request, [backlog])).pushed).toBe(0);
    // A fresh mark right after: it is the only toast, so the backlog one never popped (stream events are ordered).
    const fresh = await putToday(request, [backlog, realMark(Date.now() + 4 * 60_000, 10)]);
    expect(fresh.pushed).toBe(1);
    await expect(page.getByTestId("camera-detection-toast")).toHaveCount(1);
    withinBudget();
  });

  test("a toast goes away by itself after ten seconds", async ({ page, request }) => {
    await putToday(request, []);
    await openStrip(page);
    await putToday(request, [realMark(Date.now() + 4 * 60_000, 10)]);
    const toast = page.getByTestId("camera-detection-toast");
    await expect(toast).toHaveCount(1);
    await expect(toast).toHaveCount(0, { timeout: 12_000 });
    withinBudget();
  });

  test("a closed camera view holds no feed: nothing pops after it is left", async ({ page, request }) => {
    const streams: string[] = [];
    page.on("request", (req) => { if (req.url().includes("/api/v1/camera/detections/stream")) streams.push(req.url()); });
    await applyApprovedCameraSession(page);
    await page.goto("/");
    // The home screen is up when its camera card is: only then is "never opened the feed" meaningful.
    await expect(page.getByRole("button", { name: "打开家里摄像头详情" })).toBeVisible();
    await putToday(request, [realMark(Date.now() + 3 * 60_000, 10)]);
    expect(streams).toEqual([]);                                                      // the home screen never opens the feed
    await expect(page.getByTestId("camera-detection-toast")).toHaveCount(0);
  });
});
