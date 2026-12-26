// PLAN_CAMERA.md §5.1's "卡片正文一句话" and §5.7's rule that "把故障说成平安是
// 这个功能最危险的失效模式", turned into an exhaustive mapping from what came
// back on the wire to what the reader is told.
//
// The decision itself is NOT made here. decideDailyNarrativeStatus (and its
// PowerShell mirror Get-DailyNarrativeDecision, which is the one that actually
// runs in production and writes the row) already weighed live detector
// liveness against the day's qualifying recording count; its verdict arrives
// as the `status` column. The browser holds none of those liveness flags, so
// re-deriving the verdict here would be inventing one. This module's job is
// the step after: making sure five genuinely different wire results stay five
// visibly different things on screen instead of collapsing into "nothing to
// show", which is the shape "今天没事" and "坏了" both degrade into.
//
// The five are not hypothetical. Each is reachable today:
//   1. reported + summary            the ordinary day, quiet or not.
//   2. reported + summary === null   contracts/camera-narrative.ts:54-67 --
//                                    superRefine forces a summary only on
//                                    'fault' rows, and its own comment notes
//                                    the ingest route does not currently
//                                    produce this but the schema does not
//                                    forbid it. A blank line would be the
//                                    quiet-day look, for a row that never
//                                    claimed the day was quiet.
//   3. fault                         the detection pipeline was broken.
//   4. row absent                    the nightly batch (§5.3) has not reached
//                                    this day. Called out as "a real, distinct
//                                    third state" in the route itself
//                                    (app/api/v1/camera/narrative/daily/route.ts:28-32).
//   5. read failed                   502/503/network. Authorized, unreadable.
//
// 401 is deliberately absent from that list: it is not a property of a day.
// See presentCameraPanel.

// This module owns ALL user-visible copy for the camera panel -- the panel
// level (approval), the day level (the one sentence) and the row level
// (presentTimelineEntry, below). Keeping the three together is what lets the
// property that actually matters be asserted in one place: that no two of
// these states ever produce the same words. Split across three files, each
// would only be checked against its own siblings.

import type { TimelineEntry } from "@/domain/camera/timeline-coverage";

/** Just enough of contracts/camera-narrative.ts's daily row to decide the copy. */
export interface DailyNarrativeRow {
  readonly status: "reported" | "fault";
  readonly summary: string | null;
}

export type DayNarrativeReading =
  | { readonly outcome: "unavailable" }
  | { readonly outcome: "loaded"; readonly row: DailyNarrativeRow | null };

export type DayNarrativeState = "reported" | "reported-without-summary" | "fault" | "not-generated" | "unavailable";

export interface DayNarrativePresentation {
  readonly state: DayNarrativeState;
  /** The one big sentence. Never empty -- an empty headline is the failure this module exists to prevent. */
  readonly headline: string;
  /** Secondary line, or null when the headline says everything. */
  readonly detail: string | null;
  readonly emphasis: "normal" | "muted" | "alert";
  /**
   * Whether "no recording in this stretch" may be read as "nobody was there"
   * for this day. True only when the pipeline was confirmed healthy, i.e. only
   * for a 'reported' row -- every other state leaves the recorder's own
   * behaviour unaccounted for, so the timeline may state the index fact
   * ("没有录像") but nothing on screen may upgrade it to "没人来".
   */
  readonly absenceIsMeaningful: boolean;
}

// 「坏了要说人话」: the stored fault summary is written for whoever debugs the
// pipeline (it names the flags that were false -- daily-narrative-status.ts's
// unhealthyReason), which is worth keeping verbatim, but it is not a first
// line for an elderly reader. Plain sentence on top, real reason underneath:
// neither the readable version nor the precise one is lost.
const FAULT_HEADLINE = "摄像头出问题了，今天没能正常记录。";
const FAULT_WITHOUT_REASON = "系统没有说明原因。";

export function presentDayNarrative(reading: DayNarrativeReading, isToday: boolean): DayNarrativePresentation {
  if (reading.outcome === "unavailable") {
    return {
      state: "unavailable",
      headline: "暂时读不到这一天的记录。",
      detail: null,
      emphasis: "muted",
      absenceIsMeaningful: false,
    };
  }

  const row = reading.row;
  if (row === null) {
    // Two different absences with two different futures: today's summary is
    // still coming tonight, an old day's never will. Saying "还在整理" about a
    // day three weeks back would promise something that is not going to arrive.
    return {
      state: "not-generated",
      headline: isToday ? "今天的记录还没有汇总，通常在夜里生成。" : "这一天没有留下汇总记录。",
      detail: null,
      emphasis: "muted",
      absenceIsMeaningful: false,
    };
  }

  if (row.status === "fault") {
    return {
      state: "fault",
      headline: FAULT_HEADLINE,
      // The schema requires a summary on fault rows ("a silent fault is
      // indistinguishable from a quiet day"), but this module is downstream of
      // a network boundary and does not get to assume the row that arrived was
      // validated. A fault with no reason is still a fault, never a quiet day.
      detail: row.summary ?? FAULT_WITHOUT_REASON,
      emphasis: "alert",
      absenceIsMeaningful: false,
    };
  }

  if (row.summary === null) {
    return {
      state: "reported-without-summary",
      headline: "这一天记录正常，但没有生成描述。",
      detail: null,
      emphasis: "muted",
      // The pipeline was healthy -- that is what 'reported' means -- so the
      // recorder's silence is still trustworthy even though the sentence is
      // missing. Only the words are absent, not the evidence.
      absenceIsMeaningful: true,
    };
  }

  return {
    state: "reported",
    headline: row.summary,
    detail: null,
    emphasis: "normal",
    absenceIsMeaningful: true,
  };
}

