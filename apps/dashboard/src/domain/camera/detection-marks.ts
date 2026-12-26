import type { CameraDetectionMark } from "@/contracts/camera-detections";
import type { VisitTimeline } from "@/domain/camera/visit-playback";

/** A mark is worth a toast only while it is fresh; backlog written by a catch-up run never is (PLAN_CAM_YOLO.md §5.2). */
export const FRESH_MARK_WINDOW_MS = 10 * 60 * 1000;

export function isFreshMark(startIso: string, nowMs: number, windowMs: number = FRESH_MARK_WINDOW_MS): boolean {
  const startMs = Date.parse(startIso);
  return Number.isFinite(startMs) && nowMs - startMs <= windowMs && startMs - nowMs <= windowMs;
}

/** Which of the freshly inserted starts to push to the hub. */
export function marksToPush(marks: readonly CameraDetectionMark[], newStarts: ReadonlySet<string>, nowMs: number, windowMs: number = FRESH_MARK_WINDOW_MS): CameraDetectionMark[] {
  return marks.filter((mark) => newStarts.has(mark.start) && isFreshMark(mark.start, nowMs, windowMs));
}

/** How close (in screen px) a thumb must be to a mark to show its reason. */
export const MARK_HIT_SLOP_PX = 8;

/**
 * The mark the scrub thumb is "on": the instant is inside [start, end], or
 * within MARK_HIT_SLOP_PX of it at the current zoom. When several qualify the
 * closest wins (zero distance = inside).
 */
export function markUnderThumb(marks: readonly CameraDetectionMark[], instantMs: number, pxPerMs: number): CameraDetectionMark | null {
  if (!(pxPerMs > 0) || !Number.isFinite(instantMs)) return null;
  const slopMs = MARK_HIT_SLOP_PX / pxPerMs;
  let best: { mark: CameraDetectionMark; distance: number } | null = null;
  for (const mark of marks) {
    const start = Date.parse(mark.start);
    const end = Date.parse(mark.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const distance = instantMs < start ? start - instantMs : instantMs > end ? instantMs - end : 0;
    if (distance > slopMs) continue;
    if (!best || distance < best.distance) best = { mark, distance };
  }
  return best ? best.mark : null;
}

export type MarkSegment = { mark: CameraDetectionMark; fromSeconds: number; toSeconds: number };

/**
 * A mark's [start, end] on the visit's own seconds axis (recordings
 * concatenated, gaps removed). A part that falls in a gap is not drawn; a mark
 * entirely inside a gap is stuck to the start of the next recording, as a
 * minimal-length segment. A mark outside the whole visit gives nothing.
 */
export function marksOnVisitTimeline(marks: readonly CameraDetectionMark[], timeline: VisitTimeline, minSeconds = 0.5): MarkSegment[] {
  const out: MarkSegment[] = [];
  for (const mark of marks) {
    const markStart = Date.parse(mark.start);
    const markEnd = Date.parse(mark.end);
    if (!Number.isFinite(markStart) || !Number.isFinite(markEnd)) continue;
    let from: number | null = null;
    let to: number | null = null;
    for (const part of timeline.parts) {
      const partEnd = part.startMs + part.durationSeconds * 1000;
      const lo = Math.max(markStart, part.startMs);
      const hi = Math.min(markEnd, partEnd);
      if (hi < lo) continue;
      const a = part.offsetSeconds + (lo - part.startMs) / 1000;
      const b = part.offsetSeconds + (hi - part.startMs) / 1000;
      from = from === null ? a : Math.min(from, a);
      to = to === null ? b : Math.max(to, b);
    }
    if (from === null || to === null) {
      const next = timeline.parts.find((part) => part.startMs >= markEnd);
      if (!next) continue;
      from = next.offsetSeconds;
      to = next.offsetSeconds;
    }
    out.push({ mark, fromSeconds: from, toSeconds: Math.min(timeline.totalSeconds, Math.max(to, from + minSeconds)) });
  }
  return out;
}

/** The mark (if any) a visit-clock second falls on, for the playback bar's reason line. */
export function markAtVisitSecond(segments: readonly MarkSegment[], seconds: number, slopSeconds = 0.5): CameraDetectionMark | null {
  let best: { mark: CameraDetectionMark; distance: number } | null = null;
  for (const segment of segments) {
    const distance = seconds < segment.fromSeconds ? segment.fromSeconds - seconds : seconds > segment.toSeconds ? seconds - segment.toSeconds : 0;
    if (distance > slopSeconds) continue;
    if (!best || distance < best.distance) best = { mark: segment.mark, distance };
  }
  return best ? best.mark : null;
}

/** The recording the encoded tier plays is one file: its own clock starts at its start. */
export function singleSegmentTimeline(startMs: number, durationSeconds: number): VisitTimeline {
  if (!(durationSeconds > 0) || !Number.isFinite(startMs)) return { parts: [], totalSeconds: 0 };
  return { parts: [{ key: "encoded", startMs, durationSeconds, offsetSeconds: 0 }], totalSeconds: durationSeconds };
}

/** The line shown over a bar while the thumb is on a mark. */
export function markReasonLine(mark: Pick<CameraDetectionMark, "reason">): string {
  return `为什么标记：${mark.reason}`;
}

/** "HH:mm" the way the strip prints clocks (the viewer's own zone, 24 h). */
export function markClock(iso: string): string {
  return new Date(iso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** The toast sentence (PLAN_CAM_YOLO.md §5.5). */
export function markToastText(mark: Pick<CameraDetectionMark, "start" | "reason">): string {
  return `🟡 ${markClock(mark.start)} ${mark.reason} · 点此查看`;
}

export const MAX_TOASTS_AT_ONCE = 3;
export const TOAST_TIMEOUT_MS = 10_000;

/**
 * Which of `incoming` deserve a toast: a mark (by its `start`) pops once for
 * the life of the page, so the snapshot a reconnect sends again, or the same
 * mark arriving twice, never raises a second one. Oldest first, so the newest
 * ends up on top of the stack. Returns the new `seen` set; the input is not touched.
 */
export function freshToastMarks(seen: ReadonlySet<string>, incoming: readonly CameraDetectionMark[]): { marks: CameraDetectionMark[]; seen: Set<string> } {
  const nextSeen = new Set(seen);
  const marks: CameraDetectionMark[] = [];
  for (const mark of [...incoming].sort((left, right) => Date.parse(left.start) - Date.parse(right.start))) {
    if (nextSeen.has(mark.start)) continue;
    nextSeen.add(mark.start);
    marks.push(mark);
  }
  return { marks, seen: nextSeen };
}

/** How far before the marked instant playback starts when a toast is tapped. */
export const JUMP_LEAD_MS = 3_000;

/**
 * Where playback starts inside `visit` for a toast tapped for `instantMs`:
 * three seconds before it, or undefined (the visit's own start) when that
 * would fall before the visit or past its end -- the same "inside or from the
 * start" rule a strip release uses.
 */
export function jumpStartFor(instantMs: number, visit: { readonly start: number; readonly end: number }): number | undefined {
  const at = instantMs - JUMP_LEAD_MS;
  return at > visit.start && at < visit.end ? at : undefined;
}
