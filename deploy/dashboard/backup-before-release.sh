#!/usr/bin/env sh
set -eu
container_backup_dir=/backups
host_backup_dir=/srv/home-energy/backups
timestamp=$(date -u +%Y%m%dT%H%M%SZ)
compose_file=/srv/home-energy/dashboard/compose.yaml

dashboard_node() {
  docker compose -f "$compose_file" exec -T dashboard node -e "$1"
}

# backup_database LABEL ENV_VAR
#
# db.backup() is the SQLite Backup API, which is the only correct way to copy
# these files while the app is serving: both are in WAL mode, so a plain `cp`
# of the main file silently omits everything still sitting in the -wal (which
# for the observability database is currently larger than the main file).
#
# The source path is read from the container's own environment rather than
# hardcoded, so changing a path in compose.yaml cannot leave a database
# quietly unbacked -- which is exactly how the observability database came to
# have no backup at all. Its schema had simply never changed before, so the
# omission cost nothing until the release that added the source/metric/
# failure_kind columns to observability_events. That was the first release
# for which "restore the pre-release state" was not possible.
backup_database() {
  label=$1
  env_var=$2
  dashboard_node "
    const source = process.env.$env_var;
    if (!source) { console.error('$env_var is not set in the container'); process.exit(1); }
    const database = new (require('better-sqlite3'))(source);
    database.backup('$container_backup_dir/$label-$timestamp.db').then(() => database.close());
  "
  echo "Backup created in container: $container_backup_dir/$label-$timestamp.db"
  echo "Persistent host path: $host_backup_dir/$label-$timestamp.db"
}

dashboard_node "require('node:fs').mkdirSync('$container_backup_dir',{recursive:true})"

backup_database home-energy DASHBOARD_DB_PATH
backup_database home-energy-observability DASHBOARD_OBSERVABILITY_DB_PATH
