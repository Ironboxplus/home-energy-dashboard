-- Home's public egress address, OBSERVED rather than configured
-- (PLAN_CAMERA.md §7.3).
--
-- 0011 shipped an `endorsement` column with nothing to fill it, because the
-- original design pinned home's address in configuration and the user
-- overruled it: "谁家 IP 是静态的？". They were right twice over -- a pinned
-- value silently stops matching after a PPPoE redial, and the implementation
-- refused every registration while it was unset, which would have stranded the
-- elderly viewer's device on 等待授权 with the one person who could fix it in
-- another city.
--
-- The observer is the narrative ingest job at home. It already posts to the
-- public origin (deploy/camera-vlm: -DashboardBaseUrl is https://home.rnarket.com,
-- and the dashboard container binds 127.0.0.1 so that origin is the only way
-- in), so the address the reverse proxy sees on those requests IS home's
-- current public egress. It is already authenticated by a machine credential,
-- so this costs no new endpoint and no new secret.
--
-- Threat note, since it is not obvious: whoever holds the ingest token can
-- steer this value to an address of their choosing and make their own device
-- read as 「这台设备来自家里的网络」 on the approval screen. That is why the
-- endorsement is only ever a hint. It never grants -- the grant is the user's
-- click, backed by the password -- so an ingest-token compromise buys a
-- misleading line of text, not access.
CREATE TABLE IF NOT EXISTS home_egress_observations (
  -- Exactly one row, ever. Only the latest observation is meaningful and a
  -- history of where the household's traffic came from is not something worth
  -- keeping around.
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- HMAC-SHA256(session secret, address), never the address itself: equality
  -- is the only question ever asked of this value, so the plaintext is not
  -- needed, and a home's public IP is an identifier that does not need to sit
  -- in backups. Same keyed hash as device_sessions.token_hash and
  -- rate_limits.subject_hash, so rotating the session secret invalidates this
  -- alongside every credential -- which is correct: after a rotation nothing
  -- here can be compared against anything, and the endorsement falls back to
  -- 'unknown', which is the honest answer.
  egress_fingerprint TEXT NOT NULL,
  -- Endorsements expire (domain/device-authorization.ts,
  -- HOME_EGRESS_OBSERVATION_MAX_AGE_MS). Without this, a carrier that moves
  -- home to a new address and hands the old one to a different customer would
  -- have the dashboard vouching for a stranger, which is worse than saying
  -- nothing at all.
  observed_at TEXT NOT NULL
);
