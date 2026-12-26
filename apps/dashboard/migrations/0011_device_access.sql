-- Camera/opera access control (PLAN_CAMERA.md §7.3): one credential, one
-- check point, and exactly one root of trust -- the password.
--
-- The shape is forced by a constraint that has no workaround: the elderly
-- viewer's device cannot be asked to type anything, AND the user is away from
-- home and cannot touch that device either. So the device never authenticates.
-- It registers itself silently, and the user approves it remotely from a
-- session that did type the password.
--
-- device_sessions / pairing_codes / rate_limits already exist from
-- 0001_initial.sql: the dashboard used to be paired, then was deliberately
-- made public-read and the CODE was deleted while the TABLES stayed. This
-- migration reuses device_sessions (its token_hash UNIQUE + partial active
-- index are exactly right) and adds only what §7.3 needs on top.
--
-- pairing_codes is deliberately left alone and will stay unused: a pairing
-- code has to be typed on the device being paired, which is the one thing
-- that device can never do. Dropping the table is a separate cleanup; leaving
-- an unused table is harmless, silently reviving a dead auth path is not.

-- The pending-approval list. This is the one surface in the design that an
-- outsider can write to (anyone can open the public dashboard). It is NOT
-- filtered by egress IP: that was tried and overruled (see the endorsement
-- column below and 0012). What contains a flood is the few-minute window, the
-- deduplication, a cap that reports what it hid, and a human looking at the
-- list right after asking one person to open one page. Nothing here grants
-- anything -- the grant is the click the user makes, and its force comes from
-- the password.
--
-- device_id is the PRIMARY KEY, not an autoincrement row id: a device that
-- reloads the page must refresh its existing row rather than add another,
-- otherwise one reload lets a single device fill the list and push the entry
-- that actually needs approving off the user's screen.
-- approved_at/revoked_at live HERE, on the registration, rather than being
-- inferred from the existence of a credential row. That is forced by how
-- approval actually has to work: the user clicks approve in THEIR browser,
-- and no response to that click can write a cookie onto the elderly viewer's
-- device. So approval can only mark a decision, and the approved device
-- exchanges its own device_id for a credential on its next request.
--
-- That makes device_id a bearer claim for its own approval, which is
-- acceptable only because it is a 122-bit random UUID: an attacker cannot
-- guess someone else's, and their own is worth exactly one line in a list
-- that a human then looks at. It is deliberately NOT a bearer claim for
-- access -- exchanging it yields nothing until the user has approved it.
CREATE TABLE IF NOT EXISTS device_registrations (
  device_id TEXT PRIMARY KEY,
  registered_at TEXT NOT NULL,
  -- Coarse label only ("平板 · Safari"), never the raw User-Agent. This list
  -- is attacker-writable and is rendered to the user, so the registering
  -- party must not get to choose what appears on that screen.
  user_agent_label TEXT NOT NULL,
  -- What the egress comparison said at registration time: 'home-network',
  -- 'elsewhere', or 'unknown'. An ENDORSEMENT displayed to the user, never a
  -- gate -- home broadband addresses move (PPPoE redials, lease renewals),
  -- and a pinned address that stops matching would refuse the elderly
  -- viewer's device, leave it on 等待授权 forever, and keep it out of the very
  -- list the only person who could fix it is looking at. 'unknown' is the
  -- normal state until something actually observes home's current address.
  endorsement TEXT NOT NULL DEFAULT 'unknown',
  approved_at TEXT,
  -- Revocation is recorded here as well as on the credentials, so that a
  -- revoked device which re-registers can be shown to the user as previously
  -- revoked instead of returning as a pristine new entry it would be easy to
  -- wave through.
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS device_registrations_recent ON device_registrations(registered_at DESC);

-- How this credential came to exist. Not decoration: the approval UI must be
-- visible ONLY to a session that typed the password. If an approved elderly
-- device could see the pending list, any approved device could approve the
-- next one, and the password would stop being the root of trust.
--
-- 'password'  -- the user logged in on their own device
-- 'approval'  -- the user approved this device remotely from such a session
--
-- Existing rows cannot exist in practice (the pairing code path was deleted
-- long before this migration), but the DEFAULT has to name something, and
-- 'password' is the conservative choice: it would grant more, so it must
-- never be reachable by accident -- which is why register/approve below
-- always writes the column explicitly rather than relying on the default.
ALTER TABLE device_sessions ADD COLUMN issued_via TEXT NOT NULL DEFAULT 'password';

-- Which registration a credential was issued for. NULL for password sessions
-- (the user's own device never registers -- it logs in). Deliberately NOT a
-- foreign key onto device_registrations: revoking a device must not be
-- blocked by, or cascade into, the registration row, and a device that
-- re-registers after revocation gets a fresh row while the revoked
-- credential must stay on record as revoked.
ALTER TABLE device_sessions ADD COLUMN device_id TEXT;

CREATE INDEX IF NOT EXISTS device_sessions_by_device ON device_sessions(device_id) WHERE device_id IS NOT NULL;
