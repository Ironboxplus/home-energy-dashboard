import { EMPTY_THUMBNAIL_STATS, recordThumbnailResult, type ThumbnailStats } from "@/domain/camera/thumbnail-stats";
import type { MediaDataSession } from "@/features/media/data-session";

// The day's data connection and how its thumbnails have been arriving,
// handed from the timeline (which owns that connection) to the badge panel
// (which is not in the timeline's tree) -- the same publish/subscribe
// singleton shape as camera-observability-store.ts. The panel reads the
// connection's own getStats() for 直连/中转 and 往返 while it is open; the
// times below are recorded as pictures arrive, whether the panel is open or
// not, since they cost nothing to keep.

export interface ThumbnailStatsSnapshot {
  readonly session: MediaDataSession | null;
  readonly stats: ThumbnailStats;
}

let snapshot: ThumbnailStatsSnapshot = { session: null, stats: EMPTY_THUMBNAIL_STATS };
const listeners = new Set<() => void>();

function publish(next: ThumbnailStatsSnapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

/**
 * Follows `session` until the returned detach is called. The times carry
 * over from one connection of the day to the next (today's reconnects to
 * pick up new frames), so a reconnect does not blank the line.
 */
export function attachThumbnailStats(session: MediaDataSession): () => void {
  publish({ session, stats: snapshot.stats });
  const unsubscribe = session.onImageSettled((result) => {
    publish({ session: snapshot.session, stats: recordThumbnailResult(snapshot.stats, result) });
  });
  return () => {
    unsubscribe();
    if (snapshot.session === session) publish({ session: null, stats: snapshot.stats });
  };
}

export function subscribeThumbnailStats(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getThumbnailStatsSnapshot(): ThumbnailStatsSnapshot {
  return snapshot;
}
