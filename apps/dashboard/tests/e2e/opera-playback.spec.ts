import { readFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { expect, test, type Page } from "@playwright/test";
import { readOpera, restorePosition } from "../support/opera-fixture";

// 戏曲点播 (PLAN_ONDEMAND_PLAYBACK.md §8), black-box with a REAL picture: the real Jellyfin catalogue and a real file from
// `.11` (.handfree-output/opera-real, same relative path; the one performance this machine has, see
// tests/support/opera-fixture.ts), over the /opera page's data session out of the new go2rtc. Nothing is intercepted.
// The stack must already be up: the new go2rtc exe (its `datasession:` block with the opera scope rooted at
// .handfree-output/opera-real), and a dashboard on PLAYWRIGHT_BASE_URL configured as in production (JELLYFIN_* and the
// opera signal route pointing at that go2rtc). The file is H.264 + AAC mp4, a `copy` stream in both browsers.
// The performance's watch position in Jellyfin is read before and written back after, so the real resume point is left
// as it was (position and played percentage are compared before and after; Played and PlayCount are not in the dashboard's
// catalogue and the dashboard never writes them). This spec starts the go2rtc itself (OPERA_E2E_GO2RTC_BIN, _CONFIG and
// _API=host:port, the one the dashboard talks to) so that the last test can really stop it. The other channels have no file here: changing channel checks the title and the "not found" message.

test.describe.configure({ mode: "serial" });

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for this spec`);
  return value;
}

let go2rtc: ChildProcess | null = null;

async function startGo2rtc() {
  if (go2rtc) return;
  const child = spawn(required("OPERA_E2E_GO2RTC_BIN"), ["-config", required("OPERA_E2E_GO2RTC_CONFIG")], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  go2rtc = child;
  const ready = new Promise<void>((resolve, reject) => {
    const onOutput = (chunk: Buffer) => { if (chunk.toString().includes("[datasession] ready")) resolve(); };
    child.stdout!.on("data", onOutput);
    child.stderr!.on("data", onOutput);
    child.once("exit", () => { if (go2rtc === child) go2rtc = null; reject(new Error("go2rtc exited before it was ready")); });
  });
  await ready;
}

async function stopGo2rtc() {
  const child = go2rtc;
  if (!child) return;
  go2rtc = null;
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  child.kill();
  await exited;
}

test.beforeAll(startGo2rtc);
test.afterAll(stopGo2rtc);

// One browser per run: E2E_ENGINE=chrome (the installed Chrome) or chromium (bundled; the default).
const engine = process.env.E2E_ENGINE === "chrome" ? { name: "chrome", channel: "chrome" as const } : { name: "chromium", channel: undefined };
test.use({ serviceWorkers: "block", channel: engine.channel, launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });

/** The item's UserData as the real Jellyfin has it; the key is read from its file into the request header only. */
async function jellyfinUserData(itemId: string) {
  const response = await fetch(`${required("OPERA_JELLYFIN_URL")}/Users/${required("OPERA_JELLYFIN_USER_ID")}/Items/${itemId}`, {
    headers: { Authorization: `MediaBrowser Token="${readFileSync(required("OPERA_JELLYFIN_API_KEY_FILE"), "utf8").trim()}"` },
  });
  expect(response.status, "Jellyfin answers").toBe(200);
  const data = ((await response.json()) as { UserData?: { PlaybackPositionTicks?: number; Played?: boolean; PlayCount?: number } }).UserData ?? {};
  return { positionSeconds: (data.PlaybackPositionTicks ?? 0) / 10_000_000, played: data.Played ?? false, playCount: data.PlayCount ?? 0 };
}

/** The channel on screen is the last one mounted (the one sliding away stays behind it). */
const picture = (page: Page) => page.locator('[data-testid="opera-feed"] video').last();
const bar = (page: Page) => page.getByTestId("opera-seek-bar").last();
const seconds = async (page: Page) => Number(await bar(page).getAttribute("aria-valuenow"));

/** Five frames presented by the channel's video (waited for as events, not polled). */
async function expectFrames(page: Page) {
  await picture(page).evaluate((video: HTMLVideoElement) => new Promise<void>((resolve) => {
    let frames = 0;
    const onFrame = () => { if (++frames >= 5) resolve(); else video.requestVideoFrameCallback(onFrame); };
    video.requestVideoFrameCallback(onFrame);
  }));
}

async function openOpera(page: Page, id: string) {
  await page.setViewportSize({ width: 412, height: 915 });
  await page.goto(`/opera?id=${id}`);
  await expect(page.getByTestId("opera-feed")).toBeVisible({ timeout: 30_000 });
}

/** A finger dragged up the stage, away from the centred buttons: the next channel. */
async function swipeUp(page: Page) {
  const box = (await page.getByTestId("opera-feed").boundingBox())!;
  const x = box.x + box.width * 0.2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 120, { steps: 4 });
  await page.mouse.move(x, y - 240, { steps: 4 });
  await page.mouse.up();
}

{
  test.describe(engine.name, () => {
    test("play, drag, carry on where it stopped, and change channel", async ({ page }, info) => {
      const { items, index, item } = await readOpera(page);
      const userDataBefore = await jellyfinUserData(item.id);
      let restored = false;
      try {
        await openOpera(page, item.id);

        // 起播
        await page.getByTestId("opera-play").click();
        await expectFrames(page);
        await expect(bar(page)).toBeVisible();
        const total = Number(await bar(page).getAttribute("aria-valuemax"));
        expect(Math.abs(total - item.durationSeconds)).toBeLessThan(3);
        await page.screenshot({ path: `test-results/acceptance/opera-playing-${engine.name}-${info.project.name}.png` });

        // 拖动: a click on the bar at 60% plays from there
        const box = (await bar(page).boundingBox())!;
        await page.mouse.click(box.x + box.width * 0.6, box.y + box.height / 2);
        await expectFrames(page);
        await expect(page.getByTestId("opera-player-seeking")).toHaveCount(0);
        expect(Math.abs((await seconds(page)) - total * 0.6)).toBeLessThan(Math.max(10, total * 0.02));

        // 续播位置: pausing reports the place, and Jellyfin itself holds it
        const reported = page.waitForResponse((response) => response.url().endsWith("/api/v1/opera/progress") && response.request().method() === "POST");
        await page.getByTestId("opera-pause-toggle").click();
        expect((await reported).status(), "the report is accepted").toBeLessThan(300);
        const stoppedAt = await seconds(page);
        expect(Math.abs((await jellyfinUserData(item.id)).positionSeconds - stoppedAt), "Jellyfin has the place the playback stopped at").toBeLessThan(10);

        // 换台: the next channel has no file on this machine, so it says so
        await swipeUp(page);
        await expect(page.getByTestId("opera-title").last()).toHaveText(items[index + 1]!.title);
        await expect(page.getByTestId("opera-player-error").last()).toHaveText("这出戏暂时找不到。");
        await page.screenshot({ path: `test-results/acceptance/opera-changed-channel-${engine.name}-${info.project.name}.png` });
        await restorePosition(page, item.id, item.positionSeconds);
        restored = true;
        const userDataAfter = await jellyfinUserData(item.id);
        expect(Math.abs(userDataAfter.positionSeconds - userDataBefore.positionSeconds), "Jellyfin's resume position is as it was").toBeLessThan(1);
        expect(userDataAfter.played, "Played is as it was").toBe(userDataBefore.played);
        expect(userDataAfter.playCount, "PlayCount is as it was").toBe(userDataBefore.playCount);
      } finally {
        if (!restored) await restorePosition(page, item.id, item.positionSeconds);
      }
    });

    // Last, and for real: the go2rtc process is stopped, so the data session cannot be made.
    test("with home unreachable the big button says so, and once go2rtc is back tapping it plays", async ({ page }) => {
      const { item } = await readOpera(page);
      try {
        await stopGo2rtc();
        await openOpera(page, item.id);
        const play = page.getByTestId("opera-play");
        await expect(play).toHaveAttribute("data-state", "failed");
        await expect(play).toContainText("连不上家里的电脑");
        await startGo2rtc();
        await play.click();
        await expectFrames(page);
      } finally {
        await startGo2rtc();
        await restorePosition(page, item.id, item.positionSeconds);
      }
    });
  });
}
