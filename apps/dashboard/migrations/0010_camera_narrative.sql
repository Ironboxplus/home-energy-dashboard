-- Camera narrative pipeline (PLAN_CAMERA.md §5.6/§5.7): VLM-generated
-- descriptions of what the camera saw. The inference itself runs on `.11`
-- (where the model and the recordings both live); this dashboard never runs
-- inference, it only stores and serves the result over the authenticated
-- ingest routes (server/services/camera-narrative-ingest.ts).
--
-- Two disciplines carried over from every other numeric domain in this app:
-- a model's non-answer is stored as NULL, never as an invented string or a
-- confidence of 0 (§5.6); and camera_daily_narrative.status distinguishes
-- "the pipeline ran and genuinely found nothing" from "the pipeline itself
-- did not run" -- these two must never look the same on screen (§5.7: "把
-- 故障说成平安是这个功能最危险的失效模式").

CREATE TABLE IF NOT EXISTS camera_event_narrative (
  id INTEGER PRIMARY KEY,
  object_id INTEGER NOT NULL,
  event_start TEXT NOT NULL,
  event_end TEXT NOT NULL,
  summary TEXT,
  confidence REAL,
  -- Bare filename, never a `.11` filesystem path -- same boundary rule
  -- agent-dvr-recording-repository.ts already applies to `Filename`: the
  -- dashboard's network-facing contract never exposes disk layout. Nullable
  -- because the model can produce a summary from a frame that (for whatever
  -- reason) the batch job failed to persist; a missing thumbnail must not
  -- block storing the sentence it still legitimately has.
  thumbnail_filename TEXT,
  model_version TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  UNIQUE (object_id, event_start)
);

CREATE INDEX IF NOT EXISTS camera_event_narrative_lookup ON camera_event_narrative(object_id, event_start DESC);

-- `summary` is overloaded by design, disambiguated by `status`: for a
-- 'reported' row it is the pipeline's own sentence (model-generated, or a
-- template for the zero-event case -- §5.7 requires a sentence even on a
-- genuinely quiet day); for a 'fault' row it is a system-generated
-- explanation of why the pipeline could not report, never a model output.
-- model_version is therefore required for 'reported' (know which logic
-- produced the sentence, §5.6's "换模型后旧叙事不假装是新模型生成的") and
-- forbidden for 'fault' (the model never ran) -- enforced in
-- contracts/camera-narrative.ts, not just here.
CREATE TABLE IF NOT EXISTS camera_daily_narrative (
  id INTEGER PRIMARY KEY,
  object_id INTEGER NOT NULL,
  date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reported', 'fault')),
  summary TEXT,
  model_version TEXT,
  generated_at TEXT NOT NULL,
  UNIQUE (object_id, date)
);

CREATE INDEX IF NOT EXISTS camera_daily_narrative_lookup ON camera_daily_narrative(object_id, date DESC);
