import "server-only";

import { readFileSync } from "node:fs";
import { z } from "zod";

const baseEnvironmentSchema = z.object({
  DASHBOARD_DB_PATH: z.string().min(1),
  DASHBOARD_MIGRATIONS_DIR: z.string().min(1),
  DASHBOARD_ENTITY_MAP_PATH: z.string().min(1),
  DASHBOARD_PUBLIC_ORIGIN: z.url(),
  DASHBOARD_APK_PATH: z.string().min(1).default("/run/artifacts/home-energy-latest.apk"),
  DASHBOARD_OBSERVABILITY_DB_PATH: z.string().min(1).default("/data/home-energy-observability.db"),
  DASHBOARD_RELEASE_ID: z.string().min(1).max(128).default("development"),
  REALTIME_ENABLED: z.enum(["0", "1"]).default("1"),
  REALTIME_RECONCILE_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
  CLIENT_TELEMETRY_ENABLED: z.enum(["0", "1"]).default("1"),
  // Real merged acceptance runs execute many Playwright specs against one
  // long-lived server process, sharing this in-memory budget across every
  // spec/agent package; the production default stays 120/60s (unchanged),
  // but the ceiling must be raisable per-process for that shared-run case.
  BROWSER_TELEMETRY_WRITE_LIMIT: z.coerce.number().int().min(1).max(100_000).default(120),
  BROWSER_TELEMETRY_WINDOW_SECONDS: z.coerce.number().int().min(1).max(3_600).default(60),
  HA_BASE_URL: z.url().optional(),
  HA_TOKEN: z.string().min(1).optional(),
  HA_TOKEN_FILE: z.string().min(1).optional(),
  HA_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(8_000),
  GRID_TTL_SECONDS: z.coerce.number().int().positive().default(21_600),
  XIAOMI_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  REFRESH_MIN_INTERVAL_SECONDS: z.coerce.number().int().min(10).max(3_600).default(60),
  DASHBOARD_SOLAR_CONFIG_PATH: z.string().min(1).default("config/solar-config.local.json"),
  OPEN_METEO_BASE_URL: z.url().default("https://api.open-meteo.com"),
  OPEN_METEO_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(15_000),
  DASHBOARD_WEATHER_CONFIG_PATH: z.string().min(1).default("/data/weather-config.local.json"),
  WEATHER_ENABLED: z.enum(["0", "1"]).default("1"),
  // Open-Meteo updates roughly hourly; a 3-hour poll is deliberately less
  // dense than that to avoid wasted requests (see PLAN_REFACTOR.MD 5.1).
  SOLAR_FORECAST_REFRESH_INTERVAL_SECONDS: z.coerce.number().int().min(300).max(86_400).default(10_800),
  SOLAR_FORECAST_STALE_AFTER_SECONDS: z.coerce.number().int().min(300).max(172_800).default(21_600),
  // Opera P0's own /opera/lab trial (single hand-picked video, long-poll
  // agent signalling) is retired outright (PLAN_GO2RTC_DATA.md §2.2), along
  // with OPERA_VIDEO_ENABLED's /video page -- both superseded by /opera (the
  // Jellyfin-backed demo, OPERA_JELLYFIN_* below) and MediaDataSession.
  //
  // Coturn use-auth-secret stays server-only. These URLs are intentionally
  // turn: (UDP/TCP) only: the verified Tencent deployment has no TLS/DTLS.
  // OPERA_TURN_SECRET_FILE/TTL survive lab's retirement: camera-ice.ts
  // reuses this same shared Coturn secret for the camera media path (its own
  // CAMERA_TURN_URLS is the only opera-lab-specific half that went away).
  OPERA_TURN_SECRET_FILE: z.string().default(""),
  OPERA_TURN_TTL_SECONDS: z.coerce.number().int().min(300).max(600).default(600),
  // Jellyfin (戏曲 demo, PLAN_GO2RTC_DATA.md §2.5). Video bytes, posters and
  // trickplay tiles never touch this server or Jellyfin's own network path --
  // they cross go2rtc's DataChannel the same way camera recordings do
  // (server/opera/jellyfin-client.ts only ever reads Jellyfin's metadata
  // API). `.11` holds no Jellyfin key at all; the key below is this
  // dashboard's own, read from a mounted file like every other secret here.
  OPERA_JELLYFIN_URL: z.url().optional(),
  OPERA_JELLYFIN_API_KEY_FILE: z.string().min(1).optional(),
  OPERA_JELLYFIN_USER_ID: z.string().min(1).optional(),
  // The library root AS JELLYFIN'S OWN HOST SEES IT (`.11`, `D:\opera`) --
  // used only to turn an item's absolute `Path` into the relative key/path
  // pair a data-session scope entry carries (never forwarded to the browser).
  OPERA_JELLYFIN_LIBRARY_ROOT: z.string().min(1).optional(),
  OPERA_JELLYFIN_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(30_000),
  // Agent DVR (camera recording/snapshot backend, `.11` LAN only). Its
  // "Protect API" flag gates command.cgi/grab.jpg behind HTTP Basic auth
  // using a local Agent DVR user account -- see deploy/agent-dvr-config for
  // how that account and the config fixes were applied. The credentials
  // file path follows the HA_TOKEN_FILE pattern: never the raw value in env.
  AGENT_DVR_BASE_URL: z.url().optional(),
  AGENT_DVR_CREDENTIALS_FILE: z.string().min(1).optional(),
  AGENT_DVR_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(8_000),
  // A 2,000-row index page over the FRP visitor is much larger than a snapshot.
  AGENT_DVR_EVENTS_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(30_000),
  // Filesystem path to Agent DVR's OWN `Media\XML\fileDB.db3` (read-only,
  // never written to -- PLAN_CAMERA.md §2.3/§5.2). The file lives on `.11`
  // (Windows); this dashboard runs on `.88` (Linux/Docker), so populating
  // this path requires a deployment-side network mount or sync step that is
  // NOT part of this variable's own concern -- see
  // server/db/repositories/agent-dvr-recording-repository.ts's module doc.
  AGENT_DVR_FILEDB_PATH: z.string().min(1).optional(),
  // Shared secret the VLM batch job on `.11` presents (Authorization: Bearer)
  // when it pushes narrative rows to this dashboard -- the file-path-not-value
  // pattern again (see readHomeAssistantToken/readAgentDvrCredentials above).
  // This is the only inbound machine-to-machine write in the app; every other
  // integration here is this dashboard pulling from somewhere else.
  CAMERA_NARRATIVE_INGEST_TOKEN_FILE: z.string().min(1).optional(),
  // How recent a yellow mark must be to raise a toast (PLAN_CAM_YOLO.md §5.2).
  // Ten minutes in production; a local acceptance run widens it so a mark inside
  // a real recorded visit earlier in the day can be tapped (the camera records
  // on motion only, so nothing is recorded in the last ten minutes most of the time).
  CAMERA_DETECTION_FRESH_WINDOW_SECONDS: z.coerce.number().int().min(60).max(604_800).default(600),
  // Camera/opera access control (PLAN_CAMERA.md §7.3). All three follow the
  // HA_TOKEN_FILE pattern -- a path, never the value -- because this process
  // writes its own environment into diagnostics and the SSH tooling in this
  // repo persists every command line it runs.
  //
  // The secret keys the HMAC that device_sessions.token_hash is stored under.
  // Changing it invalidates every issued credential at once, which for the
  // elderly viewer's device means silent lockout until the user approves it
  // again remotely -- so it is deployment configuration, not something to
  // regenerate casually.
  DASHBOARD_SESSION_SECRET_FILE: z.string().min(1).optional(),
  // The one root of trust. There is no username: there is exactly one person
  // who types this.
  DASHBOARD_CAMERA_PASSWORD_FILE: z.string().min(1).optional(),
  // Home's egress address is deliberately NOT configured here. It is a home
  // broadband address: PPPoE redials, lease renewals and carrier changes move
  // it, and a pinned value that stops matching would refuse the elderly
  // viewer's device, strand it on 等待授权, and keep it out of the very list
  // the only person who could fix it is looking at, from another city. The
  // comparison is an endorsement shown to the user (§7.3), computed from an
  // observed address when one exists -- see services/device-access.ts.
  // WHEP signalling upstreams on `.11`, reached from this server over the
  // existing overlay -- never by the browser (PLAN_CAMERA.md §7.2). Both bind
  // loopback/LAN only and are unreachable from the internet; relaying a few KB
  // of SDP through this origin is what removes the mixed-content wall without
  // a public DNS name, a certificate, or a TLS sidecar.
  //
  // Both rungs are go2rtc's own WHEP endpoint (`/api/webrtc?src=...`) as of
  // PLAN_GO2RTC.md §7.1① -- rung 0 is the passthrough/quality-tier streams
  // (QUALITY_TO_STREAM, domain/camera/go2rtc-quality-streams.ts, imported by
  // the signal route), rung 1 is go2rtc's nvenc stream
  // (apps/go2rtc/internal/nvenc), replacing camd's now-retired standalone
  // WHEP endpoint. Which one the browser asks for is decided by
  // domain/camera/rung-selection.ts, not here.
  CAMERA_SIGNAL_RUNG0_URL: z.url().optional(),
  CAMERA_SIGNAL_RUNG1_URL: z.url().optional(),
  // 20s, not 8s: go2rtc answers an offer for an NVENC tier only after it has
  // opened a fresh encoder for that viewer, and the encoder needs the
  // camera's next keyframe (one every ~4s). Measured through the production
  // path on 2026-09-28: 3.4-7s typical, 9s tail -- an 8s budget turned the
  // tail into "摄像头服务拒绝了这次连接（502）" while go2rtc went on to answer
  // successfully to nobody.
  CAMERA_SIGNAL_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(20_000),
  // TURN for the camera media path (PLAN_CAMERA_MEDIA.md §4 S1). Reuses
  // opera's Coturn REST secret (OPERA_TURN_SECRET_FILE) and TTL
  // (OPERA_TURN_TTL_SECONDS) wholesale -- it is the same shared server (§2.6),
  // just a "cam"-prefixed username so Coturn's own logs can tell the two
  // workloads apart. Comma-separated, and turn: (UDP/TCP) only: the verified
  // Tencent deployment is `no-tls no-dtls`, so a turns: entry can never work
  // there and server/services/camera-ice.ts rejects it outright rather than
  // silently dropping it. Empty (the default) means no TURN for the camera
  // path -- direct/relay-less connectivity keeps working, only off-network
  // viewing over a relay does not.
  CAMERA_TURN_URLS: z.string().default(""),
});