export interface TimelineEntryPresentation {
  /** Model-written sentences, shown verbatim. Empty for every non-recorded entry. */
  readonly sentences: readonly string[];
  /** The row's own line when there is no sentence to show, else null. */
  readonly note: string | null;
  readonly emphasis: "normal" | "muted" | "alert";
}

/**
 * Row-level copy for one span of the timeline.
 *
 * `narrationAvailable` is not a detail: when the event-narrative read failed,
 * every recorded span arrives here as "pending" simply because no events were
 * passed in, and "描述还没有生成" would then be a claim about the batch job
 * that nothing supports -- the sentences may well exist and be unreadable.
 * The two are told apart here rather than left to the caller because they are
 * indistinguishable by the time they reach it.
 */
export function presentTimelineEntry(entry: TimelineEntry, narrationAvailable: boolean): TimelineEntryPresentation {
  if (entry.kind === "recorded") {
    if (entry.narration === "described") return { sentences: entry.sentences, note: null, emphasis: "normal" };
    if (entry.narration === "declined") return { sentences: [], note: "这段录像没有生成描述。", emphasis: "muted" };
    // PLAN_LIVE_NARRATION.md §3.5: "只给图形" -- describing and queued both
    // carry no note text at all. What tells the reader apart is drawn (a
    // shimmer + a pulsing icon vs. a static skeleton + a clock), not written,
    // so the caller reads `entry.narration`/`entry.queued` directly for that;
    // this module's only job for them is to withhold the ordinary pending
    // copy, which would otherwise promise something already happening or
    // already queued as if nobody had started yet.
    if (entry.narration === "describing") return { sentences: [], note: null, emphasis: "muted" };
    if (entry.queued) return { sentences: [], note: null, emphasis: "muted" };
    return narrationAvailable
      ? { sentences: [], note: "这段录像的描述还没有生成。", emphasis: "muted" }
      : { sentences: [], note: "暂时读不到这段录像的描述。", emphasis: "muted" };
  }
  if (entry.kind === "no-recording") {
    // States the index fact and stops there. Whether it also means "nobody was
    // here" depends on the day's pipeline health, which the day headline
    // answers (see absenceIsMeaningful); a row may not upgrade itself.
    return { sentences: [], note: "这段时间没有录像。", emphasis: "muted" };
  }
  switch (entry.reason) {
    case "index-unavailable":
      return { sentences: [], note: "这段时间读不到录像记录，无法确认。", emphasis: "alert" };
    case "outside-index-coverage":
      // Ordinary ageing-out, not a malfunction -- muted rather than alert.
      return { sentences: [], note: "这段时间的记录已经不保存了，无法确认。", emphasis: "muted" };
    case "pipeline-fault":
      return { sentences: [], note: "这段时间摄像头没能正常工作，无法确认。", emphasis: "alert" };
  }
}

/**
 * PLAN_CAMERA.md §7.2's three-status table and §7.3's "老人全程零交互", at the
 * level the whole panel lives at rather than per day.
 *
 * 401 is not a timeline state and must never be rendered as one. "You are not
 * approved to see this" and "we do not know whether anything happened" are two
 * different explanations for the same blank area, and if both appear the
 * reassuring one wins -- an elderly reader looking at a screen full of
 * 「这段时间不清楚」 concludes the house is fine, when in fact nobody has been
 * shown anything at all. One credential covers all four camera reads (§7.3's
 * "一个凭证，一个校验点，覆盖全部摄像头端点"), so a 401 from any of them is a
 * statement about the device, not about that endpoint.
 *
 * What the copy must not do (§7.2, from the message it replaces): ask for a
 * password, ask the reader to check their Wi-Fi, or ask for anything at all.
 * The approval happens remotely on someone else's device (§7.3) -- there is
 * genuinely nothing to do here, and saying so is more useful than a button.
 */
export type CameraReadStatus = "ok" | "unauthorized" | "unavailable";

export type CameraPanelPresentation =
  | { readonly access: "awaiting-approval"; readonly headline: string; readonly detail: string; readonly showTimeline: false }
  | { readonly access: "ready"; readonly showTimeline: true };

export function presentCameraPanel(reads: readonly CameraReadStatus[]): CameraPanelPresentation {
  if (reads.some((read) => read === "unauthorized")) {
    return {
      access: "awaiting-approval",
      headline: "等待授权。",
      detail: "这台设备还不能查看摄像头。不需要做任何操作。",
      showTimeline: false,
    };
  }
  return { access: "ready", showTimeline: true };
}
