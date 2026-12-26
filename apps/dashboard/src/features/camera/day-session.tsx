"use client";

import { useSessionImage, useMediaSession, useMediaSessionHost, MediaSessionProvider, type MediaSessionHandle } from "@/features/media/media-session-host";

/**
 * The one data connection behind the camera day on screen
 * (PLAN_GO2RTC_DATA.md §2.3): opened with the camera view (every day is open,
 * 2026-09-27), closed when the view closes or the day changes. The frames on
 * the strip and the card, and every recording of every visit, come over it
 * straight from `.11`.
 *
 * The strip's width is prefetched for every frame the moment the connection
 * is up, newest first and behind anything actually on screen: a drag is
 * fast, and a frame that only starts loading when the finger reaches it
 * arrives after the finger has moved on.
 */

const CAMERA_OBJECT_ID = 2;
export const STRIP_THUMBNAIL_WIDTH = 240;
export const FRAME_THUMBNAIL_WIDTH = 640;
const STRIP_PREFETCH = { prefix: "thumb:", width: STRIP_THUMBNAIL_WIDTH } as const;

export type DaySession = MediaSessionHandle;
export const DaySessionProvider = MediaSessionProvider;
export const useDaySession = useMediaSession;
export const useDayImage = useSessionImage;

export function thumbnailKey(startMs: number): string {
  return `thumb:${new Date(startMs).toISOString()}`;
}

/** The data-session key of a yellow mark's frame (the server lists it in the scope, PLAN_CAM_YOLO.md §5.2). */
export function markFrameKey(instantIso: string): string {
  return `ymark:${new Date(instantIso).toISOString()}`;
}

/** Owns the connection for `range` (null = none wanted). */
export function useDaySessionHost(range: { readonly start: number; readonly end: number } | null): DaySession {
  const signalUrl = range
    ? `/api/v1/camera/data/signal?object_id=${CAMERA_OBJECT_ID}&start=${encodeURIComponent(new Date(range.start).toISOString())}&end=${encodeURIComponent(new Date(range.end).toISOString())}`
    : null;
  return useMediaSessionHost(signalUrl, STRIP_PREFETCH);
}
