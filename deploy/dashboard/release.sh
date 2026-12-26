#!/usr/bin/env sh
# deploy/dashboard/release.sh
#
# The release procedure from RELEASE.md, as code instead of hand-typed SSH
# commands. This exists because the same failure has recurred five times: a
# gitignored private file exists on the operator's machine, is absent on the
# host, is not in the image, and is invisible to every gate. The most recent
# instance returned HTTP 500 on `/` in production for about two minutes
# while every health check stayed green, because /api/v1/health/ready probes
# the database and collector, not page render (see RELEASE.md).
#
# Usage:
#   release.sh preflight [image-ref]
#       Stage 1 only. Never touches Docker, never mutates anything. This is
#       the one stage designed to run with no Docker daemon present, so it
#       can be exercised by an ordinary test runner against a fixture tree
#       (see tests/integration/release-preflight.test.ts) -- that constraint
#       shaped this script's structure: PREFLIGHT is a self-contained stage
#       with no dependency on any later one.
#   release.sh release <image-ref> <release-id>
#       The full sequence: preflight, backup, deploy, verify, and -- only if
#       verify fails -- roll back the image (never the database).
#
# SECURITY: this script must never print, log, or copy to stdout/stderr the
# contents of the HA token, entity ids, account numbers, GPS coordinates, or
# any household financial figure. The token is checked with `stat`, never
# `cat`/read. `/` and `/api/v1/dashboard` are checked by status code, byte
# count and a structural marker only -- their response bodies are captured
# to a temp file for inspection and are never echoed, then removed. Backing
# up .env.production/entity-map.local.json/solar-config.local.json is a file
# copy (`cp`), not a print -- that is the deliverable, not a violation of
# this rule.
set -eu

# ---------------------------------------------------------------------------
# Overridable paths. Defaults match the real host layout described in
# RELEASE.md and in the task that produced this script; every one of them
# can be overridden by environment variable, which is what makes PREFLIGHT
# testable against a fixture tree instead of the real host.
# ---------------------------------------------------------------------------
COMPOSE_DIR="${COMPOSE_DIR:-/srv/home-energy/dashboard}"
PRIVATE_DIR="${PRIVATE_DIR:-/srv/home-energy/private}"
BACKUP_DIR="${BACKUP_DIR:-/srv/home-energy/backups}"
BACKUP_SCRIPT="${BACKUP_SCRIPT:-$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)/backup-before-release.sh}"
DASHBOARD_URL="${DASHBOARD_URL:-http://127.0.0.1:3010}"

COMPOSE_FILE="${COMPOSE_FILE:-$COMPOSE_DIR/compose.yaml}"
ENV_FILE="${ENV_FILE:-$COMPOSE_DIR/.env}"
ENV_PRODUCTION_FILE="${ENV_PRODUCTION_FILE:-$COMPOSE_DIR/.env.production}"
ENTITY_MAP_FILE="${ENTITY_MAP_FILE:-$PRIVATE_DIR/entity-map.local.json}"
SOLAR_CONFIG_FILE="${SOLAR_CONFIG_FILE:-$PRIVATE_DIR/solar-config.local.json}"
TOKEN_FILE="${TOKEN_FILE:-$PRIVATE_DIR/home_assistant_token}"
# Every remaining file compose.yaml mounts as a Docker secret. Compose refuses
# to start a service whose `secrets: file:` target does not exist, so a missing
# one fails the release during DEPLOY -- after the backup, with the container
# already being replaced. That is precisely the "gitignored private file that
# exists locally and not on the host" failure this whole script was written
# for, so they belong in PREFLIGHT, which mutates nothing.
INGEST_TOKEN_FILE="${INGEST_TOKEN_FILE:-$PRIVATE_DIR/camera_narrative_ingest_token}"
TURN_SECRET_FILE="${TURN_SECRET_FILE:-$PRIVATE_DIR/opera_turn_secret}"
SESSION_SECRET_FILE="${SESSION_SECRET_FILE:-$PRIVATE_DIR/dashboard_session_secret}"
CAMERA_PASSWORD_FILE="${CAMERA_PASSWORD_FILE:-$PRIVATE_DIR/dashboard_camera_password}"

# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------
log() { printf '%s\n' "$*" >&2; }

# set_env_var FILE KEY VALUE -- replaces an existing "KEY=..." line or
# appends a new one. Rewrites through a temp file and an atomic `mv`; never
# echoes the file's contents (ENV_PRODUCTION_FILE holds HA_BASE_URL and
# other operational detail that must not end up in a log).
set_env_var() {
  file=$1
  key=$2
  value=$3
  tmp="$file.tmp.$$"
  if [ -f "$file" ]; then
    grep -v "^${key}=" "$file" > "$tmp" || true
  else
    : > "$tmp"
  fi
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  mv "$tmp" "$file"
}

