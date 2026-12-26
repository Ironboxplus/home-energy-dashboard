// PLAN_CAMERA.md §1's "点开卡片 → ... 下面是时间线" and §5.1's "连续滚动的时间
// 线，每条一行字加一张缩略图，按时间倒序", turned into the one decision that
// must not be got wrong: WHICH OF THREE THINGS a stretch of time is.
//
// domain/camera/recording-timeline.ts already computes two of them -- a
// recorded interval, and the complement of the recorded intervals (a gap).
// Rendering that pair directly is what this module exists to prevent: a gap
// means "the index holds no recording here", and there are several ordinary
// situations where that is NOT the same statement as "nothing happened here".
// Collapsing them puts "今天没事" on screen when the truth is "we cannot
// tell" -- the project-wide rule that a quiet house and a broken pipeline
// must never look alike (domain/camera/daily-narrative-status.ts's header),
// applied to the timeline instead of to the daily sentence.
//
// The three states, and where each comes from:
//
//   recorded      fileDB.db3 holds a segment here (or a narrative row proves
//                 one existed -- see unmatched events below).
//   no-recording  the index covers this stretch and holds nothing. Only this
//                 state may be read as "the recorder saw nothing".
//   unknown       we cannot answer. Three separate causes, kept distinct
//                 because they have different remedies (see UnknownReason).
//
// Deliberately NOT an input here, though both are on the wire:
//
//   contains_alert / contains_ai_alert -- systematically throttled by Agent
//     DVR's own `minimuminterval="60"` cooldown, proven on 2026-09-08 with
//     six consecutive real recordings (daily-narrative-status.ts's
//     "correction #2"). Any UI affordance keyed off it -- highlighting,
//     filtering -- would under-report real comings and goings while looking
//     authoritative. The signal keeps its one legitimate job (choosing what
//     the VLM narrates) and gets no second one here.
//   confidence -- a number an elderly reader cannot act on, and picking a
//     threshold to hide low-confidence sentences behind would be inventing a
//     cutoff no measurement supports. The "these sentences are machine-
//     written" disclosure belongs once on the panel, not per row.
//   thumbnail_filename -- physically unservable today: the files live on .11
//     under D:\tools\camera-vlm\thumbnails (deploy/camera-vlm/
//     run-narrative-batch.ps1:43) and the dashboard runs on .88 with no route
//     or env var reaching them. PLAN_CAMERA.md §5.6's "点进去看得到那几张图"
//     cannot be honoured yet; a grey placeholder that never resolves would be
//     a lie about something still loading, so rows are text-only for now.

import { computeRecordingGaps, mergeRecordingIntervals, type TimeRange } from "@/domain/camera/recording-timeline";
import { groupSegmentsIntoVisits } from "@/domain/camera/visit-grouping";

/** One recording segment, as the timeline contract publishes it (converted to ms by the caller). */
export interface CoverageSegment {
  readonly start: number;
  readonly end: number;
}

/** One VLM event narrative (contracts/camera-narrative.ts), converted to ms. */
export interface CoverageEvent {
  readonly start: number;
  readonly end: number;
  /** Null is real and load-bearing: PLAN_CAMERA.md §5.6 stores null when the
   * model had nothing to say rather than inventing a sentence. */
  readonly summary: string | null;
}

/**
 * What the recording index told us this time round.
 *
 * `available: false` covers every way the read failed EXCEPT 401 -- a 502/503
 * (the deployed instance has no AGENT_DVR_FILEDB_PATH, see
 * server/db/repositories/agent-dvr-recording-repository.ts's deployment note)
 * or a dropped connection both mean "authorized but cannot read", whose honest
 * rendering is a timeline of unknowns. 401 is NOT routed here: it means the
 * device has not been approved yet (§7.3), and the answer to that is a single
 * 「等待授权」 panel with no timeline at all -- see day-narrative-presentation.ts's
 * presentCameraPanel. A timeline full of "不清楚" in place of "you are not
 * approved" would offer the reader a second, contradictory explanation for the
 * same blank screen, and the wrong one is the reassuring one.
 */
