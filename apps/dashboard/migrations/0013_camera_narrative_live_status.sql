-- PLAN_LIVE_NARRATION.md §2.8/§3.1: the live narrator's own heartbeat, one row
-- per object_id, upserted every ~10s while `.11` is describing recordings as
-- they finish. Unlike camera_event_narrative/camera_daily_narrative
-- (0010_camera_narrative.sql), this table is NOT durable history -- it holds
-- only the latest heartbeat, because a stale one is misleading rather than
-- merely outdated (the route's `online` check reads `received_at` for exactly
-- that reason).
--
-- `payload` is the already-validated JSON body (contracts/camera-narrative.ts's
-- cameraNarrativeLiveStatusSchema), stored whole rather than column-per-field:
-- nothing here is queried by its own field, only read back wholesale for the
-- browser's own poll, so a second, parallel column schema would buy nothing.
CREATE TABLE IF NOT EXISTS camera_narrative_live_status (
  object_id INTEGER PRIMARY KEY,
  payload TEXT NOT NULL,
  received_at TEXT NOT NULL
);
