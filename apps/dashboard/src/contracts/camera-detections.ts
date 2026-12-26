import { z } from "zod";

// PLAN_CAM_YOLO.md §5.1. Only people are marked: the household car and
// motorcycle are always in the yard, so there is no vehicle pattern at all.
export const cameraDetectionPatternSchema = z.enum(["person", "person_linger", "person_night"]);
export type CameraDetectionPattern = z.infer<typeof cameraDetectionPatternSchema>;

const MAX_MARKS_PER_DAY = 5_000;

/** `person_linger` means at least this long (deploy/camera-yolo `MarkConfig.linger_s`). */
export const LINGER_MIN_MS = 60_000;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const SHANGHAI_OFFSET_MS = 8 * HOUR_MS;

/**
 * Whether [startMs, endMs] touches the Shanghai night [22:00, 06:00), across
 * midnight. Same rule as `overlaps_night` in deploy/camera-yolo/yolo_core.py:
 * the start is before the morning end, the end is at or after the evening start.
 * Shanghai has no daylight saving, so a fixed +8 h offset is exact.
 */
export function overlapsShanghaiNight(startMs: number, endMs: number): boolean {
  const start = startMs + SHANGHAI_OFFSET_MS;
  const end = endMs + SHANGHAI_OFFSET_MS;
  // The night that begins on local day k (k * DAY_MS) at 22:00 ends on day k+1 at 06:00.
  for (let k = Math.floor(start / DAY_MS) - 1; k * DAY_MS <= end; k += 1) {
    const from = k * DAY_MS + 22 * HOUR_MS;
    const to = (k + 1) * DAY_MS + 6 * HOUR_MS;
    if (start < to && end >= from) return true;
  }
  return false;
}

/** One mark as `.11` writes it. `frame_filename` is ingest-only: the public read shape below drops it. */
export const cameraDetectionMarkIngestSchema = z.object({
  start: z.string().datetime(),
  end: z.string().datetime(),
  instant: z.string().datetime(),
  patterns: z.array(cameraDetectionPatternSchema).min(1).max(3),
  reason: z.string().min(1).max(80),
  confidence: z.number().min(0).max(1),
  frame_filename: z.string().min(1).max(200).regex(/^[A-Za-z0-9._-]+$/, "bare file name only"),
}).strict().superRefine((mark, ctx) => {
  const start = Date.parse(mark.start);
  const end = Date.parse(mark.end);
  const instant = Date.parse(mark.instant);
  if (end < start) ctx.addIssue({ code: "custom", message: "end before start", path: ["end"] });
  if (instant < start || instant > end) ctx.addIssue({ code: "custom", message: "instant outside [start, end]", path: ["instant"] });
  if (!mark.patterns.includes("person")) ctx.addIssue({ code: "custom", message: "every mark carries the person pattern", path: ["patterns"] });
  if (new Set(mark.patterns).size !== mark.patterns.length) ctx.addIssue({ code: "custom", message: "duplicate pattern", path: ["patterns"] });
  // The patterns must be true of the episode, not just well-formed: a wrong label is refused, never stored.
  if (mark.patterns.includes("person_linger") && end - start < LINGER_MIN_MS) ctx.addIssue({ code: "custom", message: "person_linger needs at least 60 s", path: ["patterns"] });
  if (mark.patterns.includes("person_night") && !overlapsShanghaiNight(start, end)) ctx.addIssue({ code: "custom", message: "person_night needs the episode to overlap 22:00-06:00 Shanghai", path: ["patterns"] });
});
export type CameraDetectionMarkIngest = z.infer<typeof cameraDetectionMarkIngestSchema>;

