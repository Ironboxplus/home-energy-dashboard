// How the day's thumbnails are arriving, for the badge panel's one
// 缩略图 line (user, 2026-09-27: "缩略图的哪些stat有接口？哪些能被展示？
// 应该如何展示？" -- and "没必要把stat弄这么复杂"). Nothing on `.11` or `.88`
// counts these; the only timing that exists is the browser's own, from
// sending an IMAGE request to having the whole picture. Kept to three facts:
// a typical time, the slowest one, and how many never arrived.

/** How many of the most recent pictures the typical/slowest time is over. */
export const THUMBNAIL_STATS_WINDOW = 20;

export interface ThumbnailStats {
  /** Most recent last; at most THUMBNAIL_STATS_WINDOW. */
  readonly durationsMs: readonly number[];
  /** Timed out or refused by `.11`, since the camera view opened. */
  readonly failures: number;
}

export const EMPTY_THUMBNAIL_STATS: ThumbnailStats = { durationsMs: [], failures: 0 };

export type ThumbnailResult = { readonly ok: true; readonly durationMs: number } | { readonly ok: false };

export function recordThumbnailResult(stats: ThumbnailStats, result: ThumbnailResult): ThumbnailStats {
  if (!result.ok) return { durationsMs: stats.durationsMs, failures: stats.failures + 1 };
  if (!Number.isFinite(result.durationMs) || result.durationMs < 0) return stats;
  return { durationsMs: [...stats.durationsMs, result.durationMs].slice(-THUMBNAIL_STATS_WINDOW), failures: stats.failures };
}

export interface ThumbnailStatsSummary {
  /** Median of the window; null before any picture has arrived. */
  readonly typicalMs: number | null;
  readonly slowestMs: number | null;
  readonly failures: number;
}

export function summarizeThumbnailStats(stats: ThumbnailStats): ThumbnailStatsSummary {
  const sorted = [...stats.durationsMs].sort((left, right) => left - right);
  if (sorted.length === 0) return { typicalMs: null, slowestMs: null, failures: stats.failures };
  const middle = Math.floor(sorted.length / 2);
  const typicalMs = sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return { typicalMs, slowestMs: sorted[sorted.length - 1]!, failures: stats.failures };
}

/** "320ms" under a second, "2.1s" from a second up. */
export function formatThumbnailDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  return `${(ms / 1_000).toFixed(1)}s`;
}
