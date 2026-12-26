import { selectPlaybackSegment } from "@/domain/camera/playback-selection";
import { VISIT_GROUPING_TOLERANCE_MS } from "@/domain/camera/visit-grouping";

/**
 * One visit played as one piece (PLAN_GO2RTC_DATA.md §2.3 「连播」).
 *
 * Agent DVR writes a visit as several short files with gaps between them; the
 * timeline draws it as one block, so the player has to present it as one
 * thing too: a single progress bar whose length is the sum of the files, the
 * gaps skipped, the next file starting by itself when one ends. This module
 * is the arithmetic of that and nothing else -- which file, how far into it --
 * so it can be tested without a player, a channel or a canvas.
 *
 * Files are named here only by the opaque key the day session's HELLO gave
 * them (`rec:<ISO>`); the browser never learns a filename.
 */
export interface VisitPart {
  readonly key: string;
  readonly startMs: number;
  readonly durationSeconds: number;
  /** Where this file begins on the visit's own clock. */
  readonly offsetSeconds: number;
}

export interface VisitTimeline {
  readonly parts: readonly VisitPart[];
  readonly totalSeconds: number;
}

export interface VisitPlaybackEntry {
  readonly key: string;
  readonly kind: "media" | "image";
  readonly startMs?: number;
  readonly durationMs?: number;
}

export interface VisitPosition {
  readonly index: number;
  /** Seconds into parts[index]'s own file. */
  readonly fileSeconds: number;
}

/**
 * The recordings of one visit, in order. A file belongs to the visit when it
 * starts inside it -- the same "assigned to where it starts" rule the timeline
 * uses for days, so a file is never counted under two visits.
 */
export function buildVisitTimeline(entries: readonly VisitPlaybackEntry[], visit: { readonly start: number; readonly end: number }): VisitTimeline {
  const recordings = entries
    .filter((entry) => entry.kind === "media" && entry.key.startsWith("rec:") && entry.startMs !== undefined && entry.durationMs !== undefined && entry.durationMs > 0)
    .filter((entry) => entry.startMs! >= visit.start && entry.startMs! < visit.end)
    .sort((left, right) => left.startMs! - right.startMs!);
  let offset = 0;
  const parts = recordings.map((entry): VisitPart => {
    const part = { key: entry.key, startMs: entry.startMs!, durationSeconds: entry.durationMs! / 1000, offsetSeconds: offset };
    offset += part.durationSeconds;
    return part;
  });
  return { parts, totalSeconds: offset };
}

/** Visit clock → which file, how far in. Clamped to the visit. */
export function locateInVisit(timeline: VisitTimeline, visitSeconds: number): VisitPosition | null {
  const { parts } = timeline;
  if (parts.length === 0 || !Number.isFinite(visitSeconds)) return null;
  const clamped = Math.min(Math.max(visitSeconds, 0), timeline.totalSeconds);
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index]!;
    if (clamped >= part.offsetSeconds) return { index, fileSeconds: Math.min(clamped - part.offsetSeconds, part.durationSeconds) };
  }
  return { index: 0, fileSeconds: 0 };
}

/** File clock → visit clock. */
export function visitSecondsAt(timeline: VisitTimeline, index: number, fileSeconds: number): number {
  const part = timeline.parts[index];
  if (!part) return 0;
  return part.offsetSeconds + Math.min(Math.max(fileSeconds, 0), part.durationSeconds);
}

/** Recording time, including real gaps between files, from the continuous playback clock. */
export function recordingInstantAt(timeline: VisitTimeline, seconds: number): number | null {
  const position = locateInVisit(timeline, seconds);
  if (!position) return null;
  return timeline.parts[position.index]!.startMs + position.fileSeconds * 1000;
}

export function formatRecordingClock(instantMs: number): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).format(new Date(instantMs));
}

/**
 * Where to begin when the viewer picked a moment rather than a visit: the
 * same rule the server used before (selectPlaybackSegment -- a file covering
 * the instant, else the next one within the visit tolerance), applied to the
 * visit's own files. Null when nothing is playable from there.
 */
export function startPositionForInstant(timeline: VisitTimeline, instantMs: number): VisitPosition | null {
  const selection = selectPlaybackSegment(
    // Every entry the day session offers is finished: `.88` leaves still-
    // recording files out of the scope, so a size is only needed to satisfy
    // the shared candidate shape.
    timeline.parts.map((part) => ({ filename: part.key, startMs: part.startMs, durationSeconds: part.durationSeconds, sizeBytes: 1 })),
    instantMs,
    VISIT_GROUPING_TOLERANCE_MS,
  );
  if (!selection.ok) return null;
  const index = timeline.parts.findIndex((part) => part.key === selection.filename);
  return index < 0 ? null : { index, fileSeconds: selection.offsetSeconds };
}