# ---------------------------------------------------------------------------
# Stage 1: PREFLIGHT
#
# Runs to completion and reports EVERY problem it finds, not just the
# first -- an operator who fixes one missing file and reruns only to hit the
# next one is exactly the loop that cost two minutes of production last
# time. Nothing in this stage mutates any file or talks to Docker.
#
# The six files it checks for existence-and-non-empty are the three private
# files (entity map, solar config, HA token) plus the two Compose env files
# (.env, .env.production); compose.yaml is checked for existence separately,
# since a missing compose.yaml is a different kind of problem (nothing to
# deploy through) rather than a missing config value.
# ---------------------------------------------------------------------------
problems=0

check_exists_nonempty() {
  label=$1
  path=$2
  if [ ! -e "$path" ]; then
    log "PREFLIGHT FAIL: $label is missing: $path"
    problems=$((problems + 1))
  elif [ ! -s "$path" ]; then
    log "PREFLIGHT FAIL: $label is empty: $path"
    problems=$((problems + 1))
  fi
}

check_secret_permissions() {
  label=$1
  path=$2
  [ -e "$path" ] || return 0 # already reported as missing above
  mode=$(stat -c '%a' "$path" 2>/dev/null || stat -f '%Lp' "$path" 2>/dev/null || echo "")
  if [ -z "$mode" ]; then
    log "PREFLIGHT FAIL: could not determine permissions of $label: $path"
    problems=$((problems + 1))
    return 0
  fi
  # Last two octal digits are group and world permission bits, regardless of
  # whether stat printed 3 digits (600) or 4 (0600, with a leading
  # setuid/sticky digit).
  group_world=${mode#"${mode%??}"}
  case "$group_world" in
    00) : ;;
    *)
      log "PREFLIGHT FAIL: $label is group- or world-readable (mode $mode): $path"
      problems=$((problems + 1))
      ;;
  esac
}

# check_mounted_secret LABEL SECRET-NAME PATH
#
# Requires the file only if this host's compose.yaml declares that secret.
# Compose refuses to start a service whose `secrets: file:` target is absent,
# so a mounted-but-missing secret is a hard release failure -- but it fails
# during DEPLOY, after the backup and while the container is being replaced,
# which is the whole class of problem this stage exists to move earlier.
# Deriving the list from compose.yaml rather than hardcoding it here means a
# secret added to or removed from the deployment cannot silently stop being
# checked, and a template-only secret this host does not use cannot block a
# release by demanding a file nothing reads.
check_mounted_secret() {
  label=$1
  secret_name=$2
  path=$3
  [ -e "$COMPOSE_FILE" ] || return 0
  # Matches the top-level `secrets:` block's own definition (`  name:`), which
  # a secret must have to be mountable at all.
  grep -qE "^[[:space:]]+${secret_name}:[[:space:]]*$" "$COMPOSE_FILE" || return 0
  check_exists_nonempty "$label" "$path"
  check_secret_permissions "$label" "$path"
}

preflight() {
  image_ref=${1:-}
  problems=0

  check_exists_nonempty "entity map" "$ENTITY_MAP_FILE"
  check_exists_nonempty "solar config" "$SOLAR_CONFIG_FILE"
  check_exists_nonempty "HA token" "$TOKEN_FILE"
  check_exists_nonempty ".env" "$ENV_FILE"
  check_exists_nonempty ".env.production" "$ENV_PRODUCTION_FILE"
  if [ ! -e "$COMPOSE_FILE" ]; then
    log "PREFLIGHT FAIL: compose.yaml is missing: $COMPOSE_FILE"
    problems=$((problems + 1))
  fi

  check_secret_permissions "HA token" "$TOKEN_FILE"
  # Every other mounted credential, checked only when this host's compose.yaml
  # actually mounts it. The requirement belongs to the compose file, not to a
  # list maintained in here: the committed template carries opera's TURN
  # secret, but this host does not mount it because opera video is not enabled
  # in production, and demanding a file nothing reads would fail every release.
  check_mounted_secret "camera narrative ingest token" camera_narrative_ingest_token "$INGEST_TOKEN_FILE"
  check_mounted_secret "opera TURN secret" opera_turn_secret "$TURN_SECRET_FILE"
  check_mounted_secret "dashboard session secret" dashboard_session_secret "$SESSION_SECRET_FILE"
  check_mounted_secret "camera password" dashboard_camera_password "$CAMERA_PASSWORD_FILE"

  if [ -z "$image_ref" ]; then
    log "PREFLIGHT FAIL: no new image ref supplied"
    problems=$((problems + 1))
  fi

  if [ "$problems" -gt 0 ]; then
    log "PREFLIGHT: $problems problem(s) found, stopping before anything is mutated."
    return 1
  fi
  log "PREFLIGHT: ok."
}

