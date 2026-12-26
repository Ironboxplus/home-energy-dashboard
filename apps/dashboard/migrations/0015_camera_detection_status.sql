-- PLAN_CAM_YOLO.md follow-up: the YOLO marker's own heartbeat, one row per
-- object_id, upserted on every state change and at least every ~30 s by
-- deploy/camera-yolo/yolo_marker.py. Same shape and the same reasoning as
-- 0013_camera_narrative_live_status.sql: only the latest heartbeat is kept,
-- because a stale one is misleading, and `received_at` is this server's own
-- clock (the route's `online` check reads it, never the payload's).
--
-- `payload` is the already-validated JSON body (contracts/camera-detections.ts's
-- cameraDetectionStatusSchema), stored whole.
CREATE TABLE IF NOT EXISTS camera_detection_status (
  object_id INTEGER PRIMARY KEY,
  payload TEXT NOT NULL,
  received_at TEXT NOT NULL
);
