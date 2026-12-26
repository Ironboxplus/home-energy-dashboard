"use client";

import * as React from "react";
import { Cctv } from "lucide-react";
import { FRAME_THUMBNAIL_WIDTH, STRIP_THUMBNAIL_WIDTH, markFrameKey, thumbnailKey, useDayImage } from "@/features/camera/day-session";
import { cn } from "@/lib/cn";

/**
 * A visit's evidence frame, from the expanded day's own data connection
 * (features/camera/day-session.tsx) -- never an HTTP request through `.88`
 * (PLAN_GO2RTC_DATA.md: the browser reaches `.11` directly over WebRTC).
 *
 * `frame`: the focus card's full-width 16:9 picture. `preview`: the small
 * picture inside the strip's drag card, at the width the day session has
 * already prefetched, so it is there by the time the finger is.
 *
 * Loading and "no frame" draw the same box -- the card's size is decided
 * once, and a frame that never arrives must not leave a spinner behind
 * (PLAN_CAM_NEXT.md §2). A missing frame shows a camera mark instead of an
 * empty rectangle, so the card still reads as "a recording", not as broken.
 */
export type CameraTimelineThumbnailVariant = "frame" | "preview";

const VARIANT_CLASS: Record<CameraTimelineThumbnailVariant, string> = {
  frame: "aspect-video w-full",
  preview: "aspect-video w-40",
};

const VARIANT_WIDTH: Record<CameraTimelineThumbnailVariant, number> = {
  frame: FRAME_THUMBNAIL_WIDTH,
  preview: STRIP_THUMBNAIL_WIDTH,
};

export function CameraTimelineThumbnail({ startMs, markInstant = null, variant = "frame", className, children }: {
  /** The visit's start -- the key the nightly batch stored its frame under. null = this visit has no frame. */
  startMs: number | null;
  /** A yellow mark's instant: its frame (written by YOLO on `.11`) is shown instead of the visit's. */
  markInstant?: string | null;
  variant?: CameraTimelineThumbnailVariant;
  className?: string;
  children?: React.ReactNode;
}) {
  const key = markInstant !== null ? markFrameKey(markInstant) : startMs === null ? null : thumbnailKey(startMs);
  const { url, state } = useDayImage(key, VARIANT_WIDTH[variant]);
  // The prefetched strip frame stands in while the larger one is on its way.
  const fallback = useDayImage(variant === "frame" && markInstant === null && startMs !== null && state !== "loaded" ? thumbnailKey(startMs) : null, STRIP_THUMBNAIL_WIDTH);
  const shown = url ?? fallback.url;
  return (
    <div
      data-testid="camera-timeline-thumbnail"
      data-state={shown ? "loaded" : state === "idle" ? "unavailable" : state}
      data-variant={variant}
      className={cn("relative shrink-0 overflow-hidden bg-slate-900", VARIANT_CLASS[variant], className)}
    >
      {shown ? (
        // A same-origin object URL, not a remote asset next/image could optimise.
        <img src={shown} alt="" className="size-full object-cover" />
      ) : variant === "frame" ? (
        // The frame's centre belongs to ▶; the mark sits in a corner.
        <span aria-hidden="true" className="absolute inset-0 bg-gradient-to-br from-slate-800 to-slate-950 text-slate-500">
          <Cctv className="absolute bottom-3 left-3 size-6" />
        </span>
      ) : (
        <span aria-hidden="true" className="absolute inset-0 flex items-center justify-center text-slate-500">
          <Cctv className="size-6" />
        </span>
      )}
      {children}
    </div>
  );
}
