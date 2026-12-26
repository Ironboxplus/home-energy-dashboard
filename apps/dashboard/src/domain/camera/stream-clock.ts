import type { VisitPosition, VisitTimeline } from "@/domain/camera/visit-playback";

// Clock of an on-demand stream (PLAN_ONDEMAND_PLAYBACK.md §4.4): media time runs from 0 across all the PLAY's items;
// each SPART says where an item begins on it (mediaStartMs) and where in the file it really started (sourceStartMs).
// currentTime is media time whatever playbackRate is; stream speed N (h264) puts N source seconds in a media second.

export interface StreamPartTiming {
  /** Position in the PLAY's items. */
  readonly index: number;
  readonly mediaStartMs: number;
  readonly sourceStartMs: number;
}

export interface StreamClock {
  /** The PLAY's speed: source seconds per media second. */
  readonly speed: number;
  /** PLAY.startMs; stands in for item 0's SPART until that arrives. */
  readonly requestedStartMs: number;
  /** Each item's length in source seconds, in item order. */
  readonly itemSeconds: readonly number[];
  readonly parts: readonly StreamPartTiming[];
}

export interface StreamLocation {
  readonly item: number;
  /** Seconds into that item's file. */
  readonly sourceSeconds: number;
}

/** The clock with one more SPART (a repeated index replaces the earlier one). */
export function withPart(clock: StreamClock, part: StreamPartTiming): StreamClock {
  return { ...clock, parts: [...clock.parts.filter((known) => known.index !== part.index), part] };
}

/** Media time -> the last item whose SPART begins at or before it, and how far into its file; null for an unusable time. */
export function locateMedia(clock: StreamClock, mediaSeconds: number): StreamLocation | null {
  if (!Number.isFinite(mediaSeconds) || clock.itemSeconds.length === 0) return null;
  const mediaMs = Math.max(0, mediaSeconds) * 1000;
  const parts = clock.parts.some((part) => part.index === 0) ? clock.parts : [{ index: 0, mediaStartMs: 0, sourceStartMs: clock.requestedStartMs }, ...clock.parts];
  let current: StreamPartTiming | null = null;
  for (const part of parts) {
    if (part.index < clock.itemSeconds.length && part.mediaStartMs <= mediaMs + 1e-6 && (current === null || part.index > current.index)) current = part;
  }
  if (!current) return null;
  const sourceSeconds = current.sourceStartMs / 1000 + ((mediaMs - current.mediaStartMs) / 1000) * clock.speed;
  return { item: current.index, sourceSeconds: Math.min(clock.itemSeconds[current.index]!, Math.max(0, sourceSeconds)) };
}

/** Media time -> seconds on the run's clock; `itemRunOffsets[i]` is where the PLAY's item i begins on it. */
export function runSecondsAt(clock: StreamClock, itemRunOffsets: readonly number[], mediaSeconds: number): number | null {
  const at = locateMedia(clock, mediaSeconds);
  const offset = at ? itemRunOffsets[at.item] : undefined;
  return at && offset !== undefined ? offset + at.sourceSeconds : null;
}

export interface StreamStart {
  /** Index in the run's parts of the PLAY's items[0]. */
  readonly firstPart: number;
  /** PLAY's key: the file the stream starts in. go2rtc follows on into the later ones itself. */
  readonly key: string;
  /** PLAY.startMs: the offset into that file. */
  readonly startMs: number;
}

/** The PLAY for run position `at`: that file, from `at.fileSeconds` in. */
export function streamStartAt(run: VisitTimeline, at: VisitPosition): StreamStart | null {
  const first = run.parts[at.index];
  if (!first) return null;
  return { firstPart: at.index, key: first.key, startMs: Math.round(Math.min(Math.max(at.fileSeconds, 0), first.durationSeconds) * 1000) };
}

/**
 * An SPART on the clock's item numbering (the run's files from `start.firstPart` on), found by its key: go2rtc numbers
 * the files it follows on into itself, and one the run does not have (null) moves nothing.
 */
export function partOnRun(run: VisitTimeline, start: StreamStart, part: StreamPartTiming & { readonly key: string }): StreamPartTiming | null {
  const index = run.parts.findIndex((candidate, at) => at >= start.firstPart && candidate.key === part.key);
  return index < 0 ? null : { index: index - start.firstPart, mediaStartMs: part.mediaStartMs, sourceStartMs: part.sourceStartMs };
}

export function newStreamClock(run: VisitTimeline, start: StreamStart, speed: number): StreamClock {
  return { speed, requestedStartMs: start.startMs, itemSeconds: run.parts.slice(start.firstPart).map((part) => part.durationSeconds), parts: [] };
}

/** Where each of the stream's items begins on the run's clock. */
export function itemRunOffsets(run: VisitTimeline, start: StreamStart): number[] {
  return run.parts.slice(start.firstPart).map((part) => part.offsetSeconds);
}