export type RecordingIndexReading =
  | { readonly available: false }
  | {
      readonly available: true;
      readonly segments: readonly CoverageSegment[];
      /** The complement of `segments`, computed server-side WITH the duration
       * rounding margin applied (services/camera-recording-timeline.ts:48), so
       * it is taken as given here rather than recomputed from `segments` --
       * two independent derivations of the same absence could disagree. */
      readonly gaps: readonly TimeRange[];
      /**
       * Start of the oldest row the index still holds, or null when it holds
       * none at all. Everything before it is `unknown`, never `no-recording`:
       * Agent DVR's storage GC deletes old recordings (PLAN_CAMERA.md §2.9),
       * so an empty stretch from three months ago is "已经删了", not "没人来".
       *
       * What this does NOT promise: that everything after it is complete. It
       * is the oldest surviving row, nothing more.
       */
      readonly indexedFromMs: number | null;
    };

export type UnknownReason =
  /** The index read failed outright; nothing about this range is known. */
  | "index-unavailable"
  /** Older than the oldest row the index still holds (GC, or never indexed). */
  | "outside-index-coverage"
  /**
   * The detection pipeline was itself faulty for this stretch, so an absence
   * of recordings says nothing about whether anyone was there. Supplied by the
   * caller as explicit ranges (see TimelineCoverageInput.pipelineFaultRanges)
   * rather than derived here -- the authoritative fault decision is
   * decideDailyNarrativeStatus's, made upstream against live liveness flags
   * this module has no access to.
   */
  | "pipeline-fault";

export type TimelineEntry =
  | {
      readonly kind: "recorded";
      readonly start: number;
      readonly end: number;
      /**
       * Four situations, kept apart because they look identical if flattened
       * to "no text":
       *   described  -- the VLM produced sentence(s) for this clip.
       *   declined   -- the VLM ran and returned null (§5.6: store null, never
       *                 invent a sentence). It will not come back later.
       *   pending    -- no narrative row exists yet; the batch has not
       *                 reached this clip. It may come back later.
       *   describing -- PLAN_LIVE_NARRATION.md §3.4: a `pending` visit that
       *                 live-status reports the live narrator is describing
       *                 RIGHT NOW. Derived, never stored -- offline or absent
       *                 live-status never produces it (see `queued` below).
       */
      readonly narration: "described" | "declined" | "pending" | "describing";
      readonly sentences: readonly string[];
      /**
       * How many recording segments this one row stands for. 1 is ordinary and
       * so is 30 -- see the visit grouping below. Surfaced so the row can say
       * so rather than silently presenting half an hour of comings and goings
       * as if it were one 16-second clip.
       *
       * For a visit made only of narrative rows whose segments Agent DVR has
       * already deleted (the orphan case below), this counts those rows
       * instead -- each of which did come from a real clip.
       *
       * 0 for a synthetic live-status visit (see `synthetic` below): no
       * recording row backs it yet.
       */
      readonly segmentCount: number;
      /**
       * PLAN_LIVE_NARRATION.md §3.4: true only when `narration` is still
       * `"pending"` AND a live-status queue entry overlaps this visit -- it is
       * a flag on `pending`, not a fifth narration value, because presenting
       * it is "pending, but we can see it is waiting its turn" rather than a
       * different settled state. Optional (undefined, not false) so every
       * existing caller and fixture that never mentions live-status keeps
       * comparing equal -- offline/absent live-status can never set this.
       */
      readonly queued?: boolean;
      /**
       * PLAN_LIVE_NARRATION.md §3.4's "合成来访": true only for a visit
       * live-status reports that the recording index has not caught up to
       * yet (no segment or narrative row overlaps it). Stands in under the
       * SAME `start` the real recorded entry will eventually arrive under
       * (§2.8's grouping-key agreement), so once the recordings read catches
       * up the synthetic entry is superseded by the real one at the same
       * list key rather than living on beside it. Optional for the same
       * regression reason as `queued`.
       */
      readonly synthetic?: boolean;
    }
  | { readonly kind: "no-recording"; readonly start: number; readonly end: number }
  | { readonly kind: "unknown"; readonly start: number; readonly end: number; readonly reason: UnknownReason };

/** One visit's span as the live narrator's heartbeat reports it (ms, already
 * converted from ISO by the caller). */
export interface LiveNarrationVisit {
  readonly start: number;
  readonly end: number;
}

/**
 * PLAN_LIVE_NARRATION.md §2.8/§3.4: what the live narrator says it is doing
 * right now, reduced to the two things this module needs -- everything else
 * (backlog count, pause reason, filenames it never carries at all) belongs to
 * the UI layer, not to coverage classification.
 */