# ---------------------------------------------------------------------------
# Stage 2: BACKUP
# ---------------------------------------------------------------------------
backup() {
  timestamp=$(date -u +%Y%m%dT%H%M%SZ)
  release_dir="$BACKUP_DIR/release-$timestamp"
  mkdir -p "$release_dir"

  log "BACKUP: database, via $BACKUP_SCRIPT"
  "$BACKUP_SCRIPT" 1>&2

  # Record the currently-running image ref BEFORE DEPLOY overwrites it, so
  # rollback never depends on an operator remembering what was live before.
  # Image refs are not secret; this is metadata, not a credential.
  if [ -f "$ENV_FILE" ]; then
    grep '^DASHBOARD_IMAGE=' "$ENV_FILE" > "$release_dir/previous-image-ref" || : > "$release_dir/previous-image-ref"
  else
    : > "$release_dir/previous-image-ref"
  fi

  cp "$ENV_FILE" "$release_dir/env.$timestamp"
  cp "$ENV_PRODUCTION_FILE" "$release_dir/env.production.$timestamp"
  cp "$ENTITY_MAP_FILE" "$release_dir/entity-map.local.json.$timestamp"
  cp "$SOLAR_CONFIG_FILE" "$release_dir/solar-config.local.json.$timestamp"

  log "BACKUP: config snapshot and previous image ref recorded in $release_dir"
  printf '%s\n' "$release_dir"
}

# ---------------------------------------------------------------------------
# Stage 3: DEPLOY
# ---------------------------------------------------------------------------
deploy() {
  image_ref=$1
  release_id=$2

  log "DEPLOY: DASHBOARD_IMAGE -> $ENV_FILE"
  set_env_var "$ENV_FILE" DASHBOARD_IMAGE "$image_ref"

  log "DEPLOY: DASHBOARD_RELEASE_ID -> $ENV_PRODUCTION_FILE"
  set_env_var "$ENV_PRODUCTION_FILE" DASHBOARD_RELEASE_ID "$release_id"

  log "DEPLOY: docker compose up -d --no-deps dashboard"
  docker compose -f "$COMPOSE_FILE" --project-directory "$COMPOSE_DIR" up -d --no-deps dashboard
}

# ---------------------------------------------------------------------------
# Stage 4: VERIFY
#
# Verifying `/` is the entire point of this script -- RELEASE.md records a
# real incident where every health endpoint stayed green while `/` itself
# 500'd, because /api/v1/health/ready probes the database and collector, not
# page render. This does not let `/` degrade into another health-endpoint
# check: it requires 200, a minimum byte count, AND a structural marker only
# a genuinely rendered page carries -- a 500 error page is non-empty too.
# ---------------------------------------------------------------------------
wait_for_healthy() {
  # Defaults give 120s: compose.yaml's own healthcheck needs a 20s
  # start_period plus up to 3 retries at a 30s interval before it will even
  # report "unhealthy", so a shorter default here risked a false VERIFY
  # failure -- and therefore a spurious rollback -- on a container that was
  # merely still inside its own start_period.
  attempts="${HEALTH_WAIT_ATTEMPTS:-60}"
  interval="${HEALTH_WAIT_INTERVAL_SECONDS:-2}"
  i=0
  while [ "$i" -lt "$attempts" ]; do
    container_id=$(docker compose -f "$COMPOSE_FILE" --project-directory "$COMPOSE_DIR" ps -q dashboard)
    if [ -n "$container_id" ]; then
      status=$(docker inspect --format '{{.State.Health.Status}}' "$container_id" 2>/dev/null || echo "")
      if [ "$status" = "healthy" ]; then
        return 0
      fi
    fi
    i=$((i + 1))
    sleep "$interval"
  done
  log "VERIFY FAIL: container did not report healthy within $((attempts * interval))s"
  return 1
}

