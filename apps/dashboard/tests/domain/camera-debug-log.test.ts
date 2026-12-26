import { describe, expect, it } from "vitest";
import {
  OPERATION_EVENT_KINDS,
  allEntriesNewestFirst,
  appendCameraDebugEvent,
  createCameraDebugLog,
  operationEntries,
} from "@/domain/camera/camera-debug-log";

// This module's own contract (see its top-of-file comment): the operations
// feed (PLAN_REF.MD §7.2 point 1) and the full log (point 4) are two VIEWS
// over one entry list, not two separately maintained ones -- every test here
// is either about the ring buffer itself or about the two views agreeing on
// which entries they show, given the SAME underlying log.

describe("createCameraDebugLog", () => {
  it("starts empty with no drops", () => {
    const log = createCameraDebugLog(5);
    expect(log.entries).toEqual([]);
    expect(log.droppedCount).toBe(0);
    expect(log.maxEntries).toBe(5);
  });

  it("rejects a non-positive capacity -- a log that can hold zero entries is not a ring buffer, it is silent data loss from the first append", () => {
    expect(() => createCameraDebugLog(0)).toThrow();
    expect(() => createCameraDebugLog(-1)).toThrow();
  });
});

describe("appendCameraDebugEvent", () => {
  it("appends without mutating the log passed in -- matches webrtc-stats.ts's own immutable-append convention", () => {
    const before = createCameraDebugLog(10);
    const after = appendCameraDebugEvent(before, { at: 1_000, kind: "quality-change", message: "画质切换为 1080", detail: { from: "720", to: "1080" } });
    expect(before.entries).toEqual([]);
    expect(after.entries).toHaveLength(1);
    expect(after.entries[0]).toMatchObject({ at: 1_000, kind: "quality-change", message: "画质切换为 1080", detail: { from: "720", to: "1080" } });
  });

  it("defaults detail to an empty object when none is supplied, never undefined -- a debug consumer should never have to guard against a missing detail key", () => {
    const log = appendCameraDebugEvent(createCameraDebugLog(10), { at: 1, kind: "playing", message: "开始播放" });
    expect(log.entries[0]!.detail).toEqual({});
  });

  it("drops from the HEAD once capacity is exceeded, and counts every dropped entry in droppedCount", () => {
    let log = createCameraDebugLog(3);
    for (let i = 0; i < 5; i++) {
      log = appendCameraDebugEvent(log, { at: i, kind: "playing", message: `事件${i}` });
    }
    // The three newest survive (2,3,4); 0 and 1 fell off the head.
    expect(log.entries.map((e) => e.message)).toEqual(["事件2", "事件3", "事件4"]);
    expect(log.droppedCount).toBe(2);
  });

  it("keeps accumulating droppedCount across many overflow appends, not just the most recent one", () => {
    let log = createCameraDebugLog(2);
    for (let i = 0; i < 10; i++) {
      log = appendCameraDebugEvent(log, { at: i, kind: "playing", message: `事件${i}` });
    }
    expect(log.entries).toHaveLength(2);
    expect(log.droppedCount).toBe(8);
  });

  it("derives a stable id from the log's own length and the supplied timestamp when the caller supplies none -- no hidden module-level counter to leak state across tests", () => {
    const log1 = appendCameraDebugEvent(createCameraDebugLog(10), { at: 42, kind: "playing", message: "a" });
    const log2 = appendCameraDebugEvent(createCameraDebugLog(10), { at: 42, kind: "playing", message: "a" });
    expect(log1.entries[0]!.id).toBe(log2.entries[0]!.id);
  });

  it("honours a caller-supplied id verbatim, for deterministic tests further up the stack", () => {
    const log = appendCameraDebugEvent(createCameraDebugLog(10), { at: 1, kind: "playing", message: "a", id: "fixed-id" });
    expect(log.entries[0]!.id).toBe("fixed-id");
  });
});

describe("operationEntries / allEntriesNewestFirst (§7.2 points 1 and 4 as two views over one log)", () => {
  it("operationEntries selects only OPERATION_EVENT_KINDS, newest first", () => {
    let log = createCameraDebugLog(20);
    log = appendCameraDebugEvent(log, { at: 1, kind: "quality-change", message: "画质切换" });
    log = appendCameraDebugEvent(log, { at: 2, kind: "fullscreen-result", message: "全屏结果" }); // not an operation kind
    log = appendCameraDebugEvent(log, { at: 3, kind: "downgrade-detected", message: "降级为中转" });

    const ops = operationEntries(log);
    expect(ops.map((e) => e.kind)).toEqual(["downgrade-detected", "quality-change"]);
  });

  it("allEntriesNewestFirst includes every kind, in reverse of append order", () => {
    let log = createCameraDebugLog(20);
    log = appendCameraDebugEvent(log, { at: 1, kind: "quality-change", message: "a" });
    log = appendCameraDebugEvent(log, { at: 2, kind: "fullscreen-result", message: "b" });
    log = appendCameraDebugEvent(log, { at: 3, kind: "orientation-lock", message: "c" });

    expect(allEntriesNewestFirst(log).map((e) => e.message)).toEqual(["c", "b", "a"]);
  });

  it("every OPERATION_EVENT_KINDS member is a real CameraDebugEventKind the log actually accepts -- guards the two literal-type lists (this module's own union and this const) from drifting apart silently", () => {
    // A compile-time check would be stronger, but this file cannot see the
    // union type at runtime -- exercising every member through a real append
    // is the runtime equivalent: a typo here would fail to compile instead of
    // silently vanishing from the operations feed.
    let log = createCameraDebugLog(50);
    for (const kind of OPERATION_EVENT_KINDS) {
      log = appendCameraDebugEvent(log, { at: 1, kind, message: kind });
    }
    expect(operationEntries(log)).toHaveLength(OPERATION_EVENT_KINDS.size);
  });

  it("an empty log produces empty views, not an error or a fabricated placeholder entry", () => {
    const log = createCameraDebugLog(10);
    expect(operationEntries(log)).toEqual([]);
    expect(allEntriesNewestFirst(log)).toEqual([]);
  });
});
