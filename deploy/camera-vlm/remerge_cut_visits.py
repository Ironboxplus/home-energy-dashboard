#!/usr/bin/env python3
"""One-off: re-post the visits that the recorder-cut rule merged, for days the
live narrator will never revisit (older than its 26 h window).

Since 2026-10-09 a run of Agent DVR files cut at the recorder's length limit
(narrate_visits.VISIT_CUT_SEGMENT_MS) is ONE visit however long it is. Days
narrated before that hold one dashboard row per 20-minute piece of such a run.
This script finds the visits that now exceed the span cap -- the only ones the
new rule changes -- and posts each as one row keyed by its first recording.
The dashboard's ingest then drops the pieces it wholly covers
(CameraNarrativeRepository.upsertEvent), so deploy the dashboard first.

It decides from the REAL recording index (fileDB.db3, read-only SELECT) with
the same group_into_visits the narrator uses, never from dashboard rows, so a
night of short clips cannot be merged by it.

The sentences are the ones the narrator already stored per recording
(segment-queue.db3); no frame is described again. The merged summary is one
text-only request per visit (--merge text, the default: the cloud merge the
narrator uses, ~2-3k tokens for 30 sentences, nothing for images) or the
sentences joined with "；" (--merge join: no request at all). A failed merge
falls back to the join either way.

Dry run by default: prints counts, local dates and spans only -- never a
sentence. Nothing is written until --apply.

    python remerge_cut_visits.py --from 2026-09-18T16:00:00Z --until 2026-09-27T16:00:00Z
    python remerge_cut_visits.py --from ... --until ... --dashboard-base-url https://... --apply

--all-visits plans EVERY visit in the window instead of only the over-cap ones,
and --emit-delete-sql FILE writes the one DELETE statement (timestamps only)
that clears the dashboard's rows for that stretch first. Use the pair to rebuild
a stretch whose rows were posted under shifting keys (2026-10-08 16:00Z-22:07Z:
one row per recording, each ~20 minutes long, all overlapping) -- the ingest
refuses a row wholly inside a strictly longer stored one, so such rows must be
deleted BEFORE the true visits are posted.

Pick --from/--until at quiet moments: a visit that touches either edge is
skipped and reported, not cut in half. Other options are live_narrator.py's
(--file-db, --queue-db, --ingest-token-file, --cloud-key-file, ...).
"""
import argparse
import os
import sys
import time
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import live_narrator  # noqa: E402
from live_narrator import (  # noqa: E402
    CloudBackend, build_dashboard_opener, iso_from_ms, iso_to_ms, make_media_index_getter, merge_visit_sentences,
    EVENTS_PATH, post_json, post_visit, read_cloud_key, read_ingest_token, resolve_visit_summary, visit_key_iso, visit_model_version,
)
from narrate_visits import VISIT_MAX_SPAN_MS, VISIT_TOLERANCE_MS, group_into_visits  # noqa: E402
from query_events import list_segments  # noqa: E402
from segment_queue import SegmentQueue  # noqa: E402

EDGE_PAD_MS = 60 * 60_000
MAX_ANCHOR_PAD_MS = 72 * 60 * 60_000
LOCAL = timezone(timedelta(hours=8))


def plan_remerges(segment_rows, queue, from_ms: int, until_ms: int, only_over_cap: bool = True,
                  allow_incomplete: bool = False) -> list:
    """One plan per visit the cut rule made longer than the span cap (every
    visit when `only_over_cap` is False).

    `segment_rows`: query_events.list_segments(..., include_size=True) rows,
    read with EDGE_PAD_MS of margin either side. Each plan: {"visit", "status",
    "sentence_entries", "backends", "done", "segments"}; status is "ready",
    "incomplete" (a recording has no stored sentence yet), "partial" (the same,
    but `allow_incomplete` accepts the sentences that exist), "edge" (touches
    the requested window's edge) or "empty" (nothing stored to merge)."""
    events = [{"filename": row["filename"], "start_ms": iso_to_ms(row["event_start"]),
               "end_ms": iso_to_ms(row["event_end"]),
               "alert": bool(row.get("contains_alert")) or bool(row.get("contains_ai_alert"))}
              for row in segment_rows if row.get("size_bytes", 0) > 0]
    state = {"segments": {}}
    queue.hydrate(state, [{"event_start": iso_from_ms(event["start_ms"])} for event in events])
    plans = []
    for visit in group_into_visits(events):
        if only_over_cap and visit["end_ms"] - visit["start_ms"] <= VISIT_MAX_SPAN_MS:
            continue
        entries, backends, done = [], set(), 0
        for event in visit["events"]:
            record = state["segments"].get(iso_from_ms(event["start_ms"]))
            if record and record.get("status") == "done":
                done += 1
                backends.update(record.get("backends") or ["local"])
                entries.extend((event["start_ms"], sentence) for sentence in record.get("sentences", []))
        if visit["start_ms"] < from_ms or visit["end_ms"] > until_ms:
            status = "edge"
        elif not entries:
            status = "empty"
        elif done < len(visit["events"]):
            status = "partial" if allow_incomplete else "incomplete"
        else:
            status = "ready"
        plans.append({"visit": visit, "status": status, "sentence_entries": sorted(entries),
                      "backends": backends, "done": done, "segments": len(visit["events"])})
    return plans