export type ServerEnvironment = z.infer<typeof baseEnvironmentSchema>;

export function getServerEnvironment(input: NodeJS.ProcessEnv = process.env): ServerEnvironment {
  return baseEnvironmentSchema.parse(input);
}

/**
 * The full set of env var names this process reads, straight from the schema
 * object rather than hand-listed -- a hand-maintained copy of this list would
 * be exactly the self-referential trap deploy-env-surface-completeness.
 * test.ts exists to avoid (a list that only agrees with itself, not with
 * `server/env.ts`'s own definition, is worthless the moment one of them
 * changes without the other). `Object.keys` on a Zod object schema's `shape`
 * returns its field names in declaration order; order is not relied on here,
 * only membership.
 */
export const SERVER_ENVIRONMENT_KEYS: readonly string[] = Object.keys(baseEnvironmentSchema.shape);

export function readHomeAssistantToken(environment: ServerEnvironment): string {
  const token = environment.HA_TOKEN_FILE
    ? readFileSync(environment.HA_TOKEN_FILE, "utf8").trim()
    : environment.HA_TOKEN?.trim();
  if (!token || !environment.HA_BASE_URL) {
    throw new Error("Home Assistant credentials are not configured; set HA_BASE_URL plus the read-only HA_TOKEN_FILE");
  }
  return token;
}

