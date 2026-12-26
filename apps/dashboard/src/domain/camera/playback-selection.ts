import { AGENT_DVR_DURATION_ROUNDING_MARGIN_MS } from "@/domain/camera/recording-timeline";

/**
 * Which recording covers a clicked instant, and how far into it to start.
 *
 * Pure on purpose, like recording-timeline.ts next door: the decision that
 * turns "the viewer tapped 10:07:30" into "open this file, seek to 36s" is the
 * part worth testing exhaustively, and it must not need SQLite to do it. The
 * repository supplies candidates; this decides.
 *
 * The browser never participates in this. It sends an instant, never a path --
 * `contracts/camera-recordings.ts` deliberately keeps `filename` out of the
 * public shape, and the resolved name travels only over the authenticated
 * signalling channel to the agent (PLAN_CAMERA.md §6.3).
 */
export interface PlaybackCandidate {
  /** Agent DVR's own `AgentFile.Filename`: a bare name, no directory part. */
  readonly filename: string;
  readonly startMs: number;
  readonly durationSeconds: number;
  /**
   * `AgentFile.SizeBytes`, which is 0 for exactly as long as Agent DVR is
   * still writing the file and is set when the recording is finalised. See
   * `isFinalised` below -- this is the whole reason the still-recording case
   * can be decided exactly rather than guessed at from a clock.
   */
  readonly sizeBytes: number;
}

export type PlaybackSelection =
  | {
      readonly ok: true;
      readonly filename: string;
      readonly startMs: number;
      readonly endMs: number;
      readonly durationSeconds: number;
      /** Where to seek within the file so playback starts at the clicked instant. */
      readonly offsetSeconds: number;
    }
  | { readonly ok: false; readonly reason: "no-recording" | "still-recording" };

/**
 * Measured on `.11`'s live index (2026-09-10): of 840 rows for the camera,
 * exactly one had `SizeBytes = 0` -- the file Agent DVR was writing at that
 * moment, whose `DurationSeconds` was also still growing (8, then 18, across
 * two queries seconds apart).
 *
 * That makes this an exact signal rather than a heuristic, which matters: a
 * clock-margin guess would either let a viewer open a file whose size and cues
 * are still changing underneath the demuxer, or refuse recordings that are
 * perfectly complete. It also means `DurationSeconds` must not be trusted for
 * an unfinalised row, which is why nothing below reads it before this check.
 */
function isFinalised(candidate: PlaybackCandidate): boolean {
  return candidate.sizeBytes > 0;
}

/**
 * Coverage is widened by the same rounding margin the timeline uses. Agent
 * DVR truncates `DurationSeconds` to whole seconds, so a segment's real
 * coverage always runs slightly past its stored end; without the widening,
 * tapping the last second of a segment would resolve to "no recording" even
 * though the frame is right there in the file.
 */
function covers(candidate: PlaybackCandidate, instantMs: number): boolean {
  const end = candidate.startMs + candidate.durationSeconds * 1_000 + AGENT_DVR_DURATION_ROUNDING_MARGIN_MS;
  return candidate.startMs <= instantMs && instantMs < end;
}

/**
 * `forwardMs`: when nothing covers the instant, the first segment starting
 * within this long AFTER it is played from its own start instead. The timeline
 * draws a visit as one solid block even though Agent DVR wrote it as short
 * files with gaps of up to VISIT_GROUPING_TOLERANCE_MS between them, so a
 * release anywhere on that block must find the visit's footage -- measured on
 * a real phone 2026-09-26: the flag said "有录像" at 01:05, the row read
 * 00:54–01:10, and the player answered "这一刻没有录像" because 01:05 fell
 * between two files. Default 0 keeps the exact-instant behaviour.
 */
export function selectPlaybackSegment(
  candidates: readonly PlaybackCandidate[],
  instantMs: number,
  forwardMs = 0,
): PlaybackSelection {
  if (!Number.isFinite(instantMs)) throw new Error("invalid playback instant");

  // Latest start wins. Segments should not overlap, but if two ever do, the
  // later one is the one whose content actually corresponds to the instant --
  // and picking deterministically beats picking by query order.
  const covering = candidates
    .filter((candidate) => covers(candidate, instantMs))
    .sort((left, right) => right.startMs - left.startMs);
  const following = candidates
    .filter((candidate) => candidate.startMs > instantMs && candidate.startMs <= instantMs + forwardMs)
    .sort((left, right) => left.startMs - right.startMs);

  const chosen = covering[0] ?? following[0];
  if (!chosen) return { ok: false, reason: "no-recording" };
  if (!isFinalised(chosen)) return { ok: false, reason: "still-recording" };

  const durationMs = chosen.durationSeconds * 1_000;
  const endMs = chosen.startMs + durationMs;
  // Clamped because the widened coverage above deliberately reaches past the
  // stored end: an instant inside the rounding margin is real, but seeking
  // past the last frame is not.
  const offsetMs = Math.min(Math.max(instantMs - chosen.startMs, 0), durationMs);

  return {
    ok: true,
    filename: chosen.filename,
    startMs: chosen.startMs,
    endMs,
    durationSeconds: chosen.durationSeconds,
    offsetSeconds: offsetMs / 1_000,
  };
}
