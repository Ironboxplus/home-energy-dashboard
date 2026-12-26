import { buildVisitTimeline, startPositionForInstant, type VisitPart, type VisitPlaybackEntry, type VisitPosition, type VisitTimeline } from "@/domain/camera/visit-playback";

/**
 * A run of consecutive visits played as one piece (「不同来访之间的无缝播放也应该实现吧」).
 *
 * Playing a visit ends where its last file ends; the next visit of the day
 * should simply carry on. The run is every playable file from the visit the
 * viewer picked to the end of the loaded day, laid end to end on ONE clock
 * (gaps between files and between visits removed, as in buildVisitTimeline),
 * so one stream plays the whole sequence. The progress bar still shows one visit at a time: the
 * arithmetic that maps the run clock to "which visit, how far into it" is
 * here, so it can be tested without a player.
 *
 * Visits come from the same grouping the timeline draws (visit-grouping.ts);
 * this module only decides how their files join up.
 */
export interface RunVisit {
  readonly start: number;
  /** Index of this visit's first file in the run's parts. */
  readonly firstPart: number;
  readonly partCount: number;
  /** Where this visit begins on the run clock. */
  readonly offsetSeconds: number;
  /** The visit's own length, the progress bar's length. */
  readonly durationSeconds: number;
}

export interface VisitRun {
  /** Every playable file of every run visit, in order, on the run clock. */
  readonly timeline: VisitTimeline;
  /** Only the visits that have a playable file; one without has nothing to play and is not in the run. */
  readonly visits: readonly RunVisit[];
}

/**
 * The run from `visits` (any order; they are sorted by start here). A visit
 * with no playable file is left out, so a run never stops at one.
 */
export function buildVisitRun(
  entries: readonly VisitPlaybackEntry[],
  visits: readonly { readonly start: number; readonly end: number }[],
): VisitRun {
  const parts: VisitPart[] = [];
  const runVisits: RunVisit[] = [];
  let offset = 0;
  for (const visit of [...visits].sort((left, right) => left.start - right.start)) {
    const own = buildVisitTimeline(entries, visit);
    if (own.parts.length === 0) continue;
    runVisits.push({
      start: visit.start,
      firstPart: parts.length,
      partCount: own.parts.length,
      offsetSeconds: offset,
      durationSeconds: own.totalSeconds,
    });
    for (const part of own.parts) parts.push({ ...part, offsetSeconds: offset + part.offsetSeconds });
    offset += own.totalSeconds;
  }
  return { timeline: { parts, totalSeconds: offset }, visits: runVisits };
}

/**
 * Which visit of the run a run-clock moment is in. A moment exactly on a
 * visit's boundary belongs to the visit that starts there; past the run's
 * end, the last visit.
 */
export function runVisitIndexAt(run: VisitRun, seconds: number): number {
  let index = 0;
  run.visits.forEach((visit, at) => {
    if (seconds >= visit.offsetSeconds) index = at;
  });
  return index;
}

/** One visit's files on its own clock, from 0: the progress bar's timeline for it. */
export function visitTimelineOf(run: VisitRun, index: number): VisitTimeline {
  const visit = run.visits[index];
  if (!visit) return { parts: [], totalSeconds: 0 };
  const parts = run.timeline.parts
    .slice(visit.firstPart, visit.firstPart + visit.partCount)
    .map((part) => ({ ...part, offsetSeconds: part.offsetSeconds - visit.offsetSeconds }));
  return { parts, totalSeconds: visit.durationSeconds };
}

/**
 * Where a run begins for the visit the viewer picked: the moment they picked
 * when it falls inside that visit, else the visit's first file. Null when no
 * run visit starts at `visitStart`, i.e. nothing is playable there.
 */
export function runStartPosition(run: VisitRun, visitStart: number, startAtMs?: number): VisitPosition | null {
  const index = run.visits.findIndex((visit) => visit.start === visitStart);
  if (index < 0) return null;
  const visit = run.visits[index]!;
  const first: VisitPosition = { index: visit.firstPart, fileSeconds: 0 };
  if (startAtMs === undefined) return first;
  // Looked up in this visit's own files only: a moment inside it must not
  // be answered by the next visit's first file, which is within tolerance too.
  const inside = startPositionForInstant(visitTimelineOf(run, index), startAtMs);
  return inside ? { index: visit.firstPart + inside.index, fileSeconds: inside.fileSeconds } : first;
}

/** The hint shown when playback carries on into a later visit: 「下一次来访 21:08」, on the same clock as the cards. */
export function nextVisitNotice(visitStartMs: number): string {
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(visitStartMs));
  return `下一次来访 ${clock}`;
}