export interface LiveNarrationStatus {
  /** False (or the caller omitting this input entirely) reproduces today's
   * behaviour exactly -- see the "regression" tests. */
  readonly online: boolean;
  readonly current: LiveNarrationVisit | null;
  readonly queued: readonly LiveNarrationVisit[];
}

export interface TimelineCoverageInput {
  /** The window the caller asked about. Clamped to `nowMs` below. */
  readonly range: TimeRange;
  /**
   * Clamping happens here rather than in the caller on purpose. The future is
   * not one of the three states, and a caller that forgot to clamp would
   * silently produce `no-recording` for time that has not happened yet -- an
   * absence that is not evidence of anything. One line here removes that trap
   * for every future caller instead of documenting it and hoping.
   */
  readonly nowMs: number;
  readonly index: RecordingIndexReading;
  readonly events: readonly CoverageEvent[];
  /**
   * Stretches whose detection pipeline is known to have been broken -- in
   * practice the local-day ranges of every daily narrative row carrying
   * status "fault". Passed as ms ranges so day boundaries and time zones stay
   * out of this pure function.
   */
  readonly pipelineFaultRanges: readonly TimeRange[];
  /**
   * PLAN_LIVE_NARRATION.md §3.4. Optional, and undefined/null/`online: false`
   * must all reproduce today's behaviour exactly -- every caller that has not
   * been touched for the live feature (every existing test in this file)
   * passes none of this and must see no change at all.
   */
  readonly liveStatus?: LiveNarrationStatus | null;
}

/** Splits `range` into the parts covered by `cover` and the parts not. */
function splitByCover(range: TimeRange, cover: readonly TimeRange[]): { covered: TimeRange[]; uncovered: TimeRange[] } {
  const uncovered = computeRecordingGaps(cover, range);
  const covered: TimeRange[] = [];
  let cursor = range.start;
  for (const hole of uncovered) {
    if (hole.start > cursor) covered.push({ start: cursor, end: hole.start });
    cursor = hole.end;
  }
  if (cursor < range.end) covered.push({ start: cursor, end: range.end });
  return { covered, uncovered };
}

function overlaps(a: TimeRange, b: TimeRange): boolean {
  return a.start < b.end && b.start < a.end;
}

function narrationOf(sentences: readonly string[], matchedAny: boolean): "described" | "declined" | "pending" {
  if (sentences.length > 0) return "described";
  return matchedAny ? "declined" : "pending";
}

/**
 * Classifies one stretch with no recording in it. Order matters: index
 * coverage is checked before pipeline health because "the row was deleted"
 * outranks "the detector was down" -- if the evidence is gone we cannot even
 * tell whether the detector's state mattered.
 */
function classifyAbsence(
  span: TimeRange,
  indexedFromMs: number | null,
  faultRanges: readonly TimeRange[],
): TimelineEntry[] {
  if (indexedFromMs === null) {
    return [{ kind: "unknown", start: span.start, end: span.end, reason: "outside-index-coverage" }];
  }
  const entries: TimelineEntry[] = [];
  const boundary = Math.min(Math.max(indexedFromMs, span.start), span.end);
  if (boundary > span.start) {
    entries.push({ kind: "unknown", start: span.start, end: boundary, reason: "outside-index-coverage" });
  }
  if (boundary >= span.end) return entries;

  const withinCoverage = { start: boundary, end: span.end };
  const { covered, uncovered } = splitByCover(withinCoverage, faultRanges);
  for (const faulty of covered) entries.push({ kind: "unknown", start: faulty.start, end: faulty.end, reason: "pipeline-fault" });
  for (const trusted of uncovered) entries.push({ kind: "no-recording", start: trusted.start, end: trusted.end });
  return entries;
}

/**
 * Builds the newest-first list of timeline entries. Pure: every input is a
 * plain value, so each of the three states -- and every reason for the third
 * one -- is provable without a browser, a database or a network.
 */