/** PUT /api/v1/camera/detections: replaces every mark that STARTS inside [day_start, day_end). */
export const cameraDetectionDayIngestSchema = z.object({
  object_id: z.number().int().positive(),
  day_start: z.string().datetime(),
  day_end: z.string().datetime(),
  model_version: z.string().min(1).max(120),
  marks: z.array(cameraDetectionMarkIngestSchema).max(MAX_MARKS_PER_DAY),
}).strict().superRefine((body, ctx) => {
  const from = Date.parse(body.day_start);
  const to = Date.parse(body.day_end);
  if (to <= from) ctx.addIssue({ code: "custom", message: "empty day window", path: ["day_end"] });
  // A mark outside the window would be written but never replaced by the next
  // PUT for its own day, so it is refused rather than left to accumulate.
  const seen = new Set<string>();
  body.marks.forEach((mark, index) => {
    const start = Date.parse(mark.start);
    if (start < from || start >= to) ctx.addIssue({ code: "custom", message: "mark starts outside the day window", path: ["marks", index, "start"] });
    if (seen.has(mark.start)) ctx.addIssue({ code: "custom", message: "two marks start at the same instant", path: ["marks", index, "start"] });
    seen.add(mark.start);
  });
});
export type CameraDetectionDayIngest = z.infer<typeof cameraDetectionDayIngestSchema>;

/** What the browser reads: no file name, ever. */
export const cameraDetectionMarkSchema = z.object({
  start: z.string().datetime(),
  end: z.string().datetime(),
  instant: z.string().datetime(),
  patterns: z.array(cameraDetectionPatternSchema),
  reason: z.string().min(1).max(80),
  confidence: z.number().min(0).max(1),
}).strict();
export type CameraDetectionMark = z.infer<typeof cameraDetectionMarkSchema>;

export const cameraDetectionMarkListSchema = z.array(cameraDetectionMarkSchema);

export const cameraDetectionQuerySchema = z.object({
  object_id: z.coerce.number().int().positive().default(2),
  start: z.string().datetime(),
  end: z.string().datetime(),
}).strict();

export const cameraDetectionStreamSnapshotSchema = z.object({
  marks: cameraDetectionMarkListSchema,
}).strict();
export type CameraDetectionStreamSnapshot = z.infer<typeof cameraDetectionStreamSnapshotSchema>;

/**
 * The YOLO marker's heartbeat (PUT/POST /api/v1/camera/detections/status).
 * Small on purpose: never a file path, a token or a host name, only what the
 * badge says. `paused_reason` is the human sentence (e.g. "直播优先").
 */
export const cameraDetectionStatusSchema = z.object({
  object_id: z.number().int().positive(),
  updated_at: z.string().datetime(),
  state: z.enum(["running", "paused", "idle"]),
  paused_reason: z.string().min(1).max(40).regex(/^[^/\\:]+$/, "a reason, not a path").nullable(),
  mode: z.enum(["head", "backlog"]),
  // oldest_instant: the oldest recording instant the catch-up has reached so far (null before the first segment).
  backlog: z.object({
    oldest_instant: z.string().datetime().nullable(),
    remaining: z.number().int().nonnegative().max(10_000_000),
  }).strict(),
  fps: z.number().nonnegative().max(120),
  // Video seconds processed per second of work, over the last few segments; null before the first one.
  realtime_x: z.number().nonnegative().max(1_000).nullable(),
}).strict().superRefine((status, ctx) => {
  if ((status.state === "paused") !== (status.paused_reason !== null)) {
    ctx.addIssue({ code: "custom", message: "paused_reason is set exactly when paused", path: ["paused_reason"] });
  }
});
export type CameraDetectionStatus = z.infer<typeof cameraDetectionStatusSchema>;

export const cameraDetectionStatusIngestSchema = cameraDetectionStatusSchema;

export const cameraDetectionStatusReadSchema = z.object({
  status: cameraDetectionStatusSchema.nullable(),
  online: z.boolean(),
}).strict();
export type CameraDetectionStatusRead = z.infer<typeof cameraDetectionStatusReadSchema>;

/** Same rule as the narrator's heartbeat: online is OUR clock's statement, not the payload's. */
export const DETECTION_STATUS_ONLINE_MAX_AGE_MS = 45_000;
