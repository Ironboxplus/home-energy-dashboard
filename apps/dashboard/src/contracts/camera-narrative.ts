import { z } from "zod";

// PLAN_CAMERA.md §5.6: "模型没给出结论时存 null，不存空字符串也不编一句" -- both
// summary and confidence are nullable on the wire because the VLM batch job
// genuinely sometimes has nothing to say (a corrupt frame, a model that
// declined to answer), and that must never be forced into an invented value.
export const cameraEventNarrativeSchema = z.object({
  object_id: z.number().int().positive(),
  event_start: z.string().datetime(),
  event_end: z.string().datetime(),
  summary: z.string().min(1).nullable(),
  confidence: z.number().min(0).max(1).nullable(),
  // Bare filename (e.g. "2_2026-09-08_01-00-00_000_kf_001.jpg"), never a
  // `.11` filesystem path -- PLAN_CAMERA.md §5.6's "叙事要能和依据的帧对上，
  // 点进去看得到那几张图" (the sentence must trace back to the frame it
  // describes). Nullable for the same reason confidence is: a summary can
  // exist even when its evidence frame failed to persist.
  thumbnail_filename: z.string().min(1).nullable(),
  model_version: z.string().min(1),
  generated_at: z.string().datetime(),
}).strict();
export type CameraEventNarrative = z.infer<typeof cameraEventNarrativeSchema>;

export const cameraEventNarrativeListSchema = z.array(cameraEventNarrativeSchema);

// The ingest and public-read shapes happen to coincide today (every field on
// the wire is safe to show), but are named separately so a future field that
// must stay ingest-only (e.g. a raw model log) doesn't silently leak through
// reuse of one schema for two different trust boundaries.
export const cameraEventNarrativeIngestSchema = cameraEventNarrativeSchema;

export const cameraEventNarrativeQuerySchema = z.object({
  object_id: z.coerce.number().int().positive().default(2),
  start: z.string().datetime(),
  end: z.string().datetime(),
}).strict();

// PLAN_CAMERA.md §5.7: status is the one field standing between "today was
// quiet" and "the detection/recording pipeline is broken" -- the two must
// never render identically. A 'fault' row's summary is system-generated
// (why the pipeline could not report), never a model output, so it is
// required rather than nullable; model_version is null because the model
// never ran. A 'reported' row is the opposite: model_version is required
// (know which logic produced the sentence, even the zero-event template),
// summary may still be genuinely absent only in the degenerate case of a
// caller writing a reported row with nothing to say, which the ingest route
// does not currently produce but the schema does not need to forbid.
export const cameraDailyNarrativeStatusSchema = z.enum(["reported", "fault"]);