export function buildTimelineCoverage(input: TimelineCoverageInput): TimelineEntry[] {
  const range: TimeRange = { start: input.range.start, end: Math.min(input.range.end, input.nowMs) };
  if (range.end <= range.start) return [];

  if (!input.index.available) {
    return [{ kind: "unknown", start: range.start, end: range.end, reason: "index-unavailable" }];
  }

  const { segments, gaps, indexedFromMs } = input.index;
  const events = input.events.filter((event) => event.end > event.start && overlaps(event, range));
  const entries: TimelineEntry[] = [];
  const matchedEvents = new Set<CoverageEvent>();

  // One row per VISIT, not per recording segment. A segment is a ~16-second
  // file Agent DVR happened to close; on 2026-09-11 this camera wrote 634 of
  // them, which rendered as 634 "recorded" rows plus ~632 absence rows between
  // them -- about 1266 rows for one day, nearly all of them saying "这段时间
  // 没有描述" or "没有录像" for a stretch shorter than a minute. Grouping is
  // what `.11` already narrates by (deploy/camera-vlm/narrate_visits.py), so
  // rendering by anything else would put a sentence about a 19-minute visit on
  // a row claiming to be 16 seconds long.
  const visits = groupSegmentsIntoVisits(segments.filter((segment) => overlaps(segment, range)));
  for (const visit of visits) {
    const own = events.filter((event) => overlaps(event, visit));
    for (const event of own) matchedEvents.add(event);
    // Visit bounds are reported as recorded, not clipped to the range: a visit
    // that started 10s before the window still ran its full length, and
    // shortening it on screen would misstate how long something was happening.
    entries.push({
      kind: "recorded",
      start: visit.start,
      end: visit.end,
      segmentCount: visit.segments.length,
      ...narrate(own),
    });
  }

  // An event narrative with no segment behind it is not a bug and must not be
  // dropped. The two live in different databases with different lifetimes:
  // fileDB.db3 rows are deleted by Agent DVR's GC while the dashboard's own
  // narrative rows are kept, so every sufficiently old day eventually has
  // sentences and no segments. The sentence was still generated from a real
  // clip that really existed, which is exactly the evidence "recorded" claims
  // -- and dropping it would silently discard the one thing this whole
  // feature exists to show.
  //
  // Grouped by the same rule, so a day whose segments have been GC'd does not
  // suddenly render at a finer granularity than the day before it.
  const orphanEvents = events.filter((event) => !matchedEvents.has(event));
  const orphanVisits = groupSegmentsIntoVisits(orphanEvents.map((event) => ({ start: event.start, end: event.end, event })));
  for (const visit of orphanVisits) {
    const own = visit.segments.map((segment) => segment.event);
    entries.push({
      kind: "recorded",
      start: visit.start,
      end: visit.end,
      segmentCount: own.length,
      ...narrate(own),
    });
  }

  // Absences come from the server's own gaps (which carry the duration
  // rounding margin), minus everything already rendered as recorded above --
  // otherwise a stretch would be rendered both as "有录像" and as part of an
  // absence beside it.
  //
  // Subtracting whole VISITS, not individual segments, is what removes the
  // hundreds of sub-minute "没有录像" rows: a quiet stretch inside a visit is
  // shorter than VISIT_GROUPING_TOLERANCE_MS by construction, and it is
  // absorbed into the visit rather than reported. This is a deliberate
  // narrowing of what this module reports as absence, and it is bounded: any
  // stretch LONGER than that tolerance still gets its own row with its own
  // reason, so the one thing PLAN_CAMERA.md §2.3 forbids -- an unexplained
  // blank reading as "nothing happened" -- still cannot occur at any scale a
  // person would notice.
  const coveredRanges = mergeRecordingIntervals(
    entries
      .filter((entry): entry is Extract<TimelineEntry, { kind: "recorded" }> => entry.kind === "recorded")
      .map((entry) => ({ start: entry.start, end: entry.end })),
  );
  const faultRanges = input.pipelineFaultRanges.filter((fault) => fault.end > fault.start);
  for (const gap of gaps) {
    const clipped = { start: Math.max(gap.start, range.start), end: Math.min(gap.end, range.end) };
    if (clipped.end <= clipped.start) continue;
    for (const span of computeRecordingGaps(coveredRanges, clipped)) {
      entries.push(...classifyAbsence(span, indexedFromMs, faultRanges));
    }
  }

  const withLiveNarration = applyLiveNarration(entries, range, input.liveStatus ?? null);
  return withLiveNarration.sort((a, b) => b.start - a.start);
}

