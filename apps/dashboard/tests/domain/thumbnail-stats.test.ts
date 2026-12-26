import { describe, expect, it } from "vitest";
import {
  EMPTY_THUMBNAIL_STATS,
  THUMBNAIL_STATS_WINDOW,
  formatThumbnailDuration,
  recordThumbnailResult,
  summarizeThumbnailStats,
  type ThumbnailStats,
} from "@/domain/camera/thumbnail-stats";

function withDurations(durations: readonly number[]): ThumbnailStats {
  return durations.reduce((stats, durationMs) => recordThumbnailResult(stats, { ok: true, durationMs }), EMPTY_THUMBNAIL_STATS);
}

describe("thumbnail stats", () => {
  it("says nothing about time before any picture has arrived", () => {
    expect(summarizeThumbnailStats(EMPTY_THUMBNAIL_STATS)).toEqual({ typicalMs: null, slowestMs: null, failures: 0 });
  });

  it("gives the median and the slowest of what arrived", () => {
    expect(summarizeThumbnailStats(withDurations([300, 100, 2_000]))).toEqual({ typicalMs: 300, slowestMs: 2_000, failures: 0 });
    expect(summarizeThumbnailStats(withDurations([100, 200, 300, 400])).typicalMs).toBe(250);
  });

  it("keeps only the most recent window, so an old slow picture ages out", () => {
    const stats = withDurations([9_000, ...Array.from({ length: THUMBNAIL_STATS_WINDOW }, () => 200)]);
    expect(stats.durationsMs).toHaveLength(THUMBNAIL_STATS_WINDOW);
    expect(summarizeThumbnailStats(stats).slowestMs).toBe(200);
  });

  it("counts failures without letting them into the times", () => {
    const stats = recordThumbnailResult(recordThumbnailResult(withDurations([150]), { ok: false }), { ok: false });
    expect(summarizeThumbnailStats(stats)).toEqual({ typicalMs: 150, slowestMs: 150, failures: 2 });
  });

  it("ignores a duration that cannot be real", () => {
    expect(recordThumbnailResult(EMPTY_THUMBNAIL_STATS, { ok: true, durationMs: Number.NaN })).toBe(EMPTY_THUMBNAIL_STATS);
    expect(recordThumbnailResult(EMPTY_THUMBNAIL_STATS, { ok: true, durationMs: -5 })).toBe(EMPTY_THUMBNAIL_STATS);
  });

  it("formats milliseconds under a second and seconds above", () => {
    expect(formatThumbnailDuration(318.4)).toBe("318ms");
    expect(formatThumbnailDuration(2_140)).toBe("2.1s");
  });
});