verify() {
  wait_for_healthy || return 1

  tmp_body=$(mktemp)
  root_status=$(curl -sS -o "$tmp_body" -w '%{http_code}' "$DASHBOARD_URL/") || {
    rm -f "$tmp_body"
    log "VERIFY FAIL: / did not respond"
    return 1
  }
  root_size=$(wc -c < "$tmp_body" | tr -d ' ')
  if [ "$root_status" != "200" ]; then
    rm -f "$tmp_body"
    log "VERIFY FAIL: / returned $root_status, want 200"
    return 1
  fi
  if [ "$root_size" -lt "${MIN_ROOT_BODY_BYTES:-256}" ]; then
    rm -f "$tmp_body"
    log "VERIFY FAIL: / body is only $root_size bytes -- too small to be the real app"
    return 1
  fi
  # The app's own <title>; a generic Next.js error page does not carry it.
  # This is the app's own name, not household data.
  if ! grep -q '<title>家庭能源</title>' "$tmp_body"; then
    rm -f "$tmp_body"
    log "VERIFY FAIL: / returned 200 but did not look like the app (missing structural marker -- likely an error page, not the dashboard)"
    return 1
  fi
  rm -f "$tmp_body"

  live_status=$(curl -sS -o /dev/null -w '%{http_code}' "$DASHBOARD_URL/api/v1/health/live")
  if [ "$live_status" != "200" ]; then
    log "VERIFY FAIL: /api/v1/health/live returned $live_status"
    return 1
  fi

  ready_status=$(curl -sS -o /dev/null -w '%{http_code}' "$DASHBOARD_URL/api/v1/health/ready")
  if [ "$ready_status" != "200" ]; then
    log "VERIFY FAIL: /api/v1/health/ready returned $ready_status"
    return 1
  fi

  headers_tmp=$(mktemp)
  dashboard_status=$(curl -sS -D "$headers_tmp" -o /dev/null -w '%{http_code}' "$DASHBOARD_URL/api/v1/dashboard")
  if [ "$dashboard_status" != "200" ]; then
    rm -f "$headers_tmp"
    log "VERIFY FAIL: /api/v1/dashboard returned $dashboard_status"
    return 1
  fi
  etag=$(grep -i '^etag:' "$headers_tmp" | tr -d '\r' | sed 's/^[Ee][Tt][Aa][Gg]: *//')
  rm -f "$headers_tmp"
  if [ -z "$etag" ]; then
    log "VERIFY FAIL: /api/v1/dashboard returned 200 with no ETag header"
    return 1
  fi
  revalidate_status=$(curl -sS -o /dev/null -w '%{http_code}' -H "If-None-Match: $etag" "$DASHBOARD_URL/api/v1/dashboard")
  if [ "$revalidate_status" != "304" ]; then
    log "VERIFY FAIL: /api/v1/dashboard with If-None-Match returned $revalidate_status, want 304"
    return 1
  fi

  log "VERIFY: ok."
}

# ---------------------------------------------------------------------------
# Stage 5: ROLLBACK ON FAILURE
#
# Image rollback only, never the database -- RELEASE.md is explicit that an
# image rollback and a backup restore are different operations, and that
# restoring the backup is data loss, not a rollback. This function never
# calls anything that touches /data or the SQLite file.
# ---------------------------------------------------------------------------
rollback() {
  release_dir=$1
  log "ROLLBACK: verify failed for this release; restoring the previous image (database untouched)"
  previous_ref=$(sed -n 's/^DASHBOARD_IMAGE=//p' "$release_dir/previous-image-ref" 2>/dev/null || true)
  if [ -z "$previous_ref" ]; then
    log "ROLLBACK FAIL: no previous image ref was recorded in $release_dir/previous-image-ref -- cannot roll back automatically. Backup and DB snapshot are intact at $release_dir. Manual intervention required."
    return 1
  fi
  set_env_var "$ENV_FILE" DASHBOARD_IMAGE "$previous_ref"
  docker compose -f "$COMPOSE_FILE" --project-directory "$COMPOSE_DIR" up -d --no-deps dashboard
  if verify; then
    log "ROLLBACK: previous image restored and re-verified healthy. Database was never touched. Backup intact at $release_dir."
  else
    log "ROLLBACK FAIL: previous image restored but re-verify ALSO failed. Database was never touched. Backup intact at $release_dir. Manual intervention required."
  fi
  return 1 # this release failed regardless of rollback outcome
}

# ---------------------------------------------------------------------------
# Orchestration
# ---------------------------------------------------------------------------
run_release() {
  image_ref=$1
  release_id=$2

  preflight "$image_ref"
  release_dir=$(backup)
  deploy "$image_ref" "$release_id"

  if verify; then
    log "RELEASE: $release_id ($image_ref) deployed and verified. Backup: $release_dir"
    return 0
  fi

  log "RELEASE FAILED verify: rolling back the image only, never the database."
  rollback "$release_dir"
  return 1
}

usage() {
  cat >&2 <<'EOF'
Usage:
  release.sh preflight [image-ref]
  release.sh release <image-ref> <release-id>
EOF
}

case "${1:-}" in
  preflight)
    preflight "${2:-}"
    ;;
  release)
    image_ref=${2:-}
    release_id=${3:-}
    if [ -z "$image_ref" ] || [ -z "$release_id" ]; then
      usage
      exit 2
    fi
    run_release "$image_ref" "$release_id"
    ;;
  *)
    usage
    exit 2
    ;;
esac
