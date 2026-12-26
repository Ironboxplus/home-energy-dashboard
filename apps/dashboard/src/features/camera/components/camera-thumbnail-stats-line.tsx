"use client";

import * as React from "react";
import { AnimatedNumber } from "@/components/motion/animated-number";
import { formatThumbnailDuration, summarizeThumbnailStats } from "@/domain/camera/thumbnail-stats";
import { extractWebrtcStatsSnapshot, summarizeTransportPathForElder, type TransportPath } from "@/domain/camera/webrtc-stats";
import { getThumbnailStatsSnapshot, subscribeThumbnailStats } from "@/features/camera/observability/thumbnail-stats-store";

/** How often the open panel reads the day connection's own getStats(). */
const LINK_POLL_MS = 3_000;

/**
 * The badge panel's 缩略图 line (user, 2026-09-27), laid out like the device
 * info line above it: unlabeled segments joined by "·", "—" for anything not
 * measured yet, never a made-up number.
 *
 *   中转 · 往返 180ms · 每张约 320ms（最慢 2.1s） · 失败 0
 *
 * 直连/中转 and 往返 come from the day's data connection's own getStats()
 * (the same extraction the live picture's line uses), read only while the
 * panel is open; the times are the browser's own, from an IMAGE request
 * being sent to the whole picture arriving (thumbnail-stats-store.ts).
 * Neither `.11` nor `.88` counts anything about thumbnails.
 */
export function CameraThumbnailStatsLine({ open }: { open: boolean }): React.ReactElement {
  const { session, stats } = React.useSyncExternalStore(subscribeThumbnailStats, getThumbnailStatsSnapshot, getThumbnailStatsSnapshot);
  const [link, setLink] = React.useState<{ readonly path: TransportPath; readonly roundTripMs: number | null } | null>(null);

  React.useEffect(() => {
    setLink(null);
    if (!open || !session) return;
    let cancelled = false;
    const read = () => {
      void session.pc.getStats().then((report) => {
        if (cancelled) return;
        const snapshot = extractWebrtcStatsSnapshot(report, Date.now());
        setLink({ path: snapshot.transportPath, roundTripMs: snapshot.roundTripTimeMs });
      }).catch(() => undefined);
    };
    read();
    const timer = window.setInterval(read, LINK_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, session]);

  const summary = summarizeThumbnailStats(stats);
  const pathLabel = link ? summarizeTransportPathForElder(link.path) : null;
  const roundTrip = link?.roundTripMs != null ? `往返 ${Math.round(link.roundTripMs)}ms` : null;
  const perPicture = summary.typicalMs !== null && summary.slowestMs !== null
    ? `每张约 ${formatThumbnailDuration(summary.typicalMs)}（最慢 ${formatThumbnailDuration(summary.slowestMs)}）`
    : null;

  return (
    <div className="space-y-1" data-testid="camera-thumbnail-stats">
      <h4 className="text-base font-semibold text-[var(--muted)]">缩略图</h4>
      <p className="text-base font-bold" data-testid="camera-thumbnail-stats-summary">
        <span data-testid="camera-thumbnail-stats-path"><AnimatedNumber value={pathLabel} /></span>
        <Separator />
        <span data-testid="camera-thumbnail-stats-rtt"><AnimatedNumber value={roundTrip} /></span>
        <Separator />
        <span data-testid="camera-thumbnail-stats-time"><AnimatedNumber value={perPicture} /></span>
        <Separator />
        <span data-testid="camera-thumbnail-stats-failures">失败 {summary.failures}</span>
      </p>
    </div>
  );
}

function Separator() {
  return <span className="mx-1.5 text-[var(--muted)]" aria-hidden="true">·</span>;
}
