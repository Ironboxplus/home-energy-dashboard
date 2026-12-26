-- PLAN_CAM_YOLO.md §5.1: the yellow marks YOLO on `.11` derives from the
-- recordings (person appeared / lingered / at night). One row per mark; the
-- writer replaces a whole Shanghai day at a time (DELETE the marks starting
-- inside [day_start, day_end), INSERT the new ones, one transaction), so
-- re-running the rules after a threshold change never leaves stale rows.
--
-- `patterns` is a JSON text array of person | person_linger | person_night.
-- `frame_filename` is a bare file name in the thumbnails directory on `.11`;
-- it never leaves the server (the browser gets an opaque `ymark:` data key).
CREATE TABLE IF NOT EXISTS camera_detection_mark (
  object_id INTEGER NOT NULL,
  start TEXT NOT NULL,
  "end" TEXT NOT NULL,
  instant TEXT NOT NULL,
  patterns TEXT NOT NULL,
  reason TEXT NOT NULL,
  confidence REAL NOT NULL,
  frame_filename TEXT NOT NULL,
  model_version TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  UNIQUE (object_id, start)
);

CREATE INDEX IF NOT EXISTS idx_camera_detection_mark_object_start
  ON camera_detection_mark (object_id, start);