def anchor_rows(segment_rows, from_ms: int):
    """The rows from the last real break (a gap over the visit tolerance that
    begins at or before `from_ms`, so a quiet moment inside a gap qualifies)
    onward, or None when the rows hold no such break.

    The span cap cuts a continuous stream greedily from wherever grouping
    starts, so grouping from an arbitrary first recording yields different
    visit boundaries than the dashboard's. A real break is the only place
    where both sides must start a visit."""
    ordered = sorted((row for row in segment_rows if row.get("size_bytes", 0) > 0),
                     key=lambda row: row["event_start"])
    anchor = None
    for index in range(1, len(ordered)):
        quiet_from = iso_to_ms(ordered[index - 1]["event_end"])
        if quiet_from > from_ms:
            break
        if iso_to_ms(ordered[index]["event_start"]) - quiet_from > VISIT_TOLERANCE_MS:
            anchor = index
    return None if anchor is None else ordered[anchor:]


def delete_sql(object_id: int, plans: list) -> str | None:
    """The DELETE that clears the dashboard rows a rebuild replaces: starts in
    [first visit's start, last visit's end) among the plans that are not on the
    window's edge. None unless every such plan is "ready" or "partial" --
    deleting rows whose replacement cannot be posted would lose them."""
    inside = [plan for plan in plans if plan["status"] != "edge"]
    if not inside or any(plan["status"] not in ("ready", "partial") for plan in inside):
        return None
    start, end = inside[0]["visit"]["start_ms"], inside[-1]["visit"]["end_ms"]
    return (f"DELETE FROM camera_event_narrative WHERE object_id = {int(object_id)} "
            f"AND event_start >= '{iso_from_ms(start)}' AND event_start < '{iso_from_ms(end)}';\n")


def merge_with_patience(args, entries, attempts: int = 6):
    """merge_visit_sentences, but when the cloud has backed itself off after a
    failure, wait out the back-off and ask again instead of letting every
    visit behind it silently fall back to the join. None after `attempts`."""
    for _ in range(attempts):
        merged = merge_visit_sentences(args, entries)
        if merged or args.cloud is None:
            return merged
        time.sleep(min(60.0, max(0.0, args.cloud.retry_at - time.monotonic())) + 1.0)
    return None


def describe_plan(plan: dict) -> str:
    """Counts, local times and the status -- never a sentence."""
    visit = plan["visit"]
    start = datetime.fromtimestamp(visit["start_ms"] / 1000, LOCAL)
    end = datetime.fromtimestamp(visit["end_ms"] / 1000, LOCAL)
    minutes = (visit["end_ms"] - visit["start_ms"]) / 60_000
    return (f"{start:%Y-%m-%d %H:%M} -> {end:%H:%M} (+08, {minutes:.0f} min), {plan['segments']} recordings, "
            f"{plan['done']} done, {len(plan['sentence_entries'])} sentences: "
            + (f"incomplete (partial, {plan['done']} of {plan['segments']})" if plan["status"] == "partial" else plan["status"]))