export interface AgentDvrCredentials {
  readonly username: string;
  readonly password: string;
}

/**
 * Reads the {username, password} pair Agent DVR's "Protect API" flag checks
 * over HTTP Basic auth. The file itself is never committed (see
 * apps/dashboard/.local-secrets/ in .gitignore) and its contents must never
 * be logged -- only ever pass it around as this parsed object, not strings.
 */
export function readAgentDvrCredentials(environment: ServerEnvironment): AgentDvrCredentials {
  if (!environment.AGENT_DVR_BASE_URL || !environment.AGENT_DVR_CREDENTIALS_FILE) {
    throw new Error("Agent DVR is not configured; set AGENT_DVR_BASE_URL plus the read-only AGENT_DVR_CREDENTIALS_FILE");
  }
  const raw = readFileSync(environment.AGENT_DVR_CREDENTIALS_FILE, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Record<string, unknown>).username !== "string" ||
    typeof (parsed as Record<string, unknown>).password !== "string"
  ) {
    throw new Error("AGENT_DVR_CREDENTIALS_FILE must contain a JSON object with string username and password fields");
  }
  const { username, password } = parsed as { username: string; password: string };
  if (!username || !password) {
    throw new Error("AGENT_DVR_CREDENTIALS_FILE username/password must be non-empty");
  }
  return { username, password };
}

/**
 * Reads the shared secret that authenticates the camera narrative ingest
 * routes (POST /api/v1/camera/narrative/*). Returns null (not a thrown
 * error) when unconfigured, so the routes can render a clean 503 the same
 * way they do for AGENT_DVR_BASE_URL rather than crashing -- an unconfigured
 * ingest token is a deployment-not-finished state, not a bug.
 */
export function readCameraNarrativeIngestToken(environment: ServerEnvironment): string | null {
  if (!environment.CAMERA_NARRATIVE_INGEST_TOKEN_FILE) return null;
  const token = readFileSync(environment.CAMERA_NARRATIVE_INGEST_TOKEN_FILE, "utf8").trim();
  return token.length > 0 ? token : null;
}

/**
 * Reads the HMAC key that device_sessions.token_hash is stored under
 * (PLAN_CAMERA.md §7.3). Null when unconfigured, which the access guard
 * treats as "refuse everyone" rather than "let everyone in" -- an
 * unconfigured credential store must not be an open door.
 */
export function readDashboardSessionSecret(environment: ServerEnvironment): string | null {
  if (!environment.DASHBOARD_SESSION_SECRET_FILE) return null;
  const secret = readFileSync(environment.DASHBOARD_SESSION_SECRET_FILE, "utf8").trim();
  return secret.length > 0 ? secret : null;
}

/**
 * Reads the single root credential. Never logged, never echoed, never
 * compared with anything but crypto.timingSafeEqual: unlike the 256-bit
 * session tokens (which are looked up by HMAC through a unique index and so
 * have nothing to time), this one is human-chosen and therefore low-entropy
 * enough for a comparison's duration to leak its prefix.
 */
export function readCameraPassword(environment: ServerEnvironment): string | null {
  if (!environment.DASHBOARD_CAMERA_PASSWORD_FILE) return null;
  const password = readFileSync(environment.DASHBOARD_CAMERA_PASSWORD_FILE, "utf8").trim();
  return password.length > 0 ? password : null;
}