export const cameraDailyNarrativeSchema = z.object({
  object_id: z.number().int().positive(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  status: cameraDailyNarrativeStatusSchema,
  summary: z.string().min(1).nullable(),
  model_version: z.string().min(1).nullable(),
  generated_at: z.string().datetime(),
}).strict().superRefine((value, ctx) => {
  if (value.status === "fault") {
    if (value.summary === null) {
      ctx.addIssue({ code: "custom", message: "a fault row must explain itself -- a silent fault is indistinguishable from a quiet day", path: ["summary"] });
    }
    if (value.model_version !== null) {
      ctx.addIssue({ code: "custom", message: "a fault row must not carry a model_version -- the model never ran", path: ["model_version"] });
    }
  } else if (value.model_version === null) {
    ctx.addIssue({ code: "custom", message: "a reported row must record which pipeline version produced it", path: ["model_version"] });
  }
});
export type CameraDailyNarrative = z.infer<typeof cameraDailyNarrativeSchema>;

export const cameraDailyNarrativeIngestSchema = cameraDailyNarrativeSchema;

export const cameraDailyNarrativeQuerySchema = z.object({
  object_id: z.coerce.number().int().positive().default(2),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
}).strict();

// PLAN_LIVE_NARRATION.md §2.8/§3.1: the live narrator's own heartbeat, posted
// every ~10s from `.11` while it is describing recordings as they finish.
// Unlike camera_event_narrative/camera_daily_narrative, this is NOT durable
// history -- one row per object_id, upserted every heartbeat (see the
// migration) -- because it only ever answers "what is happening right now",
// and a stale row is worse than no row (the route's own `online` check on
// `received_at`, not on anything in this payload, is what tells a stale row
// apart from a fresh one).
//
// Never carries a filename or description text (§0.5's privacy rule) -- only
// visit boundaries, which the browser already learns from the recordings
// index and the narrative-events read.
const cameraNarrativeLiveVisitSchema = z.object({
  visit_start: z.string().datetime(),
  visit_end: z.string().datetime(),
}).strict();

export const cameraNarrativeLiveStatusSchema = z.object({
  object_id: z.number().int().positive(),
  updated_at: z.string().datetime(),
  server: z.enum(["ready", "starting", "restarting"]),
  paused: z.enum(["encoding", "memory", "vram"]).nullable(),
  current: cameraNarrativeLiveVisitSchema.extend({ started_at: z.string().datetime() }).strict().nullable(),
  // Capped to match `.11`'s own cap (PLAN_LIVE_NARRATION.md §2.8): a queue
  // that grew past 50 real entries would say more about a backlog than about
  // which specific visits are waiting, and `backlog` already carries that.
  queued: z.array(cameraNarrativeLiveVisitSchema).max(50),
  backlog: z.number().int().nonnegative(),
  // How fast description keeps up with recording: video seconds described
  // per second spent, over `.11`'s last 15 minutes, for the backend
  // (SiliconFlow, or the local GPU fallback) that described the latest
  // chunk. Absent until something has been described since the narrator
  // started.
  speed: z.object({
    backend: z.enum(["cloud", "local"]),
    realtime_x: z.number().nonnegative(),
  }).strict().optional(),
}).strict();
export type CameraNarrativeLiveStatus = z.infer<typeof cameraNarrativeLiveStatusSchema>;

export const cameraNarrativeLiveStatusIngestSchema = cameraNarrativeLiveStatusSchema;

// The live Qwen panel: what each cloud request on `.11` is doing right now
// (live_narrator.RequestFeed). Unlike the heartbeat above this DOES carry
// description text -- the answer as it streams in -- so it is only ever
// served behind requireCameraAccess, the same gate as the narrative-events
// read that already returns the finished sentences. Times are `.11`'s own
// epoch milliseconds; speeds are derived from them, never from this server's
// or the browser's clock.
const epochMs = z.number().int().nonnegative();
export const cameraNarrativeStreamRequestSchema = z.object({
  id: z.number().int().positive(),
  // "daily": the day's roll-up, which the narrator now writes itself (2026-10-07).
  kind: z.enum(["segment", "merge", "daily"]),
  subject_start: z.string().datetime().nullable(),
  frames: z.number().int().nonnegative(),
  state: z.enum(["waiting", "sent", "streaming", "done", "failed"]),
  opened_at: epochMs,
  sent_at: epochMs.nullable(),
  first_token_at: epochMs.nullable(),
  updated_at: epochMs,
  prompt_tokens: z.number().int().nonnegative().nullable(),
  completion_tokens: z.number().int().nonnegative().nullable(),
  text: z.string().max(4_000),
}).strict();
export type CameraNarrativeStreamRequest = z.infer<typeof cameraNarrativeStreamRequestSchema>;

/** A change to one request: its fields now, and its answer as the slice
 * appended at `text_offset` (0 with the whole answer after a resend). */
export const cameraNarrativeStreamChangeSchema = cameraNarrativeStreamRequestSchema.omit({ text: true }).extend({
  text_offset: z.number().int().nonnegative(),
  text: z.string().max(4_000),
}).strict();
export type CameraNarrativeStreamChange = z.infer<typeof cameraNarrativeStreamChangeSchema>;

/** One push from `.11`: only what changed since its last push. */
export const cameraNarrativeStreamIngestSchema = z.object({
  object_id: z.number().int().positive(),
  run_id: z.string().min(1).max(64),
  events: z.array(cameraNarrativeStreamChangeSchema).max(200),
}).strict();
export type CameraNarrativeStreamIngest = z.infer<typeof cameraNarrativeStreamIngestSchema>;

/** The browser's EventSource: one `snapshot` on connect (and whenever `.11`
 * restarts), then `changes` events carrying the same slices `.11` pushed. */
export const cameraNarrativeStreamUpdateSchema = z.object({
  run_id: z.string().min(1).max(64),
  events: z.array(cameraNarrativeStreamChangeSchema),
}).strict();
export type CameraNarrativeStreamUpdate = z.infer<typeof cameraNarrativeStreamUpdateSchema>;

export const cameraNarrativeStreamSnapshotSchema = z.object({
  run_id: z.string().nullable(),
  received_at: z.string().datetime().nullable(),
  requests: z.array(cameraNarrativeStreamRequestSchema),
}).strict();
export type CameraNarrativeStreamSnapshot = z.infer<typeof cameraNarrativeStreamSnapshotSchema>;
