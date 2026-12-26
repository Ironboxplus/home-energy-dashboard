import rawCapture from "../fixtures/webrtc-stats-real-capture.json";
import { describe, expect, it } from "vitest";
import {
  fullLogEntriesNewestFirst,
  getCameraObservabilitySnapshot,
  operationLogEntries,
  recordCameraDebugEvent,
  recordCameraWebrtcStatsSample,
  resetCameraObservabilityStoreForTests,
  resetCameraObservabilitySession,
  subscribeCameraObservability,
} from "@/features/camera/observability/camera-observability-store";

// This is a "use client" module-singleton store (see its own top-of-file
// comment for why: the badge/panel and CameraLivePreview are SIBLINGS in
// dashboard-overview.tsx's tree, so a shared store is the only path between
// "the component polling getStats()" and "the component rendering the
// panel" that does not thread a new prop through a file every other
// camera-detail change already touches). vitest's "node" environment has no
// DOM, but this module touches no DOM API at all -- it is plain JS state, a
// Set of listener callbacks, and calls into the two real domain modules
// underneath, exactly like server/services/camera-go2rtc-ice.ts's own
// CameraIceSessionStore singleton is tested directly, not through a browser.
//
// resetCameraObservabilityStoreForTests() runs at the start of every test in
// this file specifically because it IS a singleton -- unlike a fresh
// `createCameraDebugLog()` a per-test factory would give, this module's
// state persists across tests in the same file/process by construction, and
// that is the property under test in some of the cases below (append
// accumulates), so it must be reset explicitly rather than relying on
// vitest's module isolation, which does not re-evaluate an already-imported
// module between tests in the same file.

type CapturedRow = Record<string, unknown>;
type CapturedSamples = { report1: CapturedRow[]; report2: CapturedRow[]; report3: CapturedRow[] };
type Capture = { chromium: CapturedSamples | null };
const capture = rawCapture as unknown as Capture;
if (capture.chromium === null) throw new Error("no chromium capture -- see real-webrtc-stats.test.ts");
const chromiumCapture = capture.chromium;

function toReport(rows: readonly CapturedRow[]): RTCStatsReport {
  return new Map(rows.map((row) => [row.id as string, row])) as unknown as RTCStatsReport;
}

describe("camera-observability-store", () => {
  it("recordCameraDebugEvent appends into the log and notifies subscribers", () => {
    resetCameraObservabilityStoreForTests();
    let notified = 0;
    const unsubscribe = subscribeCameraObservability(() => { notified += 1; });
    recordCameraDebugEvent(1_000, "quality-change", "画质切换为 1080", { from: "720", to: "1080" });
    expect(notified).toBe(1);
    expect(getCameraObservabilitySnapshot().log.entries).toHaveLength(1);
    expect(operationLogEntries()).toHaveLength(1);
    unsubscribe();
  });

  it("operationLogEntries and fullLogEntriesNewestFirst are two views over the same appended entries (§7.2 points 1/4)", () => {
    resetCameraObservabilityStoreForTests();
    recordCameraDebugEvent(1, "quality-change", "操作 A");
    recordCameraDebugEvent(2, "fullscreen-result", "非操作事件 B");
    expect(operationLogEntries().map((e) => e.message)).toEqual(["操作 A"]);
    expect(fullLogEntriesNewestFirst().map((e) => e.message)).toEqual(["非操作事件 B", "操作 A"]);
  });

  it("an unsubscribed listener stops being notified", () => {
    resetCameraObservabilityStoreForTests();
    let notified = 0;
    const unsubscribe = subscribeCameraObservability(() => { notified += 1; });
    recordCameraDebugEvent(1, "playing", "a");
    unsubscribe();
    recordCameraDebugEvent(2, "playing", "b");
    expect(notified).toBe(1);
  });

  it("recordCameraWebrtcStatsSample, against the real capture: starts a fresh series for a new sessionKey and accumulates real samples for the same one", () => {
    resetCameraObservabilityStoreForTests();
    recordCameraWebrtcStatsSample("session-a", toReport(chromiumCapture.report1), 0);
    expect(getCameraObservabilitySnapshot().series.sessionKey).toBe("session-a");
    expect(getCameraObservabilitySnapshot().series.entries).toHaveLength(1);

    recordCameraWebrtcStatsSample("session-a", toReport(chromiumCapture.report2), 1_500);
    expect(getCameraObservabilitySnapshot().series.entries).toHaveLength(2);

    // A DIFFERENT sessionKey (a genuinely new viewing session, e.g. the
    // detail card was closed and reopened) starts a brand new series rather
    // than appending onto the old one -- §7.6 ⑥'s series-keying-by-session
    // enforced at the store boundary.
    recordCameraWebrtcStatsSample("session-b", toReport(chromiumCapture.report1), 5_000);
    expect(getCameraObservabilitySnapshot().series.sessionKey).toBe("session-b");
    expect(getCameraObservabilitySnapshot().series.entries).toHaveLength(1);
  });

  it("[the real ICE restart in the fixture] a real re-selection that stays direct/direct logs an 'ice-reselected' debug entry, not downgrade/upgrade", () => {
    resetCameraObservabilityStoreForTests();
    recordCameraWebrtcStatsSample("session-c", toReport(chromiumCapture.report1), 0);
    recordCameraWebrtcStatsSample("session-c", toReport(chromiumCapture.report2), 1_500);
    recordCameraWebrtcStatsSample("session-c", toReport(chromiumCapture.report3), 5_000); // real ICE restart happened here

    const entries = fullLogEntriesNewestFirst();
    const reselectEntry = entries.find((e) => e.kind === "ice-reselected");
    expect(reselectEntry).toBeDefined();
    expect(entries.some((e) => e.kind === "downgrade-detected")).toBe(false);
    expect(entries.some((e) => e.kind === "upgrade-detected")).toBe(false);
  });

  it("resetCameraObservabilitySession starts a fresh series immediately, without waiting for the first sample, and is a no-op for an unchanged key", () => {
    resetCameraObservabilityStoreForTests();
    recordCameraWebrtcStatsSample("session-d", toReport(chromiumCapture.report1), 0);
    expect(getCameraObservabilitySnapshot().series.entries).toHaveLength(1);

    resetCameraObservabilitySession("session-d"); // same key -- no-op
    expect(getCameraObservabilitySnapshot().series.entries).toHaveLength(1);

    resetCameraObservabilitySession("session-e"); // new key -- fresh, empty series
    expect(getCameraObservabilitySnapshot().series.sessionKey).toBe("session-e");
    expect(getCameraObservabilitySnapshot().series.entries).toHaveLength(0);
  });
});
