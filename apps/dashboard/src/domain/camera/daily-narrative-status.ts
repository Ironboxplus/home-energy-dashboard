// PLAN_CAMERA.md §5.7's single most dangerous failure mode, made into a pure
// decision: "今天没有活动" (a genuinely quiet day) and "the pipeline is
// broken" must never look the same on screen.
//
// 2026-09-08 correction #1: this used to treat "zero recorded segments
// today" (DailyRecordingEvidence.hasAnyRecording) as the one and only fault
// signal. That is WRONG in both directions once Agent DVR's "Record on
// Detect" and "Alerts" are understood as two independent switches
// (cam-detect's finding, confirmed live via getObject/getStatus:
// detectorActive and alertsActive vary independently). The fix is a
// SEPARATE evidence axis, not a third boolean folded into
// DailyRecordingEvidence: "is the detection pipeline alive right now"
// (PipelineLivenessCheck, read live from Agent DVR's own API by the caller
// -- see deploy/agent-dvr-config/check-detector-liveness.mjs, the
// PowerShell mirror deploy/camera-vlm/lib/daily-decision.ps1) is orthogonal
// to "how many events happened today" (DailyRecordingEvidence, read from
// fileDB.db3 via domain/camera/recording-timeline.ts). Keeping them as two
// required parameters -- instead of one merged object -- means a caller
// physically cannot supply only one and forget the other, the same
// reasoning that keeps DailyRecordingEvidence itself free of VLM/model-
// output fields. Liveness is checked first and is authoritative: an
// unhealthy pipeline is a fault no matter what the recording count says.
//
// 2026-09-08 correction #2 (same day, team-lead's ruling after cam-detect's
// follow-up investigation): once liveness is healthy, "was there activity
// today" was still wrong -- it used alertEventCount (ContainsAlert), which
// turned out to be systematically throttled and NOT a reliable "did
// anything happen" signal. Agent DVR's Alerts feature has its own
// `Reset Mode: Interval` / `Interval: 60` (objects.xml's
// minimuminterval="60"): after one alert fires, no new alert can fire for
// 60 seconds, REGARDLESS of new motion. Real evidence (six consecutive
// real recordings on 2026-09-08, all comfortably above the detector's
// TriggerLevel): two visits 25s apart landed one tagged, one untagged, and
// the UNTAGGED one had the higher MaxAlarm score of the two -- proof this
// is a cooldown artifact, not a sensitivity gap. Using a throttled signal
// to answer "did anything happen" systematically under-reports: a whole
// day of real comings and goings can show zero alerts if they all land
// inside some 60s window's shadow.
//
// The corrected activity signal is recording-segment-based, not
// alert-based: in Record-on-Detect mode, a segment is recorded as an
// UNCONDITIONAL, unthrottled consequence of detected motion (there is no
// equivalent cooldown on recording itself), so "at least one recording
// segment existed" is the reliable "something happened" signal --
// PROVIDED the segment is long enough to rule out the two known short
// manual-test artifacts (6s and 3s) rather than a real detector-triggered
// clip (real qualifying clips observed so far: 15s-30s). See
// countQualifyingRecordings below for the exact threshold and why it is
// `minRecordTimeSeconds - 1`, not `minRecordTimeSeconds`.
//
// ContainsAlert/alertEventCount is NOT deleted: it remains meaningful for
// choosing WHICH segments get narrated by the VLM batch job (a separate
// concern owned by run-narrative-batch.ps1), just not for this day-level
// activity/fault decision.

/** How many recorded segments existed for the day, from fileDB.db3 (stage 2). */
export interface DailyRecordingEvidence {
  /** At least one recording segment (of any kind) overlapped this day. Kept for
   * observability/debugging; not used by the decision below (see this
   * file's header comment) -- PipelineLivenessCheck is the authoritative
   * "is the pipeline working" signal, and qualifyingRecordingCount is the
   * authoritative "did anything happen" signal. */
  readonly hasAnyRecording: boolean;
  /** Count of alert/AI-alert-tagged segments overlapping this day. Kept for
   * other consumers (e.g. narration selection); NOT used by this decision
   * -- see this file's "correction #2" header comment for why ContainsAlert
   * alone under-reports real activity. */
  readonly alertEventCount: number;
  /** Count of recording segments whose duration met the qualifying
   * threshold (countQualifyingRecordings below). THIS is what "was there
   * activity today" is based on. */
  readonly qualifyingRecordingCount: number;
}

