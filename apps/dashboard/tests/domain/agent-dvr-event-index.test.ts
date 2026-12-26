import { describe, expect, it } from "vitest";
import {
  HEAD_REFRESH_AFTER_MS,
  SETTLED_AFTER_MS,
  clearEventIndexRows,
  createEventIndex,
  earliestIndexedStartMs,
  mergeEventRows,
  needsHeadRefresh,
  needsOlderRows,
  pageReachesKnownRows,
  selectEventRows,
  trimEventIndex,
  type IndexedEventRow,
} from "@/domain/camera/agent-dvr-event-index";
import { dotNetTicksFromUnixMillis } from "@/domain/camera/dotnet-ticks";

const DAY = 24 * 60 * 60_000;
const NOW = Date.UTC(2026, 9, 7, 12, 0, 0);

function row(startMs: number, durationSeconds = 60, filename = `f-${startMs}.mp4`): IndexedEventRow {
  return {
    ticks: dotNetTicksFromUnixMillis(startMs) + 1234n, // real rows carry sub-millisecond ticks
    row: { filename, startMs, durationSeconds, containsAlert: false, containsAiAlert: false, sizeBytes: 1000 },
  };
}

describe("needsHeadRefresh", () => {
  it("always reads the head when it never has been", () => {
    expect(needsHeadRefresh(null, NOW, NOW - 10 * DAY)).toBe(true);
  });

  it("never refreshes a window that ended more than 2 minutes before the last head read", () => {
    const fetchedAt = NOW - 3_600_000;
    expect(needsHeadRefresh(fetchedAt, NOW, fetchedAt - SETTLED_AFTER_MS)).toBe(false);
    expect(needsHeadRefresh(fetchedAt, NOW + 30 * DAY, fetchedAt - SETTLED_AFTER_MS - 1)).toBe(false);
  });

  it("refreshes a window touching 'now' only once the head is older than 20 s", () => {
    const fetchedAt = NOW;
    expect(needsHeadRefresh(fetchedAt, fetchedAt + HEAD_REFRESH_AFTER_MS, NOW)).toBe(false);
    expect(needsHeadRefresh(fetchedAt, fetchedAt + HEAD_REFRESH_AFTER_MS + 1, NOW)).toBe(true);
  });

  it("treats a window ending just inside the settle margin as still live", () => {
    const fetchedAt = NOW - 60_000;
    expect(needsHeadRefresh(fetchedAt, NOW, fetchedAt - SETTLED_AFTER_MS + 1)).toBe(true);
  });
});

describe("merge, coverage and selection", () => {
  it("de-duplicates by ticks and lets a later copy (grown duration) win", () => {
    const index = createEventIndex();
    mergeEventRows(index, [row(NOW - 5 * DAY, 30), row(NOW - 4 * DAY)]);
    mergeEventRows(index, [row(NOW - 5 * DAY, 90)]);
    expect(index.rows.size).toBe(2);
    expect(selectEventRows(index, NOW - 6 * DAY, NOW).find((r) => r.startMs === NOW - 5 * DAY)?.durationSeconds).toBe(90);
    expect(index.newestTicks).toBe(row(NOW - 4 * DAY).ticks);
    expect(index.oldestTicks).toBe(row(NOW - 5 * DAY).ticks);
    expect(earliestIndexedStartMs(index)).toBe(NOW - 5 * DAY);
  });

  it("needs older rows until the oldest held row starts before the lower bound, or history is exhausted", () => {
    const index = createEventIndex();
    expect(needsOlderRows(index, NOW - DAY)).toBe(true);
    mergeEventRows(index, [row(NOW - DAY), row(NOW - 2 * DAY)]);
    expect(needsOlderRows(index, NOW - 2 * DAY + 1)).toBe(false);
    expect(needsOlderRows(index, NOW - 2 * DAY)).toBe(true); // oldest starts AT the bound: not yet proven covered
    expect(needsOlderRows(index, NOW - 10 * DAY)).toBe(true);
    index.exhausted = true;
    expect(needsOlderRows(index, NOW - 10 * DAY)).toBe(false);
  });

  it("recognises a head page that reaches rows already held", () => {
    const newest = row(NOW - DAY).ticks;
    expect(pageReachesKnownRows(row(NOW - DAY - 1000).ticks, newest)).toBe(true);
    expect(pageReachesKnownRows(newest, newest)).toBe(true);
    expect(pageReachesKnownRows(row(NOW - DAY + 1000).ticks, newest)).toBe(false);
    expect(pageReachesKnownRows(row(NOW).ticks, null)).toBe(false);
  });

  it("selects only rows starting inside the inclusive window", () => {
    const index = createEventIndex();
    const starts = [NOW - 3 * DAY, NOW - 2 * DAY, NOW - DAY, NOW];
    mergeEventRows(index, starts.map((s) => row(s)));
    const picked = selectEventRows(index, NOW - 2 * DAY, NOW - DAY).map((r) => r.startMs).sort((a, b) => a - b);
    expect(picked).toEqual([NOW - 2 * DAY, NOW - DAY]);
  });

  it("clears rows and boundaries together", () => {
    const index = createEventIndex();
    mergeEventRows(index, [row(NOW)]);
    index.exhausted = true;
    clearEventIndexRows(index);
    expect(index.rows.size).toBe(0);
    expect(index.newestTicks).toBeNull();
    expect(index.oldestTicks).toBeNull();
    expect(index.exhausted).toBe(false);
  });
});

describe("trimEventIndex (memory bound)", () => {
  it("does nothing within both bounds", () => {
    const index = createEventIndex();
    mergeEventRows(index, [row(NOW - 10 * DAY), row(NOW)]);
    index.exhausted = true;
    expect(trimEventIndex(index, NOW)).toBe(0);
    expect(index.exhausted).toBe(true);
  });

  it("drops rows older than the age limit and un-exhausts history", () => {
    const index = createEventIndex();
    mergeEventRows(index, [row(NOW - 401 * DAY), row(NOW - 399 * DAY), row(NOW)]);
    index.exhausted = true;
    index.headFetchedAtMs = NOW - 1;
    expect(trimEventIndex(index, NOW)).toBe(1);
    expect(index.rows.size).toBe(2);
    expect(earliestIndexedStartMs(index)).toBe(NOW - 399 * DAY);
    expect(index.exhausted).toBe(false);
    expect(index.headFetchedAtMs).toBe(NOW - 1);
  });

  it("keeps the newest rows when over the row cap", () => {
    const index = createEventIndex();
    const starts = Array.from({ length: 10 }, (_, i) => NOW - i * 60_000);
    mergeEventRows(index, starts.map((s) => row(s)));
    expect(trimEventIndex(index, NOW, 4)).toBe(6);
    expect(selectEventRows(index, 0, NOW).map((r) => r.startMs).sort((a, b) => b - a)).toEqual(starts.slice(0, 4));
    expect(index.oldestTicks).toBe(row(starts[3]!).ticks);
    expect(index.newestTicks).toBe(row(starts[0]!).ticks);
  });
});
