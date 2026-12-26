// PLAN_CAMERA.md §5's admin-facing counterpart to the family narrative
// timeline (domain/camera/day-narrative-presentation.ts). Where that module
// answers "what should an elderly reader be told", this answers a different
// question for a different reader: "what did Agent DVR itself record and
// tag", for whoever administers the system.
//
// domain/camera/timeline-coverage.ts's own header comment (lines 24-42) and
// domain/camera/daily-narrative-status.ts's "correction #2" both establish
// why contains_alert/contains_ai_alert get NO affordance in the family
// timeline: Agent DVR's Alerts feature has its own 60s cooldown
// (objects.xml's minimuminterval="60"), so the tag systematically
// under-reports real activity -- any UI keyed off it would look
// authoritative while quietly missing real comings and goings. That
// reasoning is not re-litigated here. This module exists BECAUSE of it: the
// raw tag still has exactly one legitimate use (correction #2's own words:
// "choosing WHICH segments get narrated by the VLM batch job"), and a
// reader verifying the recording pipeline itself is entitled to see Agent
// DVR's own answer, labelled honestly as what it is -- not as a count of
// "how much happened", which is precisely the reading that would repeat the
// mistake correction #2 already fixed once.

import type { TimelineEntry } from "@/domain/camera/timeline-coverage";

/** Agent DVR's own tag for one recording segment, exactly as fileDB.db3
 * holds it (server/db/repositories/agent-dvr-recording-repository.ts). */
export interface RawSegmentTag {
  readonly start: number;
  readonly end: number;
  readonly containsAlert: boolean;
  readonly containsAiAlert: boolean;
}

export interface CameraEventLogRow {
  readonly start: number;
  readonly end: number;
  readonly durationSeconds: number;
  /**
   * Null when no surviving Agent DVR segment matches this entry -- an
   * orphaned narrative row whose underlying clip has since been deleted by
   * Agent DVR's storage GC (timeline-coverage.ts's own orphan-event
   * handling, PLAN_CAMERA.md §2.9). Never defaulted to `false`: that would
   * claim an observation Agent DVR never actually got the chance to make,
   * the same "never invent a value for data that was not collected" rule
   * that governs every other reading in this codebase.
   */
  readonly containsAlert: boolean | null;
  readonly containsAiAlert: boolean | null;
}

/**
 * One row per Agent DVR SEGMENT -- deliberately a different granularity from
 * the family timeline above it, and this is the point rather than an
 * inconsistency.
 *
 * Until 2026-09-12 this was a join over buildTimelineCoverage's "recorded"
 * entries, which worked only because those entries were themselves one per
 * segment. They are now one per VISIT (timeline-coverage.ts's grouping), and
 * an exact start/end join against a visit spanning 30 segments matches
 * nothing: every row in this section would have read 时长=19分钟, 警报=—,
 * which is not "we did not collect that" but a straight misreport of data
 * sitting right there in fileDB.db3. A reader opens this section precisely
 * because they want Agent DVR's own unaggregated answer; handing them the
 * aggregate with the tags blanked out would be worse than not having the
 * section.
 *
 * `entries` is still read, for one thing only: a narrative row whose segment
 * Agent DVR has since GC'd (timeline-coverage.ts's orphan case) has no segment
 * to list, and dropping it would silently lose the record that a clip once
 * existed. Those are detected by having no overlapping segment at all, since
 * after grouping a visit's bounds no longer equal any single segment's.
 */
export function buildCameraEventLog(entries: readonly TimelineEntry[], segments: readonly RawSegmentTag[]): CameraEventLogRow[] {
  const rows: CameraEventLogRow[] = segments.map((segment) => ({
    start: segment.start,
    end: segment.end,
    durationSeconds: Math.round((segment.end - segment.start) / 1_000),
    containsAlert: segment.containsAlert,
    containsAiAlert: segment.containsAiAlert,
  }));

  for (const entry of entries) {
    if (entry.kind !== "recorded") continue;
    const backedBySegment = segments.some((segment) => segment.start < entry.end && entry.start < segment.end);
    if (backedBySegment) continue;
    rows.push({
      start: entry.start,
      end: entry.end,
      durationSeconds: Math.round((entry.end - entry.start) / 1_000),
      containsAlert: null,
      containsAiAlert: null,
    });
  }

  // Newest first, matching the timeline above and what this section rendered
  // before -- previously inherited from the caller's ordering, now stated here
  // because the rows no longer come from the caller's list.
  return rows.sort((a, b) => b.start - a.start);
}