def main(argv=None) -> int:
    own = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    own.add_argument("--from", dest="from_iso", required=True)
    own.add_argument("--until", dest="until_iso", required=True)
    own.add_argument("--apply", action="store_true", help="post the merged visits (default: dry run)")
    own.add_argument("--all-visits", action="store_true", help="plan every visit, not only those over the span cap")
    own.add_argument("--emit-delete-sql", metavar="FILE", help="write the DELETE that clears the stretch's dashboard rows")
    own.add_argument("--allow-incomplete", action="store_true",
                     help="treat a visit with some stored sentences but not all as postable (reported as partial)")
    own.add_argument("--merge", choices=["text", "join"], default="text")
    own.add_argument("--dashboard-base-url", default="http://unused.invalid")
    known, rest = own.parse_known_args(argv)
    if known.apply and known.dashboard_base_url == "http://unused.invalid":
        own.error("--apply needs --dashboard-base-url")
    args = live_narrator.parse_args(["--dashboard-base-url", known.dashboard_base_url, "--since", known.from_iso] + rest)

    from_ms, until_ms = iso_to_ms(known.from_iso), iso_to_ms(known.until_iso)
    pad = EDGE_PAD_MS
    while True:
        rows = list_segments(args.file_db, args.object_id, iso_from_ms(from_ms - pad),
                             iso_from_ms(until_ms + EDGE_PAD_MS), include_size=True)
        anchored = anchor_rows(rows, from_ms)
        if anchored is not None or pad >= MAX_ANCHOR_PAD_MS:
            break
        pad *= 4
    if anchored is None:
        print(f"no gap over the visit tolerance within {pad // 3_600_000} h before --from: visit boundaries "
              "in a continuous stretch depend on where grouping starts. Move --from to a quiet moment.")
        return 1
    rows = anchored
    queue = SegmentQueue(args.queue_db)
    try:
        plans = plan_remerges(rows, queue, from_ms, until_ms, only_over_cap=not known.all_visits,
                              allow_incomplete=known.allow_incomplete)
        counts = {}
        for plan in plans:
            counts[plan["status"]] = counts.get(plan["status"], 0) + 1
            print(describe_plan(plan))
        print(f"{len(rows)} recordings, {len(plans)} visit(s) longer than the span cap: {counts or 'none'}")
        if known.emit_delete_sql:
            sql = delete_sql(args.object_id, plans)
            if sql is None:
                print("not writing the DELETE: some visit in the window is not 'ready' or 'partial' (or none found)")
                return 1
            with open(known.emit_delete_sql, "w", encoding="utf-8") as handle:
                handle.write(sql)
            print(f"wrote the DELETE to {known.emit_delete_sql}")
        if not known.apply:
            print("dry run: nothing posted. Add --apply to post the 'ready' ones.")
            return 0

        key = read_cloud_key(args.cloud_key_file) if known.merge == "text" else ""
        args.cloud = CloudBackend(args.cloud_url, args.cloud_model, key, args.cloud_frame_width,
                                  args.cloud_tpm, args.cloud_rpm) if key else None
        args.local = None
        opener, token = build_dashboard_opener(), read_ingest_token(args.ingest_token_file)
        get_media_index = make_media_index_getter(args.media_root)
        unsent, posted, joined = [], 0, 0
        for plan in plans:
            if plan["status"] not in ("ready", "partial"):
                continue
            visit = plan["visit"]
            state = {"segments": {}, "posted": {}, "thumbnails": {}}
            queue.load_visits(state, [visit_key_iso(visit)])  # the first piece's thumbnail, so it is kept
            merge_failed = []

            def merge(entries):
                merged = merge_with_patience(args, entries) if known.merge == "text" else None
                if not merged and known.merge == "text":
                    merge_failed.append(True)
                return merged

            summary = resolve_visit_summary(plan["sentence_entries"], merge)
            joined += len(merge_failed)
            body, delivered = post_visit(
                opener, args.dashboard_base_url, token, args, state, visit, summary, get_media_index,
                visit_model_version(plan["backends"], args.model_version, args.cloud_model_version))
            if not delivered:
                unsent.append(body)
            posted += 1
        # One attempt per POST is what post_visit makes; the stretch's old rows
        # are already deleted, so a lost POST would be a hole. Resend a few times.
        for _ in range(3):
            if not unsent:
                break
            time.sleep(5.0)
            unsent[:] = [body for body in unsent
                         if not post_json(opener, args.dashboard_base_url + EVENTS_PATH, token, body)]
        print(f"posted {posted} visit(s); {joined} used the joined sentences because the merge kept failing; "
              f"{len(unsent)} POST(s) never went through")
        return 1 if unsent else 0
    finally:
        queue.close()


if __name__ == "__main__":
    raise SystemExit(main())
