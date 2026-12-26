// PLAN_REF.MD §7.2 points 1 and 4 ("切换与操作记录" and "大量观测指标与log
// 记录") turn out to be ONE underlying fact stream, not two: every
// user-driven action, connection-shape transition, and previously-silent
// failure path (§7.4/§4.1.2's three `.catch()` blocks in
// use-camera-fullscreen.ts) is a timestamped, structured event. The
// "operations feed" (point 1) and the "full log" (point 4) are two VIEWS
// over the same entries -- operationEntries() below selects which kinds
// belong to the curated view -- never two separately maintained lists. This
// is the same §7.5 point 1 discipline ("视觉摘要和原始样本严格分开，在数据
// 结构层面, 不在渲染时临时判断") applied to a log instead of a metric.
//
// Pure and framework-free, matching every other domain/camera/*.ts module
// (rung-selection.ts, first-frame-watchdog.ts, webrtc-stats.ts): no DOM, no
// timers, no React, no hidden module-level mutable state. The caller
// supplies `at` explicitly (Date.now(), never read internally), which is
// what makes appendCameraDebugEvent testable with plain literals under
// vitest's "node" environment and keeps entry ids derivable from the log's
// own current length rather than a global counter that would leak state
// across unrelated tests.

export type CameraDebugEventKind =
  | "session-start"
  | "session-stop"
  | "quality-change"
  | "route-change"
  | "manual-reconnect"
  | "fullscreen-toggle"
  | "fullscreen-result"
  | "orientation-lock"
  | "fullscreen-error"
  | "connecting"
  | "playing"
  | "awaiting-approval"
  | "revoked"
  | "unavailable"
  | "retrying-without-hevc"
  | "retrying-after-no-bytes"
  | "ice-reselected"
  | "downgrade-detected"
  | "upgrade-detected";

/**
 * §7.2 point 1's curated feed: user-meaningful actions and connection-shape
 * transitions an operator would call "something happened here". Everything
 * else (fullscreen-result/orientation-lock/fullscreen-error/ice-reselected/
 * connecting) still belongs in the log -- §7.4's whole point is that a
 * silently-swallowed failure path is undiagnosable -- but is not "an
 * operation" in the everyday sense point 1 asks for; it surfaces only in
 * point 4's full log view.
 */
export const OPERATION_EVENT_KINDS: ReadonlySet<CameraDebugEventKind> = new Set<CameraDebugEventKind>([
  "session-start",
  "session-stop",
  "quality-change",
  "route-change",
  "manual-reconnect",
  "fullscreen-toggle",
  "playing",
  "awaiting-approval",
  "revoked",
  "unavailable",
  "retrying-without-hevc",
  "retrying-after-no-bytes",
  "downgrade-detected",
  "upgrade-detected",
]);

export type CameraDebugEventDetailValue = string | number | boolean | null;

export type CameraDebugEvent = {
  readonly id: string;
  readonly at: number;
  readonly kind: CameraDebugEventKind;
  /** Debug-facing prose -- technical vocabulary is fine here (§0: this whole
   * log lives behind the badge, never on the elder-facing main screen). */
  readonly message: string;
  readonly detail: Readonly<Record<string, CameraDebugEventDetailValue>>;
};

export type CameraDebugLog = {
  readonly maxEntries: number;
  readonly entries: readonly CameraDebugEvent[];
  /** How many entries have fallen off the ring buffer's head so far -- so a
   * caller can say "仅显示最近 N 条，另有 M 条更早的记录" honestly instead of
   * silently implying the visible list is the complete history. */
  readonly droppedCount: number;
};

export const DEFAULT_CAMERA_DEBUG_LOG_MAX_ENTRIES = 200;

export function createCameraDebugLog(maxEntries: number = DEFAULT_CAMERA_DEBUG_LOG_MAX_ENTRIES): CameraDebugLog {
  if (maxEntries <= 0) throw new Error("maxEntries must be positive");
  return { maxEntries, entries: [], droppedCount: 0 };
}

export type CameraDebugEventInput = {
  readonly at: number;
  readonly kind: CameraDebugEventKind;
  readonly message: string;
  readonly detail?: Readonly<Record<string, CameraDebugEventDetailValue>>;
  /** Caller-supplied id, for deterministic tests. Defaults to a value derived
   * from this log's own current length + `at`, never a module-level counter. */
  readonly id?: string;
};

/**
 * Appends one event, immutably (matches webrtc-stats.ts's own
 * appendWebrtcStatsSnapshot convention: returns a NEW log rather than
 * mutating in place). Drops from the HEAD once maxEntries is exceeded -- the
 * ring buffer keeps the most recent entries, which is what an operator
 * reading "what just happened" wants, and counts every dropped entry in
 * droppedCount rather than discarding that fact along with the entry.
 */
export function appendCameraDebugEvent(log: CameraDebugLog, input: CameraDebugEventInput): CameraDebugLog {
  const event: CameraDebugEvent = {
    id: input.id ?? `dbg-${log.entries.length}-${input.at}`,
    at: input.at,
    kind: input.kind,
    message: input.message,
    detail: input.detail ?? {},
  };
  const entries = [...log.entries, event];
  if (entries.length <= log.maxEntries) return { maxEntries: log.maxEntries, entries, droppedCount: log.droppedCount };
  const overflow = entries.length - log.maxEntries;
  return { maxEntries: log.maxEntries, entries: entries.slice(overflow), droppedCount: log.droppedCount + overflow };
}

/** §7.2 point 1's view: entries an elderly-adjacent operator would call "an
 * operation", newest first -- the natural reading order for "what just
 * happened", opposite of the log's own append (oldest-first) storage order. */
export function operationEntries(log: CameraDebugLog): readonly CameraDebugEvent[] {
  return log.entries.filter((entry) => OPERATION_EVENT_KINDS.has(entry.kind)).slice().reverse();
}

/** §7.2 point 4's view: everything, newest first. */
export function allEntriesNewestFirst(log: CameraDebugLog): readonly CameraDebugEvent[] {
  return log.entries.slice().reverse();
}