/**
 * PLAN_LIVE_NARRATION.md §3.4: overlays the live narrator's own idea of "what
 * is happening right now" onto the entries just built from the recording
 * index and the narrative-events read. Applied as a distinct, final pass --
 * not folded into the loops above -- so every existing code path above this
 * function runs completely unaware live-status exists at all, which is what
 * makes "offline/absent live-status reproduces today exactly" true by
 * construction rather than by a second, separately-maintained guarantee.
 *
 * Never touches `described`/`declined`: those are settled answers, and
 * §2.8's contract explicitly rules out ever using a `null` row to mean "still
 * working on it" for exactly this reason -- an already-declined visit must
 * never re-open into "describing" just because the live narrator's queue
 * still remembers its time range from a moment ago.
 */
function applyLiveNarration(
  entries: readonly TimelineEntry[],
  range: TimeRange,
  liveStatus: LiveNarrationStatus | null,
): TimelineEntry[] {
  if (!liveStatus || !liveStatus.online) return [...entries];

  const overlaid = entries.map((entry): TimelineEntry => {
    if (entry.kind !== "recorded" || entry.narration !== "pending") return entry;
    if (liveStatus.current && overlaps(entry, liveStatus.current)) {
      return { ...entry, narration: "describing" };
    }
    if (liveStatus.queued.some((visit) => overlaps(entry, visit))) {
      return { ...entry, queued: true };
    }
    return entry;
  });

  // "合成来访": a visit live-status knows about that no recorded entry (real
  // or already-overlaid above) covers yet, because the recordings read has
  // not caught up. Uses the SAME start the eventual real entry will carry
  // (§2.8's grouping-key agreement), so a caller keying a list by `start`
  // (every render in this app does) replaces the synthetic row with the real
  // one automatically once it arrives, rather than showing both.
  const liveVisits: Array<{ span: LiveNarrationVisit; describing: boolean }> = [
    ...(liveStatus.current ? [{ span: liveStatus.current, describing: true }] : []),
    ...liveStatus.queued.map((span) => ({ span, describing: false })),
  ];
  const synthetic: TimelineEntry[] = [];
  for (const visit of liveVisits) {
    if (!overlaps(visit.span, range)) continue;
    const alreadyKnown = entries.some((entry) => entry.kind === "recorded" && overlaps(entry, visit.span));
    if (alreadyKnown) continue;
    synthetic.push({
      kind: "recorded",
      start: visit.span.start,
      end: visit.span.end,
      segmentCount: 0,
      narration: visit.describing ? "describing" : "pending",
      sentences: [],
      queued: visit.describing ? undefined : true,
      synthetic: true,
    });
  }

  return [...overlaid, ...synthetic];
}

/**
 * Picks the sentence(s) a visit should show from the narrative rows that
 * overlap it.
 *
 * Since 2026-09-12 `.11` writes exactly ONE narrative row per visit, so the
 * ordinary case is one row and there is nothing to choose. The case that needs
 * a rule is a day narrated by the OLD per-segment pipeline, where one visit
 * overlaps up to 30 rows: those rows were measured repeating each other (0.30-
 * 0.35 consecutive bigram similarity against a 0.11-0.14 control), so stacking
 * all 30 into one row would reproduce the wall of near-identical text this
 * whole change exists to remove.
 *
 * The rule is "the row that describes this visit wins", expressed as the
 * longest-spanning row rather than as an exact bounds match: a visit-level row
 * spans the visit while a per-segment row spans ~16s of it, and requiring
 * exact equality would hinge on the recording index and `.11` agreeing to the
 * millisecond about a visit's end. Ties keep every tied row, so a day with two
 * genuinely equal-length rows loses nothing.
 */
function narrate(
  candidates: readonly CoverageEvent[],
): { narration: "described" | "declined" | "pending"; sentences: readonly string[] } {
  if (candidates.length === 0) return { narration: "pending", sentences: [] };
  const longestSpan = Math.max(...candidates.map((event) => event.end - event.start));
  const chosen = candidates.filter((event) => event.end - event.start === longestSpan);
  const sentences = chosen.map((event) => event.summary).filter((summary): summary is string => summary !== null);
  // `true`, not `sentences.length > 0`: rows exist for this visit, so if the
  // chosen ones are all null the model ran and had nothing to say. That is
  // "declined" -- a settled answer -- and must never render as "pending",
  // which promises text that is still coming.
  return { narration: narrationOf(sentences, true), sentences };
}
