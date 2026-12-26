import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";

// Server-side companion to camera-snapshot-card.spec.ts's client-side check.
// That test watches the BROWSER's own network activity (no WebSocket opened,
// no stream URL requested) for a 2s dwell -- real, but it only proves what
// Playwright's page-level event hooks can see. PLAN_CAMERA.md §9's own
// acceptance criterion is phrased from the SERVER side instead: over a full
// 60s dwell on the home screen, go2rtc must gain no new consumer for
// `cam158`, and the camera's own RTSP session count at .158 must not move.
// This test proves that independently, by observing go2rtc and netstat on
// `.11` itself (deploy/camera-go2rtc/tests/server-side-idle-window.ps1),
// not by trusting the browser's own account of its own behavior a second
// time.
//
// Needs no CAM158_PASS: the claim under test is entirely about whether the
// dashboard's home screen talks to go2rtc, not about whether go2rtc's own
// producer can authenticate to the camera.
//
// Real cross-machine coordination, not a mock: `ssh pc` (the same SSH alias
// used throughout this project's own operational work, see ~/.ssh/config)
// starts go2rtc on `.11`, captures its baseline state, and holds a real
// window open; this test's own browser dwell happens entirely inside that
// window. Requires `.11` to be SSH-reachable from wherever this runs and
// deploy/camera-go2rtc/'s go2rtc.exe/go2rtc.yaml to already be deployed
// there (README.md) -- like the go2rtc directory's own PowerShell tests,
// this is a real-infrastructure test, not part of a fully offline suite.
test("home screen produces no new go2rtc consumer or new .158 RTSP session over a 60s dwell", async ({ page }) => {
  test.setTimeout(120_000);

  const windowSeconds = 70;
  const dwellMs = 60_000;
  const remoteCommand =
    `powershell -NoProfile -ExecutionPolicy Bypass -File ` +
    `"D:\\tools\\camera-go2rtc\\server-side-idle-window.ps1" -WindowSeconds ${windowSeconds}`;
  const child = spawn("ssh", ["pc", remoteCommand]);

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

  try {
    // Wait for the script's own "readyAt" marker (its baseline capture) so
    // this test's dwell is guaranteed to fall entirely inside the .11-side
    // capture window instead of racing go2rtc's own startup time.
    await expect
      .poll(() => stdout.includes("readyAt"), { timeout: 20_000, intervals: [500] })
      .toBe(true);

    await page.goto("/");
    await expect(page.getByTestId("domain-card-camera")).toBeVisible();
    await page.waitForTimeout(dwellMs);

    const exitCode = await new Promise<number | null>((resolve) => child.on("close", resolve));
    expect(exitCode, `server-side-idle-window.ps1 failed (exit ${exitCode}); stderr: ${stderr}`).toBe(0);

    const lines = stdout.trim().split("\n").filter((line) => line.trim().length > 0);
    const result = JSON.parse(lines[lines.length - 1]) as {
      rtspBefore: number;
      rtspAfter: number;
      consumersBefore: number;
      consumersAfter: number;
      rtspUnchanged: boolean;
      consumersUnchanged: boolean;
    };

    expect(
      result.rtspUnchanged,
      `expected .158 RTSP session count unchanged over the dwell, got before=${result.rtspBefore} after=${result.rtspAfter}`,
    ).toBe(true);
    expect(
      result.consumersUnchanged,
      `expected go2rtc's cam158 consumer count unchanged over the dwell, got before=${result.consumersBefore} after=${result.consumersAfter}`,
    ).toBe(true);
  } finally {
    if (!child.killed) child.kill();
  }
});
