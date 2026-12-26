#!/usr/bin/env python3
"""Read Agent DVR's own fileDB.db3 for one object over one UTC time range and
print the matching rows as JSON on stdout.

This is the `.11`-local counterpart to
apps/dashboard/src/server/db/repositories/agent-dvr-recording-repository.ts:
same table, same .NET-ticks decoding (PLAN_CAMERA.md §2.3), but this script
runs where the real file lives and is allowed to read `Filename` -- the
dashboard's own network-facing contract deliberately excludes it (see that
repository's module docstring), because this script (and only this script,
or a future playback consumer) needs the real path on disk to locate the
MKV file for keyframe extraction. Never used to serve `Filename` over any
network boundary.

Usage:
    python query_events.py --file-db "D:\\...\\fileDB.db3" --object-id 2 \\
        --start-iso 2026-09-08T00:00:00Z --end-iso 2026-09-09T00:00:00Z
"""
import argparse
import json
import sqlite3
import sys
from datetime import datetime, timezone

# .NET DateTime ticks: 100ns units since 0001-01-01T00:00:00. Same constant
# as apps/dashboard/src/domain/camera/dotnet-ticks.ts's
# DOTNET_EPOCH_OFFSET_TICKS, cross-checked against the same two independent
# derivations that file documents (hand calculation and a real Date object) --
# a third, Python-side computation would just be a third way to make the same
# mistake, so the already-verified constant is reused verbatim instead.
DOTNET_EPOCH_OFFSET_TICKS = 621_355_968_000_000_000
TICKS_PER_MS = 10_000


def ticks_from_iso(iso: str) -> int:
    dt = datetime.fromisoformat(iso.replace("Z", "+00:00"))
    unix_ms = int(dt.astimezone(timezone.utc).timestamp() * 1000)
    return unix_ms * TICKS_PER_MS + DOTNET_EPOCH_OFFSET_TICKS


def iso_from_unix_ms(unix_ms: int) -> str:
    return datetime.fromtimestamp(unix_ms / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def unix_ms_from_ticks(ticks: int) -> int:
    return (ticks - DOTNET_EPOCH_OFFSET_TICKS) // TICKS_PER_MS


def list_segments(file_db_path: str, object_id: int, start_iso: str, end_iso: str, include_size: bool = False) -> list[dict]:
    """Shared core of query_events() (this file's CLI, output pinned
    byte-for-byte) and live_narrator.py's segment discovery (PLAN_LIVE_
    NARRATION.md §2.3) -- one query, one .NET-ticks decoding, read once here
    rather than reimplemented a second time for the live poller.

    `include_size` is additive only: it appends `size_bytes` (Agent DVR's
    `SizeBytes`, PLAN_LIVE_NARRATION.md §0.2 -- 0 means "still being
    written", >0 means the file was closed) as the LAST key of each dict, so
    the default (include_size=False) call this file's CLI makes is
    unaffected in shape, key order, or JSON bytes.
    """
    # Same rounding-margin reasoning as
    # agent-dvr-recording-repository.ts:listRecordingsOverlapping -- widen the
    # query bounds by 2s so a segment that truncated-rounds its stored
    # DurationSeconds down doesn't get missed at the range edge.
    margin_ticks = 2_000 * TICKS_PER_MS
    start_ticks = ticks_from_iso(start_iso) - margin_ticks
    end_ticks = ticks_from_iso(end_iso)

    columns = "Filename, CreatedDateTicksUTC, DurationSeconds, ContainsAlert, ContainsAIAlert"
    if include_size:
        columns += ", SizeBytes"

    connection = sqlite3.connect(file_db_path)
    try:
        cursor = connection.execute(
            f"SELECT {columns} "
            "FROM AgentFile WHERE ObjectId = ? AND CreatedDateTicksUTC >= ? AND CreatedDateTicksUTC < ? "
            "ORDER BY CreatedDateTicksUTC ASC",
            (object_id, start_ticks, end_ticks),
        )
        rows = []
        for row in cursor.fetchall():
            filename, created_ticks, duration_seconds, contains_alert, contains_ai_alert = row[:5]
            start_unix_ms = unix_ms_from_ticks(created_ticks)
            end_unix_ms = start_unix_ms + (duration_seconds or 0) * 1000
            entry = {
                "filename": filename,
                "event_start": iso_from_unix_ms(start_unix_ms),
                "event_end": iso_from_unix_ms(end_unix_ms),
                # sqlite3 hands back Python ints for INTEGER columns (no
                # BigInt-vs-Number split the way better-sqlite3's
                # defaultSafeIntegers(true) forces on the TypeScript side --
                # see agent-dvr-recording-repository.ts's toSafeBoolean for
                # why that split exists there but not here), truthiness on 0/1
                # is all this needs.
                "contains_alert": bool(contains_alert),
                "contains_ai_alert": bool(contains_ai_alert),
            }
            if include_size:
                entry["size_bytes"] = row[5]
            rows.append(entry)
        return rows
    finally:
        connection.close()


def query_events(file_db_path: str, object_id: int, start_iso: str, end_iso: str) -> list[dict]:
    return list_segments(file_db_path, object_id, start_iso, end_iso, include_size=False)


def discover_queue_segments(file_db_path: str, object_id: int, since_iso: str, after_id: int, waiting_ids: list[int]) -> tuple:
    """Read new IDs and revisit files that had not closed yet. No age window."""
    connection = sqlite3.connect("file:" + file_db_path.replace("\\", "/") + "?mode=ro", uri=True)
    try:
        newest = connection.execute("SELECT COALESCE(max(ID),0) FROM AgentFile WHERE ObjectId=?", (object_id,)).fetchone()[0]
        if newest < after_id:
            after_id = 0  # A restored/reset source database needs reconciliation.
        columns = "ID,Filename,CreatedDateTicksUTC,DurationSeconds,ContainsAlert,ContainsAIAlert,SizeBytes"
        floor = ticks_from_iso(since_iso)
        raw = connection.execute(f"SELECT {columns} FROM AgentFile WHERE ObjectId=? AND CreatedDateTicksUTC>=? AND ID>?", (object_id, floor, after_id)).fetchall()
        for offset in range(0, len(waiting_ids), 500):
            ids = waiting_ids[offset:offset + 500]
            placeholders = ",".join("?" for _ in ids)
            raw += connection.execute(f"SELECT {columns} FROM AgentFile WHERE ObjectId=? AND ID IN ({placeholders})", [object_id] + ids).fetchall()
        rows = {}
        for row in raw:
            source_id, filename, ticks, duration, alert, ai_alert, size = row
            start_ms = unix_ms_from_ticks(ticks)
            rows[source_id] = {"source_id": source_id, "filename": filename,
                               "event_start": iso_from_unix_ms(start_ms),
                               "event_end": iso_from_unix_ms(start_ms + (duration or 0) * 1000),
                               "contains_alert": bool(alert), "contains_ai_alert": bool(ai_alert),
                               "size_bytes": size}
        return list(rows.values()), newest
    finally:
        connection.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--file-db", required=True)
    parser.add_argument("--object-id", type=int, required=True)
    parser.add_argument("--start-iso", required=True)
    parser.add_argument("--end-iso", required=True)
    args = parser.parse_args()
    rows = query_events(args.file_db, args.object_id, args.start_iso, args.end_iso)
    json.dump(rows, sys.stdout, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
