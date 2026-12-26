import { z } from "zod";

/**
 * Public contract for the camera recording timeline (PLAN_CAMERA.md §5,
 * stage 2 -- the foundation both the narrative pipeline and playback build
 * on). `filename` is deliberately NOT part of this public shape: it's Agent
 * DVR's own on-disk path, and the browser never needs it -- playback
 * (§6.3/④c) resolves a clicked timestamp to a file server-side. Timestamps
 * are ISO 8601 strings, matching every other public contract in this repo
 * (contracts/events.ts, contracts/dashboard.ts), not raw millisecond epochs.
 */
export const cameraRecordingSegmentSchema = z.object({
  start: z.string().datetime(),
  end: z.string().datetime(),
  contains_alert: z.boolean(),
  contains_ai_alert: z.boolean(),
}).strict();
export type CameraRecordingSegment = z.infer<typeof cameraRecordingSegmentSchema>;

/**
 * A stretch of the requested range with NO recording at all. This is the
 * one field this whole feature exists to compute correctly (PLAN_CAMERA.md
 * §2.3): a UI that only ever renders `segments` cannot tell "nothing
 * happened here" apart from "we never asked" -- `gaps` makes the absence
 * explicit and renderable.
 */
export const cameraRecordingGapSchema = z.object({
  start: z.string().datetime(),
  end: z.string().datetime(),
}).strict();
export type CameraRecordingGap = z.infer<typeof cameraRecordingGapSchema>;

export const cameraRecordingTimelineSchema = z.object({
  object_id: z.number().int().positive(),
  range: z.object({ start: z.string().datetime(), end: z.string().datetime() }).strict(),
  segments: z.array(cameraRecordingSegmentSchema),
  gaps: z.array(cameraRecordingGapSchema),
  /**
   * Start of the OLDEST row the index still holds for this device, across all
   * time -- not just the queried range -- or null when it holds none at all.
   *
   * Without it a `gap` is ambiguous in a way no consumer can resolve: Agent
   * DVR's storage GC deletes old recordings (PLAN_CAMERA.md §2.9), so an empty
   * stretch from three months ago is "已经删了", not "没人来", and a UI given
   * only `gaps` has to render the two identically. This is the field that lets
   * domain/camera/timeline-coverage.ts answer "unknown" instead.
   *
   * Required and nullable rather than optional, on purpose. There is exactly
   * one producer (services/camera-recording-timeline.ts) and it validates its
   * own output, so requiring the key forces it to reach a conclusion every
   * time; `optional` would let it quietly omit the answer, which is the same
   * silence the field exists to remove. `null` is itself a conclusion -- an
   * index with no rows at all covers nothing, so everything is unknown.
   *
   * What it does NOT promise: that the index is complete from this instant
   * onwards. It is the oldest surviving row and nothing more. Whether Agent
   * DVR's GC deletes AgentFile rows or only the files on disk is untested (it
   * has never run -- <StorageRunGC> is false today, §2.9, which is also why
   * this value is trivially correct right now and why the field has to exist
   * before stage 0 turns GC on: afterwards the history needed to reconstruct
   * it is gone for good).
   */
  indexed_from: z.string().datetime().nullable(),
}).strict();
export type CameraRecordingTimeline = z.infer<typeof cameraRecordingTimelineSchema>;

/** Compact month availability in the household's UTC+8 calendar. */
export const cameraRecordingDaysSchema = z.object({
  object_id: z.number().int().positive(),
  dates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
}).strict();

export const cameraRecordingQuerySchema = z.object({
  object_id: z.coerce.number().int().positive().default(2), // 2 is the camera; PLAN_CAMERA.md §2.2 (oid=1 is the mic-only device)
  start: z.string().datetime(),
  end: z.string().datetime(),
}).strict();
export type CameraRecordingQuery = z.infer<typeof cameraRecordingQuerySchema>;
