"use client";

import * as React from "react";

/**
 * The home screen's only camera content (PLAN_CAMERA.md §4/§1.1): a single
 * `<img>` pointed at this app's own same-origin proxy
 * (app/api/v1/camera/snapshot/route.ts), which never becomes a persistent
 * connection — every render is one plain HTTP GET, same as any other image
 * on the page. There is no WebSocket, no RTSP, no `RTCPeerConnection`
 * anywhere in this file; that is the whole point of it being a plain `img`
 * rather than a video element. Live preview (④a/④b) only ever starts once
 * the detail view is explicitly opened, in a different component.
 *
 * `cacheBust` is expected to be the dashboard snapshot's own `generated_at`
 * (dashboard-overview.tsx) rather than a dedicated timer this component
 * invents for itself — the cover refreshes exactly as often as the rest of
 * the page's data does, no more, no less.
 */
export function CameraSnapshotCover({
  cacheBust,
  onStatusChange,
  className,
  silentOnFailure = false,
}: {
  cacheBust: string;
  onStatusChange?: (ok: boolean) => void;
  className?: string;
  /** For a caller that layers its own status text over this cover (the live
   * preview's poster): a failed snapshot then leaves the space empty instead
   * of printing a second message underneath the caller's. */
  silentOnFailure?: boolean;
}) {
  const [failed, setFailed] = React.useState(false);
  return (
    <div className={className ?? "aspect-video w-full overflow-hidden rounded-2xl bg-[var(--surface-muted)]"}>
      {failed ? (
        silentOnFailure ? null : <div className="flex h-full items-center justify-center px-3 text-center text-sm font-semibold text-[var(--muted)]">摄像头暂时无法连接</div>
      ) : (
        // Plain <img>, not next/image: same-origin, server-proxied bytes
        // with no fixed dimensions or public URL for next/image's remote
        // optimizer to key off; see the route's own comment for why the
        // browser must never see Agent DVR's own address directly.
        <img
          src={`/api/v1/camera/snapshot?t=${encodeURIComponent(cacheBust)}`}
          alt="家里摄像头此刻画面"
          className="h-full w-full object-cover"
          onLoad={() => { setFailed(false); onStatusChange?.(true); }}
          onError={() => { setFailed(true); onStatusChange?.(false); }}
        />
      )}
    </div>
  );
}
