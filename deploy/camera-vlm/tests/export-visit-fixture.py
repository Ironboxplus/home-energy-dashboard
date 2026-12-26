#!/usr/bin/env python3
"""Exports a cross-language test fixture for the visit-grouping rule.

The rule lives twice -- `narrate_visits.py`'s `group_into_visits` on `.11` and
`domain/camera/visit-grouping.ts` in the browser -- and they may never
disagree (see either file's header for why the duplication is forced). A
vitest test cannot call Python, so this script runs the Python side against a
REAL day from `fileDB.db3` and writes both the input and Python's answer to a
fixture the TypeScript test asserts against.

Run on `.11` (it needs the real recording index), commit the result:

    python tests/export-visit-fixture.py --date 2026-09-11 \\
        --output visit-grouping-fixture.json

PRIVACY: every timestamp is written as a millisecond OFFSET from the day's
first segment, never as a wall-clock time, and no filename is included. The
gap and span structure -- the only thing the grouping rule reads -- survives
that shift exactly, while the fixture stops being a record of when anybody was
home. A repo is not the place for the latter, and the test does not need it.

A fixture can also start as just `{"segments": [...]}` (offsets read-only from
`.11`'s fileDB.db3 by an ad-hoc query); `--regroup` fills in the rest.

When the grouping rule itself changes, the committed `segments` are still the
real day; only `visits` (Python's answer) is stale. `--regroup` re-runs
`group_into_visits` over the fixture's own segments, so the fixture stays
"Python's output on real input" without needing `.11`'s fileDB.db3:

    python tests/export-visit-fixture.py --regroup         ../../apps/dashboard/src/domain/camera/__fixtures__/visit-grouping-fixture.json
"""
import argparse
import json
import os
import subprocess
import sys
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
CAMERA_VLM = os.path.dirname(HERE)
sys.path.insert(0, CAMERA_VLM)

from narrate_visits import (  # noqa: E402
    VISIT_CUT_GAP_MS,
    VISIT_CUT_SEGMENT_MS,
    VISIT_MAX_SPAN_MS,
    VISIT_TOLERANCE_MS,
    group_into_visits,
)


def visits_for_fixture(visits, epoch: int) -> list:
    return [{"start": visit["start_ms"] - epoch,
             "end": visit["end_ms"] - epoch,
             "segmentCount": len(visit["events"]),
             "alert": visit["alert"]}
            for visit in visits]


def regroup(path: str) -> None:
    with open(path, "r", encoding="utf-8") as handle:
        fixture = json.load(handle)
    events = [{"filename": f"segment-{index}", "start_ms": segment["start"], "end_ms": segment["end"],
               "alert": False}
              for index, segment in enumerate(fixture["segments"])]
    previous = fixture.get("visits", [])
    visits = group_into_visits(events)
    fixture["toleranceMs"] = VISIT_TOLERANCE_MS
    fixture["maxSpanMs"] = VISIT_MAX_SPAN_MS
    fixture["cutSegmentMs"] = VISIT_CUT_SEGMENT_MS
    fixture["cutGapMs"] = VISIT_CUT_GAP_MS
    fixture["visits"] = visits_for_fixture(visits, 0)
    for visit in fixture["visits"]:
        # The per-segment alert flag is not in the fixture, but a regrouped
        # visit is a union of whole old visits (the rule only ever loses a
        # boundary), so its flag is the OR of the old visits it now contains.
        visit["alert"] = any(old["alert"] for old in previous if visit["start"] <= old["start"] <= visit["end"])
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(fixture, handle, indent=2)
        handle.write("\n")
    print(f"{len(events)} segments -> {len(visits)} visits, rewritten in {path}", file=sys.stderr)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--regroup", metavar="FIXTURE", help="re-run the grouping over an existing fixture's segments")
    parser.add_argument("--date", help="local calendar day, YYYY-MM-DD")
    parser.add_argument("--output")
    parser.add_argument("--file-db", default=r"D:\cctv\AgentDVR\Media\XML\fileDB.db3")
    parser.add_argument("--object-id", type=int, default=2)
    args = parser.parse_args()
    if args.regroup:
        regroup(args.regroup)
        return
    if not args.date or not args.output:
        parser.error("--date and --output are required unless --regroup is given")

    start = datetime.strptime(args.date, "%Y-%m-%d").astimezone()
    end = start + timedelta(days=1)

    def utc_z(moment):
        return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    query = subprocess.run(
        [sys.executable, os.path.join(CAMERA_VLM, "query_events.py"),
         "--file-db", args.file_db, "--object-id", str(args.object_id),
         "--start-iso", utc_z(start), "--end-iso", utc_z(end)],
        capture_output=True, text=True, encoding="utf-8", errors="replace")
    if query.returncode != 0:
        sys.exit(f"query_events.py failed: {query.stderr.strip()[:400]}")
    rows = json.loads(query.stdout)
    if isinstance(rows, dict):
        rows = [rows]
    if not rows:
        sys.exit(f"no segments for {args.date}; pick a day with real recordings")

    def to_ms(iso: str) -> int:
        return int(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000)

    events = [{
        # Kept only so group_into_visits sees the shape it expects; the
        # filename never reaches the fixture.
        "filename": f"segment-{index}",
        "start_ms": to_ms(row["event_start"]),
        "end_ms": to_ms(row["event_end"]),
        "alert": bool(row.get("contains_alert")) or bool(row.get("contains_ai_alert")),
    } for index, row in enumerate(rows)]

    epoch = min(event["start_ms"] for event in events)
    visits = group_into_visits(events)

    fixture = {
        "note": ("Generated by deploy/camera-vlm/tests/export-visit-fixture.py from one real "
                 "day on .11. Offsets are milliseconds from the day's first segment, never "
                 "wall-clock times. `visits` is what narrate_visits.py's group_into_visits "
                 "produced for `segments`; domain/camera/visit-grouping.ts must reproduce it "
                 "exactly."),
        "toleranceMs": VISIT_TOLERANCE_MS,
        "maxSpanMs": VISIT_MAX_SPAN_MS,
        "cutSegmentMs": VISIT_CUT_SEGMENT_MS,
        "cutGapMs": VISIT_CUT_GAP_MS,
        "segments": [{"start": event["start_ms"] - epoch, "end": event["end_ms"] - epoch}
                     for event in events],
        "visits": visits_for_fixture(visits, epoch),
    }
    with open(args.output, "w", encoding="utf-8") as handle:
        json.dump(fixture, handle, indent=2)
        handle.write("\n")
    print(f"{len(events)} segments -> {len(visits)} visits, written to {args.output}",
          file=sys.stderr)


if __name__ == "__main__":
    main()