/**
 * Real Agent DVR's `DurationSeconds` is stored as a truncated integer
 * (PLAN_CAMERA.md §2.3: a real 3.7s clip is stored as `3`), and stage 2's
 * own interval queries already carry a documented ±1s boundary tolerance
 * for the same reason. The real shortest qualifying (detector-triggered)
 * clip observed on 2026-09-08 was 15s against a configured
 * `minrecordtime=15` -- exactly on the line. A real ~14.6s event that
 * truncates to 14 would be wrongly excluded by a bare `>= minRecordTime`
 * comparison, so the threshold subtracts one full second of margin:
 * `>= minRecordTime - 1`. This still cleanly excludes the two known
 * non-detector manual-test artifacts (6s and 3s) with room to spare.
 *
 * minRecordTimeSeconds must come from the real, live `objects.xml`
 * (`minrecordtime` attribute) -- there is deliberately no default baked in
 * here. If that value were ever changed on the real camera (e.g. 15 -> 60)
 * a hardcoded threshold would silently stop matching reality; the caller
 * that reads objects.xml is expected to fail loudly if it cannot determine
 * the real value, rather than falling back to guessing one.
 */
export function countQualifyingRecordings(segmentDurationsSeconds: readonly number[], minRecordTimeSeconds: number): number {
  const threshold = minRecordTimeSeconds - 1;
  return segmentDurationsSeconds.filter((durationSeconds) => durationSeconds >= threshold).length;
}

/**
 * Whether Agent DVR's detection pipeline is actually alive RIGHT NOW, read
 * live (not inferred from a day's worth of recording counts). Deliberately
 * built from only three stable, binary configuration/thread-liveness flags
 * -- armed, detectorActive, alertsActive -- and NOT from momentary per-frame
 * fields like `detected`/`alerted`: cam-detect observed two unexplained
 * `alerted:true` blips that self-cleared within a minute with no matching
 * `detected:true`. Because this type has no slot for those fields at all,
 * a transient live blip cannot reach this decision and flip a whole day to
 * "has activity" -- that is a property of the type shape, not something a
 * caller has to remember to filter out.
 */
export type PipelineLivenessCheck =
  | { readonly reachable: false }
  | { readonly reachable: true; readonly armed: boolean; readonly detectorActive: boolean; readonly alertsActive: boolean };

export type DailyNarrativeDecision =
  | { readonly status: "fault"; readonly reason: string }
  | { readonly status: "reported"; readonly hasActivity: boolean };

const UNREACHABLE_FAULT_REASON = "无法连接摄像头检测服务，疑似服务离线。";

/** "API call itself failed" and "API answered but the pipeline is unhealthy"
 * are two different failures (team-lead's explicit requirement) -- both are
 * faults, but an operator reading the reason text needs to know which one it
 * was, and which specific flag(s) were false. */
function unhealthyReason(liveness: Extract<PipelineLivenessCheck, { reachable: true }>): string {
  const unhealthy: string[] = [];
  if (!liveness.armed) unhealthy.push("armed=false");
  if (!liveness.detectorActive) unhealthy.push("detectorActive=false");
  if (!liveness.alertsActive) unhealthy.push("alertsActive=false");
  return `检测服务在线但未在正常工作（${unhealthy.join("、")}），疑似侦测链路中断。`;
}

export function decideDailyNarrativeStatus(
  evidence: DailyRecordingEvidence,
  liveness: PipelineLivenessCheck,
): DailyNarrativeDecision {
  if (!liveness.reachable) {
    return { status: "fault", reason: UNREACHABLE_FAULT_REASON };
  }
  if (!liveness.armed || !liveness.detectorActive || !liveness.alertsActive) {
    return { status: "fault", reason: unhealthyReason(liveness) };
  }
  // Liveness is confirmed healthy: whatever qualifyingRecordingCount says is
  // the real answer, not a symptom of anything broken. Zero qualifying
  // segments is a genuine quiet day; the old alertEventCount-based check
  // (and before that, the even older hasAnyRecording-based one) both
  // under- or over-reported for reasons unrelated to whether anyone was
  // actually there -- see this file's header comment.
  return { status: "reported", hasActivity: evidence.qualifyingRecordingCount > 0 };
}
