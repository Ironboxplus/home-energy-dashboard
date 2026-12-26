// CameraLivePreview is a large stateful component and this suite runs in Node
// without a DOM, so its fencing contract is pinned on the source itself: the
// behaviour of the pieces it delegates to (fencedGetStats, isPeerConnectionAlive)
// is unit-tested in tests/domain/camera-peer-connection-state.test.ts.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(fileURLToPath(new URL("../../src/features/camera/components/camera-live-preview.tsx", import.meta.url)), "utf8");

function between(start: string, end: string, from = 0): string {
  const begin = SOURCE.indexOf(start, from);
  expect(begin, `marker not found: ${start}`).toBeGreaterThanOrEqual(0);
  const finish = SOURCE.indexOf(end, begin + start.length);
  expect(finish, `marker not found after ${start}: ${end}`).toBeGreaterThan(begin);
  return SOURCE.slice(begin, finish + end.length);
}

describe("CameraLivePreview getStats fencing (H7)", () => {
  const tick = between("const startStatsPolling = React.useCallback(", "startStatsPollingRef.current = startStatsPolling;");

  it("captures the generation and the session before asking for stats, and drops a stale report", () => {
    expect(tick).toMatch(/const myGeneration = generationRef\.current;/);
    expect(tick).toMatch(/fencedGetStats\(session\.pc, \(\) => generationRef\.current === myGeneration && sessionRef\.current === session\)/);
    expect(tick).not.toMatch(/session\.pc\.getStats\(\)\.then\(/);
  });

  it("does nothing with a null (stale or rejected) report", () => {
    expect(tick).toMatch(/if \(!report\) return;/);
  });
});

describe("CameraLivePreview retry generations (M5)", () => {
  const retries: ReadonlyArray<readonly [string, string, string]> = [
    ["handleStall", "const handleStall = React.useCallback(", "connectRung0();"],
    ["retrying-without-hevc", 'emitPreviewDiagnostics("retrying-without-hevc"', "connectRung0();"],
    ["retrying-after-no-bytes", 'emitPreviewDiagnostics("retrying-after-no-bytes"', "connectRung0();"],
  ];

  for (const [name, start, end] of retries) {
    it(`${name} starts a new generation before reconnecting, so the abandoned attempt cannot write into the new one`, () => {
      const block = between(start, end);
      expect(block).toMatch(/generationRef\.current \+= 1;/);
    });
  }
});

describe("CameraLivePreview resume gate on Chrome 74 (H6)", () => {
  it("judges a resumed session with the shared ICE-aware helper", () => {
    expect(SOURCE).toMatch(/const sessionReportsDead = session !== null && !isPeerConnectionAlive\(session\.pc\);/);
  });
});
