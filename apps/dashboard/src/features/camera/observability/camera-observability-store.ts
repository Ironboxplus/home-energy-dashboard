"use client";

// The single client-side sink for PLAN_REF.MD §7's observability panel.
// A module-singleton store, not React state owned by CameraLivePreview or by
// the badge -- the badge/panel live in dashboard-overview.tsx's detail-view
// title row (a SIBLING of CameraLivePreview, not an ancestor or descendant),
// so there is no natural prop path between "the component polling
// getStats()" and "the component rendering the panel" without either
// threading a callback prop through dashboard-overview.tsx (touching a file
// every other camera-detail change already touches) or a shared store. This
// mirrors the shape server/services/camera-go2rtc-ice.ts already uses for
// the identical reason on the server side (`cameraIceSessions`, a
// process-lifetime singleton other routes read/write without a shared
// caller) -- same idea, client side, module-lifetime instead of
// process-lifetime because a page reload IS this store's "new process".
//
// Two independent facts are held here, matching the two domain modules this
// store is a thin, side-effecting wrapper around:
//  - `log`: domain/camera/camera-debug-log.ts's CameraDebugLog (§7.2 points
//    1 and 4 -- switches/operations, and the full raw log).
//  - `series`: domain/camera/webrtc-stats.ts's WebrtcStatsSeries (§7.2
//    points 2 and 3 -- ICE/TURN state, traffic, latency), consumed here, not
//    rebuilt (commit cabf890 already did the extraction/diffing/series-keying
//    work this store only calls into).
//
// recordCameraWebrtcStatsSample also synthesizes a downgrade-detected/
// upgrade-detected debug-log entry whenever appending a sample surfaces an
// ice-reselected event that crossed the relay boundary -- computed HERE,
// once, rather than requiring every caller of appendWebrtcStatsSample
// (today: only camera-live-preview.tsx's stats-poll tick) to duplicate that
// comparison. This is the one place series mutations and log entries are
// allowed to interact; every other write to either one is independent.

import {
  allEntriesNewestFirst,
  appendCameraDebugEvent,
  createCameraDebugLog,
  operationEntries,
  type CameraDebugEventDetailValue,
  type CameraDebugEventKind,
  type CameraDebugLog,
} from "@/domain/camera/camera-debug-log";
import { appendWebrtcStatsSample, createWebrtcStatsSeries, type WebrtcStatsSeries, type WebrtcStatsSeriesEvent } from "@/domain/camera/webrtc-stats";
import { classifyReselectionTransition } from "@/domain/camera/camera-observability-presentation";

/** The series' sessionKey before any real getStats() sample has ever been
 * recorded -- distinguishable from a real X-Camera-Session-ID (always a UUID
 * or live-<timestamp>-<random>, see live-whep-session.ts's randomSessionId)
 * so a caller (the panel) can tell "no viewing session has started yet"
 * apart from "a real session, coincidentally with this exact key". */
export const UNSTARTED_SESSION_KEY = "unstarted";

export type CameraObservabilitySnapshot = {
  readonly log: CameraDebugLog;
  readonly series: WebrtcStatsSeries;
};

let log: CameraDebugLog = createCameraDebugLog();
let series: WebrtcStatsSeries = createWebrtcStatsSeries(UNSTARTED_SESSION_KEY);
let snapshot: CameraObservabilitySnapshot = { log, series };
const listeners = new Set<() => void>();

function publish(): void {
  snapshot = { log, series };
  for (const listener of listeners) listener();
}

/** Records one debug-log entry (§7.2 points 1/4). `at` is the caller's own
 * Date.now() reading, never read internally -- see camera-debug-log.ts's own
 * doc comment for why every domain module in this feature keeps time
 * caller-supplied. */
export function recordCameraDebugEvent(
  at: number,
  kind: CameraDebugEventKind,
  message: string,
  detail: Readonly<Record<string, CameraDebugEventDetailValue>> = {},
): void {
  log = appendCameraDebugEvent(log, { at, kind, message, detail });
  publish();
}

const PATH_LABEL: Record<string, string> = { direct: "直连", relay: "中转", unknown: "未知" };

/**
 * Appends one real getStats() report into the CURRENT session's series.
 * `sessionKey` should be the same per-viewing-session id CameraLivePreview
 * already threads through every WHEP negotiate() call (iceSessionIdRef) --
 * §7.6 ⑥'s series-keying-by-session, applied at the store boundary: a
 * changed sessionKey starts a brand-new series (a genuinely new viewing
 * session, e.g. the card was collapsed and reopened), while an UNCHANGED
 * sessionKey across many calls is exactly how a real ICE re-selection stays
 * inside one series as a marked event instead of a reset.
 */
export function recordCameraWebrtcStatsSample(sessionKey: string, report: RTCStatsReport, sampleAt: number): void {
  if (series.sessionKey !== sessionKey) series = createWebrtcStatsSeries(sessionKey);
  const previousLength = series.entries.length;
  series = appendWebrtcStatsSample(series, report, sampleAt);
  const appended = series.entries.slice(previousLength);
  const reselected = appended.find((entry): entry is Extract<WebrtcStatsSeriesEvent, { kind: "ice-reselected" }> => entry.kind === "ice-reselected");
  if (reselected) {
    const transition = classifyReselectionTransition(reselected.previousPath, reselected.nextPath);
    log = appendCameraDebugEvent(log, {
      at: sampleAt,
      kind: transition === "downgrade" ? "downgrade-detected" : transition === "upgrade" ? "upgrade-detected" : "ice-reselected",
      message: transition === "downgrade"
        ? "连接切换为中转（TURN/COTURN）"
        : transition === "upgrade"
          ? "连接切换为直连"
          : `ICE 重新选择了传输路径：${PATH_LABEL[reselected.previousPath]} → ${PATH_LABEL[reselected.nextPath]}`,
      detail: { previousPairId: reselected.previousPairId, nextPairId: reselected.nextPairId, previousPath: reselected.previousPath, nextPath: reselected.nextPath },
    });
  }
  publish();
}

/** Starts (or restarts) a fresh series for a new viewing session, without
 * waiting for the first getStats() sample -- lets the panel show "0 个样本"
 * immediately rather than stale data from a previous session for the few
 * seconds before the first poll tick lands. Idempotent for the same key. */
export function resetCameraObservabilitySession(sessionKey: string): void {
  if (series.sessionKey === sessionKey) return;
  series = createWebrtcStatsSeries(sessionKey);
  publish();
}

export function subscribeCameraObservability(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getCameraObservabilitySnapshot(): CameraObservabilitySnapshot {
  return snapshot;
}

export function operationLogEntries(): ReturnType<typeof operationEntries> {
  return operationEntries(snapshot.log);
}

export function fullLogEntriesNewestFirst(): ReturnType<typeof allEntriesNewestFirst> {
  return allEntriesNewestFirst(snapshot.log);
}

/**
 * Test-only escape hatch: real Playwright specs run against the real built
 * app, where this module-singleton state persists for the lifetime of the
 * page (exactly like production) -- there is nothing to reset between test
 * *runs* inside one page load, but a spec that reloads the page gets a fresh
 * module instance for free. Exported anyway, for a future test that drives
 * this store directly without a full page reload; unused by application code.
 */
export function resetCameraObservabilityStoreForTests(): void {
  log = createCameraDebugLog();
  series = createWebrtcStatsSeries(UNSTARTED_SESSION_KEY);
  publish();
}
