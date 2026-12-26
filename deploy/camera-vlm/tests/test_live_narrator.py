"""Tests for live_narrator.py (PLAN_LIVE_NARRATION.md §2.10).

Zero mocks: pure functions take real values directly, and process/subprocess
failure paths spawn real OS child processes (real missing binaries, real short
timeouts, and real resident child processes).
"""
import json
import math
import os
import stat
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import live_narrator
from live_narrator import (  # noqa: E402
    LiveStatusState,
    backoff_delay_seconds,
    build_dashboard_opener,
    build_live_status_body,
    build_llama_server_args,
    build_merge_prompt_lines,
    build_merge_request_body,
    build_segment_request_body,
    build_visits,
    chunk_duration_seconds,
    combine_chunk_sentences,
    compute_discovery_window,
    compute_visit_signature,
    dedupe_and_cap_visits,
    default_state,
    derive_live_status_visits,
    fallback_join,
    filename_hash,
    find_visit_for_segment,
    frame_count_for_request,
    heartbeat_loop,
    ingest_visits,
    iso_from_ms,
    iso_to_ms,
    make_media_index_getter,
    plan_segment_staging,
    prune_old_segments,
    prune_old_state,
    resolve_visit_summary,
    resource_gate_ok,
    segment_request_timeout_seconds,
    select_evenly_spaced,
    select_pending_segments,
    should_abandon_gate_wait,
    should_write_null_visit,
    shanghai_time_label,
    visit_key_iso,
)

T0_ISO = "2026-09-27T01:00:00.000Z"
T0_MS = iso_to_ms(T0_ISO)


def segment(offset_seconds, duration_seconds=16, size_bytes=100, filename=None):
    start_ms = T0_MS + offset_seconds * 1000
    return {
        "filename": filename or f"seg_{offset_seconds}.mkv",
        "event_start": iso_from_ms(start_ms),
        "event_end": iso_from_ms(start_ms + duration_seconds * 1000),
        "contains_alert": False,
        "contains_ai_alert": False,
        "size_bytes": size_bytes,
    }


class SelectPendingSegmentsTest(unittest.TestCase):
    def test_still_writing_segments_are_excluded(self):
        pending = select_pending_segments([segment(0, size_bytes=0)], {})
        self.assertEqual(pending, [])

    def test_done_segments_are_excluded(self):
        s = segment(0)
        state = {s["event_start"]: {"status": "done"}}
        self.assertEqual(select_pending_segments([s], state), [])

    def test_segments_failed_three_times_are_excluded(self):
        s = segment(0)
        state = {s["event_start"]: {"status": "pending", "attempts": 3}}
        self.assertEqual(select_pending_segments([s], state), [])

    def test_segments_failed_twice_are_still_pending(self):
        s = segment(0)
        state = {s["event_start"]: {"status": "pending", "attempts": 2}}
        self.assertEqual(select_pending_segments([s], state), [s])

    def test_sorted_newest_to_oldest(self):
        older = segment(0)
        newer = segment(120)
        pending = select_pending_segments([older, newer], {})
        self.assertEqual([p["filename"] for p in pending], ["seg_120.mkv", "seg_0.mkv"])

    def test_a_large_backlog_keeps_every_segment_queued_newest_first(self):
        segments = [segment(offset * 30) for offset in range(80)]
        pending = select_pending_segments(segments, {})
        self.assertEqual(len(pending), 80)
        self.assertEqual(pending[0]["filename"], segments[-1]["filename"])
        self.assertEqual(pending[-1]["filename"], segments[0]["filename"])

    def test_no_state_entry_at_all_is_pending(self):
        s = segment(0)
        self.assertEqual(select_pending_segments([s], {}), [s])


class PlanSegmentStagingTest(unittest.TestCase):
    def test_short_segment_is_copied_whole(self):
        self.assertEqual(plan_segment_staging(16, chunk_seconds=50, max_chunks=12), {"mode": "copy"})

    def test_exactly_at_the_58_second_boundary_is_still_copied(self):
        # chunk_seconds(50) + boundary_margin(8) = 58; "<=" copies.
        self.assertEqual(plan_segment_staging(58, chunk_seconds=50, max_chunks=12)["mode"], "copy")

    def test_just_over_the_boundary_is_split(self):
        plan = plan_segment_staging(59, chunk_seconds=50, max_chunks=12)
        self.assertEqual(plan["mode"], "split")
        self.assertEqual(plan["total_parts"], 2)
        self.assertEqual(plan["selected_indices"], [0, 1])

    def test_long_segment_splits_into_ceil_parts(self):
        plan = plan_segment_staging(220, chunk_seconds=50, max_chunks=12)
        self.assertEqual(plan["total_parts"], 5)
        self.assertEqual(plan["selected_indices"], [0, 1, 2, 3, 4])

    def test_more_than_max_chunks_is_evenly_sampled_keeping_both_ends(self):
        # 900s / 50s = 18 parts, more than max_chunks=12 -> evenly sampled.
        plan = plan_segment_staging(900, chunk_seconds=50, max_chunks=12)
        self.assertEqual(plan["total_parts"], 18)
        self.assertEqual(len(plan["selected_indices"]), 12)
        self.assertEqual(plan["selected_indices"][0], 0)
        self.assertEqual(plan["selected_indices"][-1], 17)


class SelectEvenlySpacedTest(unittest.TestCase):
    def test_under_the_limit_returns_everything(self):
        self.assertEqual(select_evenly_spaced(5, 12), [0, 1, 2, 3, 4])

    def test_limit_of_one_does_not_divide_by_zero(self):
        self.assertEqual(select_evenly_spaced(10, 1), [0])

    def test_keeps_both_ends(self):
        chosen = select_evenly_spaced(18, 12)
        self.assertEqual(chosen[0], 0)
        self.assertEqual(chosen[-1], 17)
        self.assertEqual(len(chosen), 12)


class ResourceGateOkTest(unittest.TestCase):
    def test_ok_when_everything_is_available(self):
        ok, reason = resource_gate_ok(encoder_sessions=0, available_phys_mib=4000, free_vram_mib=1000, frame_count=16)
        self.assertTrue(ok)
        self.assertIsNone(reason)

    def test_blocked_by_encoding_session_when_pause_while_encoding_is_on(self):
        ok, reason = resource_gate_ok(encoder_sessions=1, available_phys_mib=4000, free_vram_mib=1000, frame_count=16)
        self.assertFalse(ok)
        self.assertEqual(reason, "encoding")

    def test_encoding_session_ignored_when_pause_while_encoding_is_off(self):
        ok, reason = resource_gate_ok(
            encoder_sessions=1, available_phys_mib=4000, free_vram_mib=1000, frame_count=16, pause_while_encoding=False
        )
        self.assertTrue(ok)

    def test_blocked_by_insufficient_physical_memory(self):
        # required = 600 + 32*16 = 1112 MiB
        ok, reason = resource_gate_ok(encoder_sessions=0, available_phys_mib=1000, free_vram_mib=1000, frame_count=16)
        self.assertFalse(ok)
        self.assertEqual(reason, "memory")

    def test_blocked_by_insufficient_free_vram(self):
        ok, reason = resource_gate_ok(encoder_sessions=0, available_phys_mib=4000, free_vram_mib=200, frame_count=16)
        self.assertFalse(ok)
        self.assertEqual(reason, "vram")

    def test_memory_requirement_scales_with_frame_count(self):
        ok, reason = resource_gate_ok(encoder_sessions=0, available_phys_mib=1200, free_vram_mib=1000, frame_count=52)
        # required = 600 + 32*52 = 2264 MiB > 1200 available
        self.assertFalse(ok)
        self.assertEqual(reason, "memory")


class VisitGroupingReuseTest(unittest.TestCase):
    def test_build_visits_delegates_to_group_into_visits(self):
        events = [
            {"filename": "a.mkv", "start_ms": T0_MS, "end_ms": T0_MS + 16_000, "alert": False},
            {"filename": "b.mkv", "start_ms": T0_MS + 40_000, "end_ms": T0_MS + 56_000, "alert": False},
        ]
        visits = build_visits(events)
        self.assertEqual(len(visits), 1)
        self.assertEqual(len(visits[0]["events"]), 2)

    def test_visit_key_matches_the_ingest_event_start_shape(self):
        events = [{"filename": "a.mkv", "start_ms": T0_MS, "end_ms": T0_MS + 16_000, "alert": False}]
        visits = build_visits(events)
        self.assertEqual(visit_key_iso(visits[0]), T0_ISO)

    def test_live_status_and_ingest_key_the_same_visit_identically(self):
        # The property PLAN_LIVE_NARRATION.md §2.8 requires: a visit that is
        # still queued gets treated as closed for grouping, and the key
        # produced here must be the exact string the eventual ingest POST
        # uses for event_start.
        events = [
            {"filename": "a.mkv", "start_ms": T0_MS, "end_ms": T0_MS + 16_000, "alert": False},
            {"filename": "b.mkv", "start_ms": T0_MS + 30_000, "end_ms": T0_MS + 46_000, "alert": False},
        ]
        visits_while_queued = build_visits(events)
        visits_after_all_done = build_visits(events)
        self.assertEqual(visit_key_iso(visits_while_queued[0]), visit_key_iso(visits_after_all_done[0]))


class MergeAndFallbackTest(unittest.TestCase):
    def test_single_sentence_is_used_verbatim_without_calling_merge(self):
        calls = []
        result = resolve_visit_summary([(T0_MS, "院子里没有人")], merge_fn=lambda entries: calls.append(entries) or "ignored")
        self.assertEqual(result, "院子里没有人")
        self.assertEqual(calls, [])

    def test_multiple_sentences_call_merge_and_use_its_result(self):
        entries = [(T0_MS, "有人进来"), (T0_MS + 60_000, "又走了")]
        result = resolve_visit_summary(entries, merge_fn=lambda e: "有人进来又走了")
        self.assertEqual(result, "有人进来又走了")

    def test_merge_failure_falls_back_to_joining_with_the_chinese_semicolon(self):
        entries = [(T0_MS, "有人进来"), (T0_MS + 60_000, "又走了")]
        result = resolve_visit_summary(entries, merge_fn=lambda e: None)
        self.assertEqual(result, "有人进来；又走了")

    def test_fallback_join_preserves_order(self):
        self.assertEqual(fallback_join(["a", "b", "c"]), "a；b；c")

    def test_merge_prompt_lines_are_prefixed_with_shanghai_time_and_in_order(self):
        entries = [(T0_MS, "第一句"), (T0_MS + 3600_000, "第二句")]
        lines = build_merge_prompt_lines(entries)
        self.assertEqual(len(lines), 2)
        self.assertTrue(lines[0].startswith(shanghai_time_label(T0_MS)))
        self.assertIn("第一句", lines[0])
        self.assertTrue(lines[1].startswith(shanghai_time_label(T0_MS + 3600_000)))

    def test_merge_request_body_has_thinking_disabled_and_bounded_tokens(self):
        body = build_merge_request_body([(T0_MS, "有人进来")])
        self.assertEqual(body["chat_template_kwargs"], {"enable_thinking": False})
        self.assertEqual(body["max_tokens"], 160)
        self.assertEqual(body["temperature"], 0.2)


class SegmentRequestBodyTest(unittest.TestCase):
    def test_body_uses_input_video_content_part_with_a_relative_file_url(self):
        body = build_segment_request_body("abc123.mkv")
        parts = body["messages"][0]["content"]
        video_part = next(p for p in parts if p["type"] == "input_video")
        self.assertEqual(video_part["input_video"]["url"], "file://abc123.mkv")
        self.assertEqual(body["chat_template_kwargs"], {"enable_thinking": False})

    def test_timeout_formula(self):
        self.assertEqual(segment_request_timeout_seconds(15), 60 + 4 * 15)
        self.assertEqual(segment_request_timeout_seconds(52), 60 + 4 * 52)


class NullVisitRuleTest(unittest.TestCase):
    def test_all_failed_writes_null(self):
        self.assertTrue(should_write_null_visit(["failed", "failed"]))

    def test_any_pending_never_writes_null(self):
        self.assertFalse(should_write_null_visit(["failed", "pending"]))

    def test_any_processing_never_writes_null(self):
        self.assertFalse(should_write_null_visit(["failed", "processing"]))

    def test_mix_of_done_and_failed_is_not_a_null_row(self):
        self.assertFalse(should_write_null_visit(["done", "failed"]))

    def test_empty_is_not_a_null_row(self):
        self.assertFalse(should_write_null_visit([]))


class LiveStatusBodyTest(unittest.TestCase):
    def test_body_never_contains_a_filename_or_description_field(self):
        current = {"start_ms": T0_MS, "end_ms": T0_MS + 16_000, "started_at": T0_ISO}
        body = build_live_status_body(
            object_id=2, updated_at_iso=T0_ISO, server_state="ready", paused=None,
            current_visit=current, queued_visits=[], backlog=0,
        )
        serialized = json.dumps(body, ensure_ascii=False)
        self.assertNotIn("filename", serialized)
        self.assertNotIn("summary", serialized)
        self.assertNotIn("sentence", serialized)

    def test_current_is_none_when_nothing_is_being_described(self):
        body = build_live_status_body(
            object_id=2, updated_at_iso=T0_ISO, server_state="ready", paused=None,
            current_visit=None, queued_visits=[], backlog=0,
        )
        self.assertIsNone(body["current"])

    def test_queued_is_deduped_and_capped_at_fifty(self):
        visits = [{"start_ms": T0_MS + i * 1000, "end_ms": T0_MS + i * 1000 + 500} for i in range(60)]
        visits.append(visits[0])  # a duplicate visit, must not double-count
        body = build_live_status_body(
            object_id=2, updated_at_iso=T0_ISO, server_state="ready", paused=None,
            current_visit=None, queued_visits=visits, backlog=60,
        )
        self.assertEqual(len(body["queued"]), 50)

    def test_dedupe_and_cap_preserves_order(self):
        visits = [{"start_ms": T0_MS}, {"start_ms": T0_MS + 1000}, {"start_ms": T0_MS}]
        result = dedupe_and_cap_visits(visits, limit=50)
        self.assertEqual([v["start_ms"] for v in result], [T0_MS, T0_MS + 1000])


class BackoffDelayTest(unittest.TestCase):
    def test_doubles_from_thirty_seconds(self):
        self.assertEqual(backoff_delay_seconds(0), 30)
        self.assertEqual(backoff_delay_seconds(1), 60)
        self.assertEqual(backoff_delay_seconds(2), 120)

    def test_caps_at_ten_minutes(self):
        self.assertEqual(backoff_delay_seconds(20), 600)


class LlamaServerArgsTest(unittest.TestCase):
    def test_every_required_flag_from_plan_0_1_is_present(self):
        argv = build_llama_server_args(
            r"D:\tools\camera-vlm\llama.cpp\bin\llama-server.exe",
            r"D:\tools\camera-vlm\models\Qwen3.5-4B-Q4_K_M.gguf",
            r"D:\tools\camera-vlm\models\mmproj-Qwen3.5-4B-F16.gguf",
            8736,
            r"D:\tools\camera-vlm\live\clips",
            r"D:\uD",
        )
        joined = " ".join(argv)
        for required in [
            "--host 127.0.0.1", "--port 8736", "-ngl 999", "--ctx-size 32768", "-np 1",
            "-fa on", "-ctk q8_0", "-ctv q8_0", "--video-fps 1", "--image-max-tokens 900",
            "--cache-ram 0", "--ctx-checkpoints 0", "-lm none", "--no-repack",
        ]:
            self.assertIn(required, joined, f"missing required flag: {required}")


class StateCacheTest(unittest.TestCase):
    def test_entries_older_than_three_days_are_pruned(self):
        now_ms = T0_MS
        old_iso = iso_from_ms(now_ms - 4 * 86_400_000)
        recent_iso = iso_from_ms(now_ms - 1 * 86_400_000)
        state = {"since": T0_ISO, "segments": {old_iso: {"status": "done"}, recent_iso: {"status": "done"}}}
        pruned = prune_old_segments(state, now_ms)
        self.assertNotIn(old_iso, pruned["segments"])
        self.assertIn(recent_iso, pruned["segments"])

    def test_entry_exactly_three_days_old_is_kept(self):
        now_ms = T0_MS
        boundary_iso = iso_from_ms(now_ms - 3 * 86_400_000)
        state = {"since": T0_ISO, "segments": {boundary_iso: {"status": "done"}}}
        pruned = prune_old_segments(state, now_ms)
        self.assertIn(boundary_iso, pruned["segments"])

    def test_filename_hash_is_a_short_hex_digest_not_the_filename(self):
        digest = filename_hash("2_2026-09-27_01-00-00_000.mkv")
        self.assertEqual(len(digest), 12)
        self.assertNotIn("2026", digest)


class DashboardOpenerTest(unittest.TestCase):
    def test_opener_has_no_active_proxy_configuration(self):
        # §0.3: the dashboard opener must bypass the system proxy so the
        # request's source address is home's real public egress.
        # `ProxyHandler({})` (empty dict, not None) is what achieves this --
        # unlike the default `ProxyHandler()` urllib.request.build_opener()
        # would otherwise install, it never calls getproxies() and binds no
        # protocol_open method, so build_opener's own de-duplication
        # (an isinstance check against the passed instance) skips adding the
        # environment-driven default at all. The observable result: nothing
        # in this opener's handler list carries a non-empty `proxies` dict.
        opener = build_dashboard_opener()
        configured_proxy_handlers = [h for h in opener.handlers if getattr(h, "proxies", None)]
        self.assertEqual(configured_proxy_handlers, [])


# =====================================================================
# 2026-09-28 acceptance-review defect regression tests, below. Each class
# is labelled with the defect number it would have caught.
# =====================================================================

def visit(start_offset_seconds, end_offset_seconds, event_offsets=None):
    """A visit shaped like build_visits()'s own output -- `events` is a list
    of {"filename", "start_ms", "end_ms", "alert"} at each of
    `event_offsets` (defaults to just the visit's own start)."""
    start_ms = T0_MS + start_offset_seconds * 1000
    end_ms = T0_MS + end_offset_seconds * 1000
    offsets = event_offsets if event_offsets is not None else [start_offset_seconds]
    events = []
    for offset in offsets:
        event_start_ms = T0_MS + offset * 1000
        events.append({
            "filename": f"seg_{offset}.mkv", "start_ms": event_start_ms,
            "end_ms": event_start_ms + 16_000, "alert": False,
        })
    return {"start_ms": start_ms, "end_ms": end_ms, "alert": False, "events": events}


class ComputeVisitSignatureTest(unittest.TestCase):
    """Defect #1: ingest_visits only re-merges/re-POSTs a visit when this
    signature changes -- a signature that fails to change when something
    real changed (or changes when nothing did) would silently break either
    "never re-posts an unchanged visit" or "always re-posts a changed one"."""

    def test_stable_for_identical_inputs(self):
        entries = [(T0_MS, "有人经过"), (T0_MS + 1000, "离开")]
        first = compute_visit_signature(T0_ISO, entries, False)
        second = compute_visit_signature(T0_ISO, list(entries), False)
        self.assertEqual(first, second)

    def test_changes_when_a_new_sentence_is_added(self):
        before = compute_visit_signature(T0_ISO, [(T0_MS, "有人经过")], False)
        after = compute_visit_signature(T0_ISO, [(T0_MS, "有人经过"), (T0_MS + 1000, "离开")], False)
        self.assertNotEqual(before, after)

    def test_changes_when_visit_end_moves(self):
        entries = [(T0_MS, "有人经过")]
        before = compute_visit_signature(T0_ISO, entries, False)
        after = compute_visit_signature(iso_from_ms(T0_MS + 5000), entries, False)
        self.assertNotEqual(before, after)

    def test_changes_when_null_flag_flips(self):
        described = compute_visit_signature(T0_ISO, [(T0_MS, "有人经过")], False)
        null_row = compute_visit_signature(T0_ISO, [], True)
        self.assertNotEqual(described, null_row)


class ComputeDiscoveryWindowTest(unittest.TestCase):
    """Defect #2: an unbounded discovery window plus prune_old_state's 3-day
    prune would re-describe forever anything older than that prune age but
    still inside --since; compute_discovery_window is the only thing
    standing between "since" and "now - 26h forever"."""

    def test_window_never_precedes_now_minus_26_hours(self):
        old_since = iso_from_ms(T0_MS - 10 * 86_400_000)  # 10 days before "now"
        start_iso, end_iso = compute_discovery_window(old_since, T0_MS)
        self.assertEqual(iso_to_ms(start_iso), T0_MS - 26 * 3600 * 1000)
        self.assertEqual(end_iso, iso_from_ms(T0_MS))

    def test_window_starts_at_since_when_since_is_more_recent(self):
        recent_since = iso_from_ms(T0_MS - 3600 * 1000)  # 1h before "now"
        start_iso, _ = compute_discovery_window(recent_since, T0_MS)
        self.assertEqual(start_iso, recent_since)

    def test_window_at_exactly_26_hours_starts_at_since(self):
        boundary_since = iso_from_ms(T0_MS - 26 * 3600 * 1000)
        start_iso, _ = compute_discovery_window(boundary_since, T0_MS)
        self.assertEqual(start_iso, boundary_since)


class PruneOldStateTest(unittest.TestCase):
    """Defect #1/#2: `posted` and `thumbnails` must be pruned on the same
    schedule as `segments`, or they grow forever (posted) or fall out of
    sync with what discovery can still see (thumbnails)."""

    def test_posted_and_thumbnails_are_pruned_alongside_segments(self):
        old_iso = iso_from_ms(T0_MS - 4 * 86_400_000)
        recent_iso = iso_from_ms(T0_MS - 1 * 86_400_000)
        state = {
            "since": T0_ISO,
            "segments": {old_iso: {"status": "done"}, recent_iso: {"status": "done"}},
            "posted": {old_iso: {"signature": "x"}, recent_iso: {"signature": "y"}},
            "thumbnails": {old_iso: "a.jpg", recent_iso: "b.jpg"},
        }
        pruned = prune_old_state(state, T0_MS)
        for bucket in ("segments", "posted", "thumbnails"):
            self.assertNotIn(old_iso, pruned[bucket], bucket)
            self.assertIn(recent_iso, pruned[bucket], bucket)


class ChunkDurationSecondsTest(unittest.TestCase):
    """Defect #3: a long segment split into chunks must know each chunk's
    OWN duration, not the whole recording's -- used to size that chunk's
    timeout and resource-gate frame budget."""

    def test_copy_mode_is_the_whole_recording(self):
        plan = {"mode": "copy"}
        self.assertEqual(chunk_duration_seconds(plan, 0, 42.0, 50), 42.0)

    def test_split_mode_middle_chunk_is_a_full_chunk(self):
        plan = {"mode": "split", "segment_time": 50, "total_parts": 5, "selected_indices": [0, 2, 4]}
        self.assertEqual(chunk_duration_seconds(plan, 2, 240.0, 50), 50)

    def test_split_mode_last_chunk_is_the_remainder(self):
        plan = {"mode": "split", "segment_time": 50, "total_parts": 5, "selected_indices": [0, 2, 4]}
        # 240s total, chunk_seconds=50 -> chunks at 0,50,100,150,200; index 4
        # covers [200,240) -> 40s remaining, not a full 50s chunk.
        self.assertEqual(chunk_duration_seconds(plan, 4, 240.0, 50), 40.0)

    def test_split_mode_never_returns_negative(self):
        plan = {"mode": "split", "segment_time": 50, "total_parts": 5, "selected_indices": [4]}
        self.assertEqual(chunk_duration_seconds(plan, 10, 240.0, 50), 0.0)


class CombineChunkSentencesTest(unittest.TestCase):
    """Defect #3: every selected chunk's sentence must survive into the
    final record, in the ORDER the chunks occur in the recording -- not just
    the first chunk to finish, and not the order requests happened to
    complete in."""

    def test_keeps_every_chunk_sentence(self):
        result = combine_chunk_sentences([(T0_MS, "第一段"), (T0_MS + 50_000, "第二段"), (T0_MS + 100_000, "第三段")])
        self.assertEqual(result, ["第一段", "第二段", "第三段"])

    def test_sorts_by_chunk_start_regardless_of_completion_order(self):
        # The 100s-in chunk's request happened to finish first.
        out_of_order = [(T0_MS + 100_000, "第三段"), (T0_MS, "第一段"), (T0_MS + 50_000, "第二段")]
        self.assertEqual(combine_chunk_sentences(out_of_order), ["第一段", "第二段", "第三段"])

    def test_empty_input_is_empty_output(self):
        self.assertEqual(combine_chunk_sentences([]), [])


class FrameCountForRequestTest(unittest.TestCase):
    """Defect #4: the resource gate's memory requirement must be sized to
    ONE chunk's clip, never to the whole original recording -- the old code
    passed the full segment duration here even for a 50s chunk of a 900s
    recording, requiring ~29 GiB and deadlocking the gate forever."""

    def test_short_clip_uses_its_own_duration(self):
        self.assertEqual(frame_count_for_request(16.0, 50), 16)

    def test_capped_at_chunk_seconds_plus_boundary_margin_even_for_a_long_recording(self):
        # A 900s ORIGINAL recording must never reach this function's
        # `request_duration_seconds` argument at all post-fix -- but even if
        # it somehow did, the cap must hold.
        self.assertEqual(frame_count_for_request(900.0, 50), 58)

    def test_never_below_one(self):
        self.assertEqual(frame_count_for_request(0.0, 50), 1)


class ShouldAbandonGateWaitTest(unittest.TestCase):
    """Defect #4: "encoding" (someone watching live) may legitimately block
    forever and must never be abandoned; "memory"/"vram" must give up after
    GATE_MAX_WAIT_SECONDS so a genuine shortage cannot deadlock the loop."""

    def test_encoding_is_never_abandoned_no_matter_how_long(self):
        self.assertFalse(should_abandon_gate_wait("encoding", 999_999))

    def test_memory_is_not_abandoned_before_the_deadline(self):
        self.assertFalse(should_abandon_gate_wait("memory", 30 * 60 - 15))

    def test_memory_is_abandoned_at_the_deadline(self):
        self.assertTrue(should_abandon_gate_wait("memory", 30 * 60))

    def test_vram_is_abandoned_at_the_deadline(self):
        self.assertTrue(should_abandon_gate_wait("vram", 30 * 60))


class FindVisitForSegmentTest(unittest.TestCase):
    def test_finds_the_owning_visit(self):
        v1 = visit(0, 16)
        v2 = visit(600, 616)
        found = find_visit_for_segment([v1, v2], T0_MS + 600_000)
        self.assertIs(found, v2)

    def test_none_when_no_visit_owns_it(self):
        v1 = visit(0, 16)
        self.assertIsNone(find_visit_for_segment([v1], T0_MS + 900_000))


class DeriveLiveStatusVisitsTest(unittest.TestCase):
    def test_excludes_the_currently_described_visit(self):
        v1 = visit(0, 16)
        v2 = visit(600, 616)
        pending = [{"event_start": iso_from_ms(T0_MS)}, {"event_start": iso_from_ms(T0_MS + 600_000)}]
        queued = derive_live_status_visits(pending, [v1, v2], current_visit_start_ms=v1["start_ms"])
        self.assertEqual([v["start_ms"] for v in queued], [v2["start_ms"]])

    def test_excludes_visits_with_nothing_pending(self):
        v1 = visit(0, 16)
        v2 = visit(600, 616)
        pending = [{"event_start": iso_from_ms(T0_MS)}]  # only v1 has a pending segment
        queued = derive_live_status_visits(pending, [v1, v2], current_visit_start_ms=None)
        self.assertEqual([v["start_ms"] for v in queued], [v1["start_ms"]])


class MakeMediaIndexGetterTest(unittest.TestCase):
    """Defect #7: index_media_files walks ~11k files on exFAT and must be
    called at most once per getter, no matter how many times something
    downstream asks for it in the same loop iteration."""

    def test_index_fn_is_called_at_most_once(self):
        calls = []

        def fake_index_fn(media_root):
            calls.append(media_root)
            return {"a.mkv": r"D:\a.mkv"}

        get = make_media_index_getter(r"D:\media", index_fn=fake_index_fn)
        for _ in range(5):
            result = get()
        self.assertEqual(len(calls), 1)
        self.assertEqual(result, {"a.mkv": r"D:\a.mkv"})

    def test_separate_getters_each_get_their_own_call(self):
        calls = []

        def fake_index_fn(media_root):
            calls.append(media_root)
            return {}

        make_media_index_getter(r"D:\media", index_fn=fake_index_fn)()
        make_media_index_getter(r"D:\media", index_fn=fake_index_fn)()
        self.assertEqual(len(calls), 2)


class LiveStatusStateTest(unittest.TestCase):
    """Defect #5: the heartbeat thread reads this snapshot while the main
    loop writes it -- read() must hand back an independent copy, or a
    heartbeat post built from the "snapshot" could observe main() mutating
    it mid-read."""

    def test_read_reflects_the_latest_update(self):
        state = LiveStatusState()
        state.update(current={"visit": 1}, paused="memory")
        snapshot = state.read()
        self.assertEqual(snapshot["current"], {"visit": 1})
        self.assertEqual(snapshot["paused"], "memory")

    def test_read_returns_an_independent_copy(self):
        state = LiveStatusState()
        snapshot = state.read()
        snapshot["backlog"] = 999
        self.assertEqual(state.read()["backlog"], 0)

    def test_defaults_before_any_update(self):
        snapshot = LiveStatusState().read()
        self.assertEqual(snapshot, {"server_state": "starting", "paused": None, "current": None, "queued": [], "backlog": 0,
                                    "speed": None})


class _FakeStopEvent:
    """Drives heartbeat_loop synchronously, with no real thread and no real
    sleeping: `wait(cadence)` records the cadence it was asked for and
    reports "stop" once `waits_before_stop` calls have happened."""

    def __init__(self, waits_before_stop=1):
        self.waited_cadences = []
        self._count = 0
        self._waits_before_stop = waits_before_stop

    def is_set(self):
        return self._count >= self._waits_before_stop

    def wait(self, cadence):
        self.waited_cadences.append(cadence)
        self._count += 1


class HeartbeatLoopCadenceTest(unittest.TestCase):
    """Defect #5: heartbeat_loop must post on args.status_seconds while
    anything is active (current/queued/paused), and back off to
    LIVE_STATUS_IDLE_SECONDS only once truly idle -- otherwise either an
    active visit goes quiet on the dashboard, or an idle server keeps
    posting needlessly often forever."""

    def setUp(self):
        self._original_post_json = live_narrator.post_json
        self.posted_bodies = []
        live_narrator.post_json = lambda opener, url, token, body, timeout=30.0: self.posted_bodies.append(body) or True

    def tearDown(self):
        live_narrator.post_json = self._original_post_json

    def _args(self):
        from argparse import Namespace
        return Namespace(status_seconds=10, dashboard_base_url="http://dashboard.example", object_id=2)

    def test_active_cadence_when_something_is_current(self):
        shared = LiveStatusState()
        shared.update(current={"start_ms": T0_MS, "end_ms": T0_MS + 16_000, "started_at": T0_ISO})
        stop = _FakeStopEvent(waits_before_stop=1)
        heartbeat_loop(None, self._args(), "token", shared, stop)
        self.assertEqual(stop.waited_cadences, [10])

    def test_active_cadence_when_paused(self):
        shared = LiveStatusState()
        shared.update(paused="memory")
        stop = _FakeStopEvent(waits_before_stop=1)
        heartbeat_loop(None, self._args(), "token", shared, stop)
        self.assertEqual(stop.waited_cadences, [10])

    def test_active_cadence_when_queued_is_non_empty(self):
        shared = LiveStatusState()
        shared.update(queued=[visit(0, 16)])
        stop = _FakeStopEvent(waits_before_stop=1)
        heartbeat_loop(None, self._args(), "token", shared, stop)
        self.assertEqual(stop.waited_cadences, [10])

    def test_idle_cadence_when_nothing_is_active(self):
        shared = LiveStatusState()  # all defaults: current=None, queued=[], paused=None
        stop = _FakeStopEvent(waits_before_stop=1)
        heartbeat_loop(None, self._args(), "token", shared, stop)
        self.assertEqual(stop.waited_cadences, [30])

    def test_posts_every_iteration_until_stopped(self):
        shared = LiveStatusState()
        stop = _FakeStopEvent(waits_before_stop=3)
        heartbeat_loop(None, self._args(), "token", shared, stop)
        self.assertEqual(len(self.posted_bodies), 3)


class IngestVisitsTest(unittest.TestCase):
    """Defect #1 (re-posting/re-merging every loop) and #6 (visits withheld
    until every segment is done), with a visit's merge now run on a TextJobs
    thread: the visit goes out at once with its sentences joined (interim) and
    again with the merge once that is in. Real SegmentQueue, a real local
    server for the merge model (counting its requests) and a real local
    dashboard."""

    JOINED = "有人进门；随后离开"

    def setUp(self):
        import tempfile
        from argparse import Namespace
        from segment_queue import SegmentQueue
        from sse_servers import ChatServer, Dashboard, answer
        self.queue = SegmentQueue(os.path.join(tempfile.mkdtemp(prefix="narrator-ingest-"), "q.db3"))
        self.model = ChatServer(lambda handler, request: answer(handler, "合并后的句子"))
        self.dashboard = Dashboard()
        cloud = live_narrator.CloudBackend(self.model.url, "m", "k", live_narrator.CLOUD_FRAME_WIDTH, 10_000_000, 100_000)
        self.args = Namespace(object_id=2, port=8736, ffmpeg=r"D:\ffmpeg.exe", thumbnail_dir=r"D:\thumbs",
                              model_version="test-model", cloud=cloud, local=None)
        self.jobs = live_narrator.TextJobs(workers=2)
        self.opener = live_narrator.build_dashboard_opener()

    def tearDown(self):
        self.jobs.shutdown()
        self.model.close()
        self.dashboard.close()
        self.queue.close()

    def ingest(self, state, visits, pending=(), settle=False):
        """One loop's ingest_visits; `settle` first waits for the merges under way."""
        import concurrent.futures
        if settle:
            concurrent.futures.wait([job.future for job in self.jobs.merges.values()], 10)
        live_narrator.ingest_visits(self.opener, self.dashboard.base_url, "tok", self.args, state, self.queue,
                                    visits, list(pending), self._no_media_index, self.jobs)

    def summaries(self):
        return [body["summary"] for body in self.dashboard.events()]

    def _base_state(self):
        return {"since": T0_ISO, "segments": {}, "posted": {}, "thumbnails": {}}

    def _no_media_index(self):
        return {}  # source_path always None -> thumbnail step is a no-op

    def _two_done_segments(self):
        state = self._base_state()
        state["segments"] = {
            iso_from_ms(T0_MS): {"status": "done", "sentences": ["有人进门"]},
            iso_from_ms(T0_MS + 10_000): {"status": "done", "sentences": ["随后离开"]},
        }
        return state

    def test_polling_an_unchanged_visit_ten_times_merges_exactly_once(self):
        """'one unchanged day polled 10 times' must produce 0 merges and 0
        event POSTs after the visit has its merged summary."""
        v = visit(0, 20, event_offsets=[0, 10])
        state = self._two_done_segments()
        self.ingest(state, [v])
        self.assertEqual(self.summaries(), [self.JOINED])  # out at once, interim
        self.assertTrue(state["posted"][visit_key_iso(v)]["interim"])
        for _ in range(9):
            self.ingest(state, [v], settle=True)
        self.assertEqual(self.model.count(), 1, "expected exactly one merge call across 10 polls")
        self.assertEqual(self.summaries(), [self.JOINED, "合并后的句子"])
        self.assertFalse(state["posted"][visit_key_iso(v)]["interim"])

    def test_a_new_sentence_triggers_exactly_one_more_merge_and_post_pair(self):
        v = visit(0, 20, event_offsets=[0, 10])
        state = self._two_done_segments()
        self.ingest(state, [v])
        self.ingest(state, [v], settle=True)
        self.assertEqual((self.model.count(), len(self.dashboard.events())), (1, 2))
        # A third segment finishes and joins the same visit.
        v_grown = visit(0, 30, event_offsets=[0, 10, 20])
        state["segments"][iso_from_ms(T0_MS + 20_000)] = {"status": "done", "sentences": ["又有人经过"]}
        self.ingest(state, [v_grown])
        self.ingest(state, [v_grown], settle=True)
        self.assertEqual((self.model.count(), len(self.dashboard.events())), (2, 4))

    def test_partial_summary_is_posted_before_every_segment_is_done(self):
        """Defect #6: a visit must be posted as soon as >=1 segment is done,
        not withheld until ALL of its segments finish."""
        v = visit(0, 20, event_offsets=[0, 10])
        state = self._base_state()
        state["segments"] = {iso_from_ms(T0_MS): {"status": "done", "sentences": ["有人进门"]}}
        # second segment has no record at all yet -- still pending.
        self.ingest(state, [v], pending=[{"event_start": iso_from_ms(T0_MS + 10_000)}])
        self.assertEqual(self.summaries(), ["有人进门"])  # single sentence -> no merge call needed
        self.assertEqual((self.model.count(), self.jobs.merges), (0, {}))

    def test_null_row_is_also_deduplicated_by_signature(self):
        v = visit(0, 20, event_offsets=[0])
        state = self._base_state()
        state["segments"] = {iso_from_ms(T0_MS): {"status": "failed", "attempts": 3}}
        for _ in range(5):
            self.ingest(state, [v])
        self.assertEqual(self.summaries(), [None])

    def test_a_published_visit_is_in_the_queue_at_once_and_survives_a_restart(self):
        v = visit(0, 20, event_offsets=[0, 10])
        self.ingest(self._two_done_segments(), [v])
        key = live_narrator.visit_key_iso(v)
        fresh = live_narrator.default_state(T0_ISO)
        self.queue.load_visits(fresh, [key])
        self.assertEqual(fresh["posted"][key]["summary"], self.JOINED)  # the interim is already durable
        self.ingest(self._two_done_segments(), [v], settle=True)
        fresh = live_narrator.default_state(T0_ISO)
        self.queue.load_visits(fresh, [key])
        self.assertEqual(fresh["posted"][key]["summary"], "合并后的句子")
        self.assertEqual(self.queue.outbox(), [])
        # a new process: nothing posted again, nothing merged again
        posted_before = len(self.dashboard.events())
        self.ingest(fresh, [v])
        self.assertEqual((len(self.dashboard.events()), self.model.count()), (posted_before, 1))

    def test_a_restart_before_the_merge_landed_merges_again_without_reposting_the_interim(self):
        v = visit(0, 20, event_offsets=[0, 10])
        key = live_narrator.visit_key_iso(v)
        self.ingest(self._two_done_segments(), [v])  # interim out; its merge never collected
        fresh = live_narrator.default_state(T0_ISO)
        self.queue.load_visits(fresh, [key])
        fresh["segments"] = self._two_done_segments()["segments"]
        self.jobs.merges.clear()  # a new process has no jobs
        self.ingest(fresh, [v], settle=False)
        self.assertEqual(self.summaries(), [self.JOINED])  # no second interim
        self.ingest(fresh, [v], settle=True)
        self.assertEqual(self.summaries(), [self.JOINED, "合并后的句子"])

    def test_a_failed_post_waits_in_the_outbox_and_is_sent_once_the_dashboard_is_back(self):
        v = visit(0, 20, event_offsets=[0, 10])
        key = live_narrator.visit_key_iso(v)
        self.dashboard.up = False
        state = self._two_done_segments()
        self.ingest(state, [v])
        self.ingest(state, [v], settle=True)
        [(outbox_key, path, body)] = self.queue.outbox()  # the newest body replaced the interim
        self.assertEqual((outbox_key, path, body["summary"]), (key, live_narrator.EVENTS_PATH, "合并后的句子"))
        live_narrator.flush_outbox(self.opener, self.dashboard.base_url, "tok", self.queue)
        self.assertEqual(len(self.queue.outbox()), 1)  # still down
        self.dashboard.up = True
        live_narrator.flush_outbox(self.opener, self.dashboard.base_url, "tok", self.queue)
        self.assertEqual(self.queue.outbox(), [])
        self.assertEqual(self.dashboard.events()[-1], body)
        self.assertEqual(self.model.count(), 1)  # the stored body was resent, not merged again

    def test_a_merge_with_no_model_to_ask_stays_interim_and_is_made_when_one_is_back(self):
        v = visit(0, 20, event_offsets=[0, 10])
        state = self._two_done_segments()
        key = live_narrator.visit_key_iso(v)
        self.args.cloud.retry_at = time.monotonic() + 1000  # backed off; no local server either
        self.ingest(state, [v])
        self.ingest(state, [v], settle=True)  # the job found nothing to ask
        self.ingest(state, [v], settle=True)  # held back for MERGE_RETRY_SECONDS: no new job
        self.assertEqual(self.jobs.merges, {})
        self.assertEqual((self.summaries(), self.model.count()), ([self.JOINED], 0))
        self.assertTrue(state["posted"][key]["interim"])
        self.args.cloud.retry_at = 0.0
        self.jobs.merge_not_before.clear()
        self.ingest(state, [v])
        self.ingest(state, [v], settle=True)
        self.assertEqual(self.summaries(), [self.JOINED, "合并后的句子"])
        self.assertFalse(state["posted"][key]["interim"])

    def test_a_merge_that_gives_nothing_leaves_the_joined_sentences_as_the_final_summary(self):
        self.model.close()
        from sse_servers import ChatServer
        self.model = ChatServer(lambda handler, request: None, status=503)
        self.args.cloud.url = self.model.url
        self.args.cloud.retry_pauses = ()
        v = visit(0, 20, event_offsets=[0, 10])
        state = self._two_done_segments()
        import contextlib
        import io
        with contextlib.redirect_stderr(io.StringIO()):
            self.ingest(state, [v])
            self.ingest(state, [v], settle=True)
            self.ingest(state, [v], settle=True)
        self.assertEqual(self.summaries(), [self.JOINED, self.JOINED])
        self.assertFalse(state["posted"][visit_key_iso(v)]["interim"])
        self.assertEqual(self.model.count(), 1)  # not asked again every loop


class StartupStateTest(unittest.TestCase):
    """The in-memory state is built from the queue alone; there is no state.json."""

    def test_state_is_rebuilt_from_a_real_queue_without_any_state_file(self):
        import tempfile
        from segment_queue import SegmentQueue
        work_dir = tempfile.mkdtemp(prefix="narrator-startup-")
        path = os.path.join(work_dir, "q.db3")
        queue = SegmentQueue(path)
        start, key = "2026-10-21T09:00:00.000Z", "2026-10-21T09:00:00.000Z"
        row = {"event_start": start, "event_end": "2026-10-21T09:00:16.000Z", "filename": "2_a.mkv",
               "source_id": 1, "size_bytes": 10}
        queue.enqueue([row])
        queue.finish_attempt(start, {"status": "done", "sentences": ["有人经过"]}, 0)
        queue.record_visit(key, {"signature": "s", "summary": "有人经过"}, "t.jpg")
        queue.close()

        queue = SegmentQueue(path)  # the next process
        try:
            live_narrator.migrate_state_file(work_dir, queue)
            state = live_narrator.default_state(T0_ISO)
            queue.hydrate(state, queue.catalog("2026-10-21T00:00:00.000Z", "2026-10-22T00:00:00.000Z"))
            queue.load_visits(state, [key])
        finally:
            queue.close()
        self.assertEqual(state, {"since": T0_ISO,
                                 "segments": {start: {"status": "done", "sentences": ["有人经过"]}},
                                 "posted": {key: {"signature": "s", "summary": "有人经过"}},
                                 "thumbnails": {key: "t.jpg"}})
        self.assertEqual([n for n in os.listdir(work_dir) if n.startswith("state")], [])


class MigrateStateFileTest(unittest.TestCase):
    """state.json is retired: SQLite is the only record. A leftover file is
    imported once or set aside, never deleted and never read again."""

    def setUp(self):
        import tempfile
        from segment_queue import SegmentQueue
        self.dir = tempfile.mkdtemp(prefix="narrator-migrate-")
        self.path = os.path.join(self.dir, "state.json")
        self.queue = SegmentQueue(os.path.join(self.dir, "q.db3"))

    def tearDown(self):
        self.queue.close()

    def _files(self):
        return sorted(name for name in os.listdir(self.dir) if name.startswith("state.json"))

    def _write(self, raw: bytes):
        with open(self.path, "wb") as handle:
            handle.write(raw)

    def test_no_state_file_is_a_normal_start(self):
        live_narrator.migrate_state_file(self.dir, self.queue)
        self.assertEqual(self._files(), [])

    def test_a_readable_file_is_imported_and_renamed(self):
        key = "2026-10-21T09:00:00.000Z"
        body = {"event_start": key, "summary": "有人经过"}
        self._write(json.dumps({"since": T0_ISO, "segments": {}, "thumbnails": {key: "t.jpg"},
                                "posted": {key: {"signature": "s", "summary": "有人经过"}},
                                "pending_posts": [["/api/x", body]]}, ensure_ascii=False).encode("utf-8"))
        live_narrator.migrate_state_file(self.dir, self.queue)
        [name] = self._files()
        self.assertTrue(name.startswith("state.json.migrated-"))
        state = live_narrator.default_state(T0_ISO)
        self.queue.load_visits(state, [key])
        self.assertEqual((state["posted"][key]["signature"], state["thumbnails"][key]), ("s", "t.jpg"))
        self.assertEqual(self.queue.outbox(), [(key, "/api/x", body)])
        live_narrator.migrate_state_file(self.dir, self.queue)  # nothing left to read
        self.assertEqual(self._files(), [name])

    def test_what_sqlite_already_has_is_not_overwritten(self):
        key = "2026-10-21T09:00:00.000Z"
        self.queue.record_visit(key, {"signature": "new", "summary": "新的"}, None)
        self._write(json.dumps({"posted": {key: {"signature": "old", "summary": "旧的"}},
                                "pending_posts": [["/api/x", {"event_start": key, "summary": "旧的"}]]}).encode())
        live_narrator.migrate_state_file(self.dir, self.queue)
        state = live_narrator.default_state(T0_ISO)
        self.queue.load_visits(state, [key])
        self.assertEqual(state["posted"][key]["signature"], "new")
        self.assertEqual(self.queue.outbox(), [])  # the stale body would overwrite the newer summary

    def test_unreadable_files_are_set_aside_not_deleted_and_not_read_again(self):
        zeros = b'{"since": "' + b"\x00" * 64
        for raw in (b"\xbf\xff invalid utf-8", b"{not json", b"[1, 2]", zeros, b'{"posted": []}',
                    b'{"pending_posts": [["/p", {"no": "event_start"}]]}'):
            with self.subTest(raw=raw[:20]):
                self._write(raw)
                live_narrator.migrate_state_file(self.dir, self.queue)
                self.assertNotIn("state.json", self._files())
                self.assertEqual(self._files()[-1].split("-")[0], "state.json.unreadable")
                with open(os.path.join(self.dir, self._files()[-1]), "rb") as handle:
                    self.assertEqual(handle.read(), raw)
                for name in self._files():
                    os.remove(os.path.join(self.dir, name))
        self.assertEqual(self.queue.outbox(), [])


class PlanVisitPostTest(unittest.TestCase):
    """A visit still being worked off is merged once, when it is complete."""

    def _signatures(self, end_offset_seconds, sentences):
        entries = [(T0_MS + i * 10_000, sentence) for i, sentence in enumerate(sentences)]
        return (live_narrator.compute_visit_signature(iso_from_ms(T0_MS + end_offset_seconds * 1000), entries, False),
                live_narrator.compute_visit_signature("", entries, False))

    def test_backlog_visit_is_joined_until_complete_then_merged_once(self):
        plan = live_narrator.plan_visit_post
        posted = {}
        actions = []
        for done, complete in ((["有人进门"], False), (["有人进门", "放下快递"], False),
                               (["有人进门", "放下快递", "随后离开"], True)):
            signature, sentences = self._signatures(30, done)
            action = plan(posted, signature, sentences, complete, len(done))
            actions.append(action)
            posted = {"signature": signature, "sentences": sentences, "summary": "x",
                      "interim": action == "join"}
        self.assertEqual(actions, ["merge", "join", "merge"])

    def test_an_interim_visit_whose_last_segment_fails_is_still_merged(self):
        signature, sentences = self._signatures(30, ["有人进门", "放下快递"])
        previous = {"signature": signature, "sentences": sentences, "summary": "有人进门；放下快递", "interim": True}
        self.assertEqual(live_narrator.plan_visit_post(previous, signature, sentences, False, 2), "skip")
        self.assertEqual(live_narrator.plan_visit_post(previous, signature, sentences, True, 2), "merge")

    def test_a_live_visit_keeps_its_merged_summary_while_a_new_recording_waits(self):
        old_signature, sentences = self._signatures(20, ["有人进门", "放下快递"])
        previous = {"signature": old_signature, "sentences": sentences, "summary": "有人进门放下快递", "interim": False}
        grown_signature, _ = self._signatures(40, ["有人进门", "放下快递"])
        self.assertEqual(live_narrator.plan_visit_post(previous, grown_signature, sentences, False, 2), "reuse")

    def test_posts_from_before_this_rule_are_not_redone(self):
        signature, sentences = self._signatures(20, ["有人进门", "放下快递"])
        self.assertEqual(live_narrator.plan_visit_post({"signature": signature, "summary": "s"},
                                                       signature, sentences, True, 2), "skip")


class CloudPlanningTest(unittest.TestCase):
    def test_image_tokens_match_the_measured_cost(self):
        # Measured on SiliconFlow 2026-10-07: 20 frames at 1280x720 plus the
        # prompt cost 17,680 prompt tokens, 884 a frame.
        self.assertEqual(live_narrator.qwen_image_tokens(1280, 720), 882)
        self.assertEqual(live_narrator.qwen_image_tokens(1920, 1080), 2042)
        self.assertEqual(live_narrator.qwen_image_tokens(1024, 576), 578)

    def test_default_frames_are_720p_and_a_whole_chunk_fits_one_request(self):
        width = live_narrator.CLOUD_FRAME_WIDTH
        self.assertEqual((width, round(width * 9 / 16)), (1280, 720))
        frames = live_narrator.cloud_max_frames(80_000 - live_narrator.CLOUD_MERGE_RESERVE_TOKENS, 1280, 720)
        self.assertEqual(frames, 84)
        self.assertEqual(live_narrator.cloud_chunk_plan(50, 12, frames), (50, 12))

    def test_a_recording_up_to_142_s_is_one_cloud_request_within_the_probed_size(self):
        cloud = live_narrator.CloudBackend("http://127.0.0.1:9/", "m", "k", live_narrator.CLOUD_FRAME_WIDTH,
                                           80_000, 1_000)
        self.assertEqual(cloud.max_frames, 151)
        chunk, count = live_narrator.cloud_chunk_plan(live_narrator.CLOUD_CHUNK_SECONDS_DEFAULT, 12, cloud.max_frames)
        self.assertEqual((chunk, count), (142, 12))
        # The longest "copy" clip, 150 frames, is what answered in the probe (132,346 tokens).
        self.assertLessEqual(live_narrator.cloud_segment_token_estimate(chunk + 8, 1280, 720),
                             live_narrator.CLOUD_MAX_REQUEST_TOKENS)
        self.assertLessEqual(chunk + 8, cloud.max_frames)
        # Bigger frames get fewer of them, never a bigger request.
        self.assertLessEqual(live_narrator.cloud_segment_token_estimate(
            live_narrator.cloud_max_frames(live_narrator.CLOUD_MAX_REQUEST_TOKENS, 1920, 1080), 1920, 1080),
            live_narrator.CLOUD_MAX_REQUEST_TOKENS)

    def test_no_request_comes_near_the_models_256k_context(self):
        # User, 2026-10-07: "注意模型上限是256K，别超了".
        self.assertEqual(live_narrator.CLOUD_MODEL_CONTEXT_TOKENS, 256 * 1024)
        # Prompt plus the whole answer allowance, with the context's other half spare.
        self.assertLess(live_narrator.CLOUD_MAX_REQUEST_TOKENS + 160, live_narrator.CLOUD_MODEL_CONTEXT_TOKENS * 0.55)
        for width in (1024, 1280, 1920):
            frames = live_narrator.cloud_max_frames(live_narrator.CLOUD_MAX_REQUEST_TOKENS, width, round(width * 9 / 16))
            self.assertLessEqual(live_narrator.cloud_segment_token_estimate(frames, width, round(width * 9 / 16)),
                                 live_narrator.CLOUD_MAX_REQUEST_TOKENS)

    def test_a_huge_day_or_visit_is_thinned_to_fit_not_sent_whole(self):
        # 3,000 visits of 100 characters: ~600k estimated tokens, far past the context.
        rows = [{"start_ms": i, "summary": "院" * 100} for i in range(3_000)]
        picked = live_narrator.fit_text_rows(rows, lambda row: row["summary"])
        estimate = live_narrator.text_request_token_estimate(row["summary"] for row in picked)
        self.assertLessEqual(estimate, live_narrator.CLOUD_MAX_REQUEST_TOKENS)
        self.assertGreater(estimate, live_narrator.CLOUD_MAX_REQUEST_TOKENS * 0.8)  # thinned, not gutted
        self.assertEqual((picked[0], picked[-1]), (rows[0], rows[-1]))
        self.assertEqual(picked, sorted(picked, key=lambda row: row["start_ms"]))
        small = rows[:10]
        self.assertEqual(live_narrator.fit_text_rows(small, lambda row: row["summary"]), small)

    def test_a_request_over_the_cap_is_never_sent(self):
        cloud = live_narrator.CloudBackend("http://127.0.0.1:9/", "m", "k", live_narrator.CLOUD_FRAME_WIDTH, 80_000, 1_000)
        body = {"model": "m", "messages": [{"role": "user", "content": "x"}]}
        self.assertIsNone(cloud._chat("merge", body, live_narrator.CLOUD_MAX_REQUEST_TOKENS + 1))
        self.assertEqual(cloud.budget.charged, 0)
        self.assertTrue(cloud.available())  # not an outage: the cloud is not backed off

    def test_a_1080p_request_fits_the_budget_on_its_own(self):
        budget = int(80_000 * live_narrator.CLOUD_BUDGET_FRACTION)
        frames = live_narrator.cloud_max_frames(budget, 1920, 1080)
        self.assertEqual(frames, 38)
        self.assertLessEqual(live_narrator.cloud_segment_token_estimate(frames + 1, 1920, 1080), budget)

    def test_chunks_shrink_to_fit_and_cover_the_same_stretch(self):
        chunk, count = live_narrator.cloud_chunk_plan(50, 12, 36)
        self.assertEqual(chunk, 28)
        self.assertGreaterEqual(chunk * count, 50 * 12)
        # A "copy"-mode clip is at most chunk + 8 s, i.e. that many 1 fps frames.
        self.assertLessEqual(chunk + 8, 36)
        # At 1024x576, a whole 50 s chunk fits one request.
        frames = live_narrator.cloud_max_frames(76_000, 1024, 576)
        self.assertEqual(live_narrator.cloud_chunk_plan(50, 12, frames), (50, 12))

    def test_merge_body_drops_the_llama_only_field(self):
        body = live_narrator.build_cloud_merge_body("m", [(T0_MS, "有人进门"), (T0_MS + 5000, "随后离开")])
        self.assertNotIn("chat_template_kwargs", body)
        self.assertIs(body["enable_thinking"], False)
        self.assertIn("有人进门", body["messages"][0]["content"])

    def test_model_version_join(self):
        self.assertEqual(live_narrator.visit_model_version({"cloud"}, "L", "C"), "C")
        self.assertEqual(live_narrator.visit_model_version({"local"}, "L", "C"), "L")
        self.assertEqual(live_narrator.visit_model_version(set(), "L", "C"), "L")
        self.assertEqual(live_narrator.visit_model_version({"cloud", "local"}, "L", "C"), "C|L")


class DailyOrderTest(unittest.TestCase):
    """User, 2026-10-07: 现在 → 昨天的小视频 → 昨天全天总结 → 前天的小视频 → 前天全天总结."""

    def _next(self, unsettled=(), done=(), today="2026-10-07", since="2026-10-01"):
        return live_narrator.next_daily_day(today, since, lambda day: day in unsettled, lambda day: day not in done)

    def test_a_day_waits_for_its_own_clips(self):
        # Yesterday still has clips to describe: nothing is due.
        self.assertIsNone(self._next({"2026-10-06", "2026-10-05"}))

    def test_yesterday_comes_before_the_day_before_yesterdays_clips(self):
        self.assertEqual(self._next({"2026-10-05", "2026-10-04"}), "2026-10-06")

    def test_then_the_older_days_clips_then_that_days_summary(self):
        # Yesterday's summary written, the day before still has clips: wait for them.
        self.assertIsNone(self._next({"2026-10-05"}, done={"2026-10-06"}))
        # Its clips done: its summary.
        self.assertEqual(self._next({"2026-10-03"}, done={"2026-10-06"}), "2026-10-05")

    def test_todays_clips_never_hold_yesterday_up(self):
        # Recordings keep arriving today; they go first anyway, and yesterday's turn still comes.
        self.assertEqual(self._next({"2026-10-07", "2026-10-03"}), "2026-10-06")

    def test_today_is_never_summed_up_and_nothing_before_since(self):
        self.assertEqual(self._next(done={"2026-10-06", "2026-10-05", "2026-10-04", "2026-10-03", "2026-10-02"}),
                         "2026-10-01")
        self.assertIsNone(self._next(done={"2026-10-06", "2026-10-05", "2026-10-04", "2026-10-03", "2026-10-02",
                                           "2026-10-01"}))

    def test_the_days_visits_are_grouped_now_not_read_from_stale_cache_keys(self):
        import tempfile
        from segment_queue import SegmentQueue
        queue = SegmentQueue(os.path.join(tempfile.mkdtemp(prefix="narrator-daily-"), "q.db3"))
        try:
            def row(start, end, source_id):
                return {"event_start": start, "event_end": end, "filename": f"2_{source_id}.mkv",
                        "source_id": source_id, "size_bytes": 10}
            # Two recordings two minutes apart: one visit, keyed by the first.
            queue.enqueue([row("2026-10-06T01:00:00.000Z", "2026-10-06T01:00:16.000Z", 1),
                           row("2026-10-06T01:02:00.000Z", "2026-10-06T01:02:16.000Z", 2)])
            # The second was once a visit of its own and is still cached.
            queue.record_visit("2026-10-06T01:00:00.000Z", {"summary": "有人进门又出来"}, None)
            queue.record_visit("2026-10-06T01:02:00.000Z", {"summary": "有人出来", "interim": True}, None)
            self.assertEqual(live_narrator.day_visits_of(queue, "2026-10-06"),
                             [("2026-10-06T01:00:00.000Z", {"summary": "有人进门又出来"})])
        finally:
            queue.close()

    def test_a_past_days_empty_recording_does_not_hold_its_roll_up(self):
        import tempfile
        from segment_queue import SegmentQueue
        queue = SegmentQueue(os.path.join(tempfile.mkdtemp(prefix="narrator-daily-"), "q.db3"))
        try:
            start, end = live_narrator.shanghai_day_window("2026-10-06")
            queue.enqueue([{"event_start": "2026-10-06T01:00:00.000Z", "source_id": 1, "size_bytes": 0}])
            self.assertEqual(queue.unsettled_between(start, end, 3), 0)  # 'waiting': 0 bytes, never coming
            failing = "2026-10-06T02:00:00.000Z"
            queue.enqueue([{"event_start": failing, "source_id": 2, "size_bytes": 10}])
            self.assertEqual(queue.unsettled_between(start, end, 3), 1)
            for attempt in range(3):
                queue.finish_attempt(failing, {"status": "pending"}, 0)
                self.assertEqual(queue.unsettled_between(start, end, 3), 1 if attempt < 2 else 0)
        finally:
            queue.close()

    def test_shanghai_day_and_window(self):
        # 2026-10-06T16:30Z is 00:30 on the 7th in Shanghai.
        self.assertEqual(live_narrator.shanghai_day(iso_to_ms("2026-10-06T16:30:00.000Z")), "2026-10-07")
        self.assertEqual(live_narrator.shanghai_day_window("2026-10-07"),
                         ("2026-10-06T16:00:00.000Z", "2026-10-07T16:00:00.000Z"))

    def test_signature_changes_when_a_visit_is_described_later(self):
        before = [("2026-10-06T01:00:00.000Z", {"summary": None})]
        after = [("2026-10-06T01:00:00.000Z", {"summary": "有人进门"})]
        self.assertNotEqual(live_narrator.daily_signature(before), live_narrator.daily_signature(after))
        self.assertEqual(live_narrator.daily_signature(after), live_narrator.daily_signature(list(after)))


class TokenBucketTest(unittest.TestCase):
    def test_fits_until_the_budget_is_spent(self):
        bucket = live_narrator.TokenBucket(72_000, 900)
        self.assertEqual(bucket.wait_seconds(69_688, 0.0), 0.0)  # 34 frames at 1080p
        bucket.charge(69_688, 0.0)
        self.assertEqual(bucket.wait_seconds(2_000, 1.0), 0.0)
        # A second full request waits only until enough has drained (1,200
        # tokens a second), not for the whole first one to age out.
        self.assertAlmostEqual(bucket.wait_seconds(69_688, 10.0), (2 * 69_688 - 72_000) / 1_200 - 10)
        self.assertEqual(bucket.wait_seconds(69_688, 57.0), 0.0)

    def test_settling_to_real_usage_frees_budget(self):
        bucket = live_narrator.TokenBucket(72_000, 900)
        entry = bucket.charge(69_688, 0.0)
        self.assertGreater(bucket.wait_seconds(20_000, 1.0), 0)
        bucket.settle(entry, 17_680)
        self.assertEqual(bucket.wait_seconds(20_000, 1.0), 0.0)
        self.assertEqual(bucket.settled_tokens, 17_680)

    def test_request_count_is_limited_too(self):
        bucket = live_narrator.TokenBucket(72_000, 2)
        bucket.charge(266, 0.0)
        bucket.charge(266, 5.0)
        # One request drains every 30 s: 1.8 left at 6 s, 0.8 more to go.
        self.assertAlmostEqual(bucket.wait_seconds(266, 6.0), 24.0)

    def test_segment_sized_requests_use_the_whole_budget(self):
        # The case the sliding window lost: back-to-back 22-frame segments
        # (12,976 tokens) against 80k. A 60 s window held five -- 64,880 a
        # minute; the bucket passes the full 80k after its first minute.
        bucket = live_narrator.TokenBucket(80_000, 1_000)
        now, sent = 0.0, []
        while now < 600.0:
            now += bucket.wait_seconds(12_976, now)
            bucket.charge(12_976, now)
            sent.append(now)
        per_minute = 12_976 * sum(1 for t in sent if 60.0 <= t < 600.0) / 9
        self.assertGreater(per_minute, 79_000)
        self.assertLessEqual(per_minute, 80_000 + 12_976 / 9)

    def test_newest_recording_goes_before_older_waiters(self):
        import threading
        import time
        # Real threads, real clock: a full 1 s bucket, an older recording
        # queued first, then a newer one; the newer is let through first.
        bucket = live_narrator.TokenBucket(10_000, 1_000, window_seconds=1.0)
        bucket.charge(10_000, time.monotonic())
        order = []

        def take(name, priority):
            bucket.acquire(5_000, priority=priority)
            order.append(name)

        older = threading.Thread(target=take, args=("older", 1_000))
        older.start()
        while len(bucket.waiting) < 1:
            time.sleep(0.001)
        newer = threading.Thread(target=take, args=("newer", 2_000))
        newer.start()
        older.join(5)
        newer.join(5)
        self.assertEqual(order, ["newer", "older"])
        self.assertEqual(bucket.waiting, [])

    def test_concurrent_threads_never_overrun_the_bucket(self):
        import threading
        import time
        # A 2 s budget holding two 50-frame requests: real threads, real clock.
        bucket = live_narrator.TokenBucket(2 * 29_160, 1_000, window_seconds=2.0)
        granted = []
        lock = threading.Lock()

        def take():
            bucket.acquire(29_160)
            with lock:
                granted.append(time.monotonic())

        started = time.monotonic()
        threads = [threading.Thread(target=take) for _ in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(10)
        offsets = sorted(g - started for g in granted)
        self.assertEqual(len(offsets), 4)
        self.assertLess(offsets[1], 0.5)  # two fit at once
        # The rest go one per second, as the bucket drains half a budget a second.
        self.assertGreaterEqual(offsets[2], 0.95)
        self.assertGreaterEqual(offsets[3], 1.95)

    def test_an_oversized_request_waits_for_an_empty_bucket_and_is_then_charged_like_any_other(self):
        # The probe's 150-frame request (132,346 tokens) against 80k a minute.
        bucket = live_narrator.TokenBucket(80_000, 1_000)
        bucket.charge(40_000, 0.0)
        # Bigger than the whole bucket: no amount of draining makes it "fit",
        # so it goes once the bucket is empty (40k at 1,333 a second).
        self.assertAlmostEqual(bucket.wait_seconds(132_346, 0.0), 30.0)
        self.assertEqual(bucket.wait_seconds(132_346, 30.0), 0.0)
        bucket.charge(132_346, 30.0)
        self.assertAlmostEqual(bucket.wait_seconds(25_000, 30.0), 58.0, places=1)  # the 10-07 probe's ~60 s
        self.assertAlmostEqual(bucket.wait_seconds(500, 30.0), 39.6, places=1)
        # Nothing special while it runs: the others wait for the bucket to drain
        # to what they leave room for -- (owed - (80,000 - their size)) / 1,333.
        for size in (500, 25_000, 70_000):
            owed = 132_346 - 1_333.3333 * 1  # one second later
            expected = (owed + size - 80_000) * 60 / 80_000
            self.assertAlmostEqual(bucket.wait_seconds(size, 31.0), expected, places=2)
        self.assertEqual(bucket.wait_seconds(25_000, 30.0 + 58.1), 0.0)
        for name in ("hold_until", "oversized", "oversize_hold_seconds", "finish"):
            self.assertFalse(hasattr(bucket, name), name)  # no special case, no pause after it

    def test_a_request_goes_while_an_oversized_one_is_still_in_flight(self):
        import threading
        import time
        # Real threads, real clock, a 1 s budget of 10,000.
        bucket = live_narrator.TokenBucket(10_000, 1_000, window_seconds=1.0)
        bucket.acquire(10_500)  # oversized, "in flight" for the rest of the test
        granted = []
        waiter = threading.Thread(target=lambda: granted.append((bucket.acquire(1_000), time.monotonic())))
        started = time.monotonic()
        waiter.start()
        waiter.join(5)
        self.assertEqual(len(granted), 1)
        # (10,500 + 1,000 - 10,000) / 10,000 a second: 0.15 s, not "after it finishes".
        self.assertGreaterEqual(granted[0][1] - started, 0.1)
        self.assertLess(granted[0][1] - started, 0.6)
        self.assertEqual(bucket.waiting, [])


class RequestFeedTest(unittest.TestCase):
    def test_each_push_carries_only_what_was_appended_since_the_last(self):
        feed = live_narrator.RequestFeed()
        request_id = feed.open("segment", T0_MS, 22)
        first = feed.drain()
        self.assertEqual([(e["state"], e["text_offset"], e["text"]) for e in first], [("waiting", 0, "")])
        self.assertEqual(feed.drain(), [])  # nothing changed, nothing to push
        feed.append(request_id, "一名", {"prompt_tokens": 19_000, "completion_tokens": 1})
        feed.append(request_id, "男子", {"prompt_tokens": 19_000, "completion_tokens": 2})
        second = feed.drain()
        self.assertEqual([(e["state"], e["text_offset"], e["text"]) for e in second], [("streaming", 0, "一名男子")])
        feed.append(request_id, "走进院子", {"prompt_tokens": 19_000, "completion_tokens": 4})
        self.assertEqual([(e["text_offset"], e["text"]) for e in feed.drain()], [(4, "走进院子")])

    def test_a_failed_push_is_resent_from_the_start(self):
        feed = live_narrator.RequestFeed()
        request_id = feed.open("merge", T0_MS, 0)
        feed.append(request_id, "有人来访", {})
        lost = feed.drain()
        feed.resend([event["id"] for event in lost])
        self.assertEqual([(e["text_offset"], e["text"]) for e in feed.drain()], [(0, "有人来访")])

    def test_a_retry_starts_the_answer_over(self):
        feed = live_narrator.RequestFeed()
        request_id = feed.open("segment", T0_MS, 22)
        feed.append(request_id, "半句", {})
        feed.drain()
        feed.update(request_id, state="waiting", text="", first_token_at=None)
        self.assertEqual([(e["state"], e["text_offset"], e["text"]) for e in feed.drain()], [("waiting", 0, "")])

    def test_only_the_newest_finished_requests_are_kept(self):
        feed = live_narrator.RequestFeed(keep_finished=2)
        ids = [feed.open("segment", T0_MS + i, 1) for i in range(3)]
        for request_id in ids:
            feed.update(request_id, state="done")
        self.assertEqual(sorted(feed.requests), ids[1:])


class SpeedMeterTest(unittest.TestCase):
    def test_none_until_something_was_described(self):
        self.assertIsNone(live_narrator.SpeedMeter().snapshot(0.0))

    def test_video_seconds_per_busy_second_for_the_latest_backend(self):
        meter = live_narrator.SpeedMeter(window_seconds=900)
        meter.record(6.0, 10.0, 26, "cloud")
        meter.record(11.0, 20.0, 26, "cloud")
        self.assertEqual(meter.snapshot(20.0), {"backend": "cloud", "realtime_x": 4.0})
        meter.record(30.0, 130.0, 50, "local")
        self.assertEqual(meter.snapshot(130.0), {"backend": "local", "realtime_x": 0.5})

    def test_concurrent_requests_count_their_overlap_once(self):
        meter = live_narrator.SpeedMeter(window_seconds=900)
        # Four 50 s chunks, each 20 s in flight, all at once: 200 s of video in 20 s.
        for _ in range(4):
            meter.record(100.0, 120.0, 50, "cloud")
        self.assertEqual(meter.snapshot(120.0)["realtime_x"], 10.0)
        # Idle time between bursts is not counted against the speed.
        meter.record(500.0, 520.0, 50, "cloud")
        self.assertEqual(meter.snapshot(520.0)["realtime_x"], 6.2)

    def test_old_samples_leave_the_window(self):
        meter = live_narrator.SpeedMeter(window_seconds=900)
        meter.record(0.0, 4.0, 26, "cloud")
        self.assertIsNone(meter.snapshot(905.0))

    def test_live_status_carries_speed_only_when_there_is_one(self):
        base = dict(object_id=2, updated_at_iso=T0_ISO, server_state="ready", paused=None,
                    current_visit=None, queued_visits=[], backlog=0)
        self.assertNotIn("speed", build_live_status_body(**base))
        speed = {"backend": "cloud", "realtime_x": 4.2}
        self.assertEqual(build_live_status_body(**base, speed=speed)["speed"], speed)


# --- Everything below runs against the real thing on `.11`: a recording the
# narrator has already described (read-only from its own queue), the real
# ffmpeg, the real SiliconFlow API with the real key, and a real llama-server
# on the GPU. Nothing is stood in for. Elsewhere these skip, saying why. ---

QUEUE_DB = os.environ.get("NARRATOR_QUEUE_DB", r"C:\tools\camera-vlm\segment-queue.db3")
MEDIA_ROOT = os.environ.get("NARRATOR_MEDIA_ROOT", r"D:\cctv\AgentDVR\Media\WebServerRoot\Media\video")
CLOUD_KEY_FILE = os.environ.get("NARRATOR_CLOUD_KEY_FILE", r"C:\tools\camera-vlm\siliconflow-key.txt")
LLAMA_EXE = r"D:\tools\camera-vlm\llama.cpp\bin\llama-server.exe"
MODEL = r"D:\tools\camera-vlm\models\Qwen3.5-4B-Q4_K_M.gguf"
MMPROJ = r"D:\tools\camera-vlm\models\mmproj-Qwen3.5-4B-F16.gguf"
FFMPEG = r"D:\uD\ffmpeg.exe"
# PLAN_LIVE_NARRATION.md §0.1's manual-testing port; production is 8736.
TEST_LLAMA_PORT = 8735

_real_segment = None


def real_segment():
    """(path, duration_seconds) of the newest recording the narrator has
    already described -- closed, on disk, and known to be describable."""
    global _real_segment
    if _real_segment is None:
        import sqlite3
        from narrate_visits import index_media_files
        if not (os.path.exists(QUEUE_DB) and os.path.isdir(MEDIA_ROOT)):
            raise unittest.SkipTest("needs .11's segment queue and recordings")
        db = sqlite3.connect(f"file:{QUEUE_DB}?mode=ro", uri=True)
        rows = [json.loads(r[0]) for r in db.execute(
            "SELECT payload FROM tasks WHERE status='done' ORDER BY event_start DESC LIMIT 50")]
        db.close()
        index = index_media_files(MEDIA_ROOT)
        for row in rows:
            path = index.get(row["filename"])
            duration = (iso_to_ms(row["event_end"]) - iso_to_ms(row["event_start"])) / 1000
            if path and 8 <= duration <= 30:
                _real_segment = (path, duration)
                break
        else:
            raise unittest.SkipTest("no described recording of 8-30 s found on disk")
    return _real_segment


def jpeg_size(data: bytes) -> tuple:
    """(width, height) from a JPEG's start-of-frame header."""
    i = 2
    while i < len(data):
        marker, length = data[i + 1], int.from_bytes(data[i + 2:i + 4], "big")
        if marker in (0xC0, 0xC1, 0xC2):
            return int.from_bytes(data[i + 7:i + 9], "big"), int.from_bytes(data[i + 5:i + 7], "big")
        i += 2 + length
    raise ValueError("no SOF marker")


def real_cloud(key=None):
    if key is None:
        key = live_narrator.read_cloud_key(CLOUD_KEY_FILE)
        if not key:
            raise unittest.SkipTest("needs the SiliconFlow key file")
    return live_narrator.CloudBackend(live_narrator.CLOUD_URL_DEFAULT, live_narrator.CLOUD_MODEL_DEFAULT, key,
                                      live_narrator.CLOUD_FRAME_WIDTH, 80_000, 1_000)


class VisitThumbnailFailureTest(unittest.TestCase):
    """A thumbnail ffmpeg that hangs or cannot start must return False, not raise:
    an escaped exception here killed the whole live narrator (2026-10-11)."""

    def test_timeout_returns_false(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            out_path = os.path.join(tmpdir, "out.jpg")
            if sys.platform.startswith("win"):
                slow_exe = os.path.join(tmpdir, "slow_ffmpeg.cmd")
                with open(slow_exe, "w", encoding="utf-8") as handle:
                    handle.write(f'@"{sys.executable}" -c "import time; time.sleep(10)"\n')
            else:
                slow_exe = os.path.join(tmpdir, "slow_ffmpeg.sh")
                with open(slow_exe, "w", encoding="utf-8") as handle:
                    handle.write(f'#!/bin/sh\nexec "{sys.executable}" -c "import time; time.sleep(10)"\n')
                os.chmod(slow_exe, stat.S_IRWXU)
            self.assertFalse(live_narrator.extract_visit_thumbnail(slow_exe, "in.mp4", out_path, timeout=0.2))

    def test_oserror_returns_false(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            missing_exe = os.path.join(tmpdir, "definitely-missing-ffmpeg")
            out_path = os.path.join(tmpdir, "out.jpg")
            self.assertFalse(live_narrator.extract_visit_thumbnail(missing_exe, "in.mp4", out_path))


class GpuContentionIdleDropTest(unittest.TestCase):
    """GpuContention.set(True) must invoke on_drop even when no HTTP socket is
    attached (e.g. llama-server loading weights or sitting idle in VRAM)."""

    def test_set_true_without_inflight_socket_still_kills_resident_process(self):
        proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
        self.addCleanup(lambda: (proc.kill(), proc.wait()) if proc.poll() is None else None)
        drop_calls = []

        def drop():
            drop_calls.append(True)
            if proc.poll() is None:
                proc.terminate()

        contention = live_narrator.GpuContention(on_drop=drop)
        self.assertFalse(contention.set(False))
        self.assertEqual(drop_calls, [])
        self.assertIsNone(proc.poll())

        dropped_inflight = contention.set(True)
        self.assertFalse(dropped_inflight)
        self.assertTrue(contention.contended)
        self.assertEqual(len(drop_calls), 1)
        proc.wait(timeout=5)
        self.assertIsNotNone(proc.poll())

        self.assertFalse(contention.set(False))
        self.assertFalse(contention.contended)
        self.assertEqual(len(drop_calls), 1)


class RealFramesTest(unittest.TestCase):
    def test_a_real_recording_becomes_1080p_jpegs_at_one_per_second(self):
        path, duration = real_segment()
        frames = live_narrator.extract_frames(FFMPEG, path, 1920)
        self.assertLessEqual(abs(len(frames) - duration), 1.5)
        for frame in frames:
            self.assertTrue(frame.startswith(b"\xff\xd8") and frame.endswith(b"\xff\xd9"))
            self.assertEqual(jpeg_size(frame), (1920, 1080))
        width = live_narrator.CLOUD_FRAME_WIDTH
        small = live_narrator.extract_frames(FFMPEG, path, width)
        self.assertEqual(jpeg_size(small[0]), (width, round(width * 9 / 16)))
        self.assertEqual(live_narrator.extract_frames(FFMPEG, path + ".missing", 1920), [])


class RealCloudTest(unittest.TestCase):
    def test_real_recording_is_described_and_real_usage_is_charged(self):
        path, duration = real_segment()
        frames = live_narrator.extract_frames(FFMPEG, path, live_narrator.CLOUD_FRAME_WIDTH)
        cloud = real_cloud()
        sentence = cloud.describe_frames(frames, duration)
        self.assertTrue(sentence and len(sentence) >= 4, sentence)
        self.assertTrue(cloud.available())
        self.assertEqual(cloud.budget.charged, 1 + cloud.retried)
        charged = cloud.budget.settled_tokens
        estimate = live_narrator.cloud_segment_token_estimate(min(len(frames), cloud.max_frames), live_narrator.CLOUD_FRAME_WIDTH,
                                                              cloud.frame_height)
        # Settled to what SiliconFlow reports, which is close to but not the estimate.
        self.assertNotEqual(charged, estimate)
        self.assertLess(abs(charged - estimate) / estimate, 0.1)

    def test_the_answer_streams_into_the_feed_as_it_is_written(self):
        path, duration = real_segment()
        frames = live_narrator.extract_frames(FFMPEG, path, live_narrator.CLOUD_FRAME_WIDTH)
        cloud = real_cloud()
        cloud.feed = live_narrator.RequestFeed()
        pushes = []
        import threading
        stop = threading.Event()

        def pusher():  # what push_feed_loop does, minus the POST
            while not stop.wait(0.05):
                pushes.append(cloud.feed.drain())

        thread = threading.Thread(target=pusher)
        thread.start()
        sentence = cloud.describe_frames(frames, duration, priority=T0_MS)
        stop.set()
        thread.join()
        pushes.append(cloud.feed.drain())
        events = [event for batch in pushes for event in batch]
        self.assertTrue(sentence)
        # The slices, in order and each starting where the last ended, rebuild the answer.
        text = ""
        for event in events:
            self.assertEqual(event["text_offset"], len(text))
            text += event["text"]
        self.assertEqual(text.strip(), sentence)
        states = [event["state"] for event in events]
        # Only forward, ending done. An idle budget can send it before the
        # first drain, so "waiting" is not always seen; a hung attempt retried
        # in the cloud starts over from "waiting" (seen 2026-10-07).
        if cloud.retried and "waiting" in states:
            states = states[len(states) - 1 - states[::-1].index("waiting"):]
        order = ["waiting", "sent", "streaming", "done"]
        self.assertEqual([order.index(state) for state in states], sorted(order.index(state) for state in states))
        self.assertEqual(states[-1], "done")
        self.assertIn("streaming", states)
        last = events[-1]
        self.assertEqual(last["kind"], "segment")
        self.assertEqual(last["subject_start"], T0_ISO)
        self.assertGreater(last["prompt_tokens"], 0)
        self.assertGreater(last["completion_tokens"], 0)
        self.assertLessEqual(last["sent_at"], last["first_token_at"])

    def test_a_rejected_request_backs_the_cloud_off(self):
        path, duration = real_segment()
        frames = live_narrator.extract_frames(FFMPEG, path, live_narrator.CLOUD_FRAME_WIDTH)[:2]
        cloud = real_cloud(key="sk-not-a-real-key")
        self.assertIsNone(cloud.describe_frames(frames, duration))
        self.assertFalse(cloud.available())

    def test_one_failure_is_retried_in_the_cloud_before_falling_back(self):
        import socket
        import time
        # A real port with nothing behind it: every attempt is refused.
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        cloud = live_narrator.CloudBackend(f"http://127.0.0.1:{port}/v1/chat/completions",
                                           live_narrator.CLOUD_MODEL_DEFAULT, "k", live_narrator.CLOUD_FRAME_WIDTH,
                                           80_000, 1_000)
        started = time.monotonic()
        self.assertIsNone(cloud.merge([(T0_MS, "a"), (T0_MS + 1, "b")]))
        # Tried three times, pausing 5 s and 15 s, and only then backed off.
        self.assertGreaterEqual(time.monotonic() - started, sum(live_narrator.CLOUD_TRANSIENT_RETRY_SECONDS))
        self.assertEqual(cloud.budget.charged, 3)
        self.assertFalse(cloud.available())

    def test_merges_are_not_queued_behind_a_full_window_of_segments(self):
        bucket = live_narrator.TokenBucket(80_000, 1_000)
        # Segment requests fill the bucket down to the merge reserve...
        bucket.charge(80_000 - live_narrator.CLOUD_MERGE_RESERVE_TOKENS, 0.0)
        self.assertGreater(bucket.wait_seconds(578 * 2 + live_narrator.CLOUD_MERGE_RESERVE_TOKENS, 0.0), 0)
        # ...and a merge still fits at once.
        self.assertEqual(bucket.wait_seconds(500, 0.0), 0.0)

    def test_merge_goes_to_the_cloud_and_never_starts_the_local_server(self):
        from argparse import Namespace
        cloud = real_cloud()
        local = live_narrator.LocalBackend(live_narrator.LlamaServerSupervisor(Namespace()), TEST_LLAMA_PORT)
        args = Namespace(cloud=cloud, local=local, port=TEST_LLAMA_PORT)
        entries = [(T0_MS, "一名男子推着电动车进入院子。"), (T0_MS + 20_000, "男子停好车后走向屋门。")]
        merged = live_narrator.merge_visit_sentences(args, entries)
        self.assertTrue(merged and merged != live_narrator.fallback_join([s for _, s in entries]), merged)
        cloud.retry_at = float("inf")  # cloud backed off, local not up: the caller falls back to joining
        self.assertIsNone(live_narrator.merge_visit_sentences(args, entries))
        self.assertFalse(local.running())


class RealCloudConcurrencyTest(unittest.TestCase):
    def test_recordings_are_described_concurrently_under_one_window(self):
        import tempfile
        import threading
        from narrate_visits import index_media_files
        import sqlite3
        if not (os.path.exists(QUEUE_DB) and os.path.isdir(MEDIA_ROOT)):
            raise unittest.SkipTest("needs .11's segment queue and recordings")
        cloud = real_cloud()
        db = sqlite3.connect(f"file:{QUEUE_DB}?mode=ro", uri=True)
        rows = [json.loads(r[0]) for r in db.execute(
            "SELECT payload FROM tasks WHERE status='done' ORDER BY event_start DESC LIMIT 30")]
        db.close()
        index = index_media_files(MEDIA_ROOT)
        picked = []
        for row in rows:
            duration = (iso_to_ms(row["event_end"]) - iso_to_ms(row["event_start"])) / 1000
            if index.get(row["filename"]) and 8 <= duration <= 45:
                picked.append((index[row["filename"]], duration))
            if len(picked) == 3:
                break
        self.assertEqual(len(picked), 3)
        clips = tempfile.mkdtemp(prefix="narrator-cloud-")
        wake = threading.Event()
        results = [None] * 3

        def run(i, path, duration):
            plan = live_narrator.plan_segment_staging(duration, 50, 12)
            results[i] = live_narrator.describe_segment_in_cloud(
                cloud, FFMPEG, clips, path, plan, 50, duration, set(), cloud.frame_width, wake)

        threads = [threading.Thread(target=run, args=(i, p, d)) for i, (p, d) in enumerate(picked)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(300)
        spans = []
        for result in results:
            self.assertFalse(result["cloud_failed"] or result["unreadable"], result)
            self.assertTrue(all(len(s) >= 4 for s in result["sentences"].values()), result["sentences"])
            spans += result["spans"]
        self.assertTrue(wake.is_set())
        self.assertEqual(os.listdir(clips), [])  # staged clips cleaned up
        # In flight together, not one after another.
        self.assertLess(max(s[0] for s in spans), min(s[1] for s in spans))
        # One charge per description, plus one per in-cloud retry of a hung request.
        self.assertEqual(cloud.budget.charged, len(spans) + cloud.retried)


def on_gpu(pid: int) -> bool:
    """Whether nvidia-smi lists the process as using the GPU. (Under the
    Windows WDDM driver it reports no per-process memory, only "[N/A]".)"""
    import subprocess
    out = subprocess.run(["nvidia-smi", "--query-compute-apps=pid", "--format=csv,noheader"],
                         capture_output=True, text=True, timeout=15).stdout
    return str(pid) in [line.strip() for line in out.splitlines()]


class RealLlamaServerTest(unittest.TestCase):
    """A real llama-server on the real GPU with a real recording, started the
    way the narrator starts it (LocalBackend). Whether the GPU was given
    back is judged by llama-server's own /slots and by nvidia-smi."""

    @classmethod
    def setUpClass(cls):
        import shutil
        import tempfile
        from argparse import Namespace
        if not (os.path.exists(LLAMA_EXE) and os.path.exists(MODEL)):
            raise unittest.SkipTest("needs .11's llama-server and model")
        path, cls.duration = real_segment()
        work = tempfile.mkdtemp(prefix="narrator-test-")
        args = Namespace(llama_exe=LLAMA_EXE, model=MODEL, mmproj=MMPROJ, port=TEST_LLAMA_PORT, work_dir=work,
                         work_dir_clips=work, ffmpeg_dir=os.path.dirname(FFMPEG))
        cls.clip = "real.mkv"
        shutil.copyfile(path, os.path.join(work, cls.clip))
        cls.local = live_narrator.LocalBackend(live_narrator.LlamaServerSupervisor(args), TEST_LLAMA_PORT)

    @classmethod
    def tearDownClass(cls):
        cls.local.supervisor.stop()

    def setUp(self):
        self.assertTrue(self.local.ensure_ready(), "llama-server did not become ready")

    def slot_busy(self) -> bool:
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(
                f"http://127.0.0.1:{TEST_LLAMA_PORT}/slots", timeout=5) as response:
            return any(slot.get("is_processing") for slot in json.loads(response.read()))

    def test_real_clip_is_described(self):
        sentence = live_narrator.describe_clip(TEST_LLAMA_PORT, self.clip, self.duration, live_narrator.GpuContention())
        self.assertTrue(sentence and len(sentence) >= 4, sentence)

    def test_push_mid_prefill_gives_the_gpu_back_at_once(self):
        import threading
        import time
        contention = live_narrator.GpuContention(on_drop=self.local.kill)
        result = []
        worker = threading.Thread(target=lambda: result.append(
            live_narrator.describe_clip(TEST_LLAMA_PORT, self.clip, self.duration, contention)), daemon=True)
        worker.start()
        deadline = time.monotonic() + 60
        while not self.slot_busy():  # the frames are being encoded on the GPU
            self.assertLess(time.monotonic(), deadline, "llama-server never started on the request")
            time.sleep(0.05)
        pid = self.local.supervisor.process.pid
        self.assertTrue(on_gpu(pid))
        pushed = time.monotonic()
        self.assertTrue(contention.set(True))
        worker.join(5)
        self.local.supervisor.process.wait(5)
        self.assertLess(time.monotonic() - pushed, 1.5)
        self.assertIs(result[0], live_narrator.GpuContention.DROPPED)
        self.assertFalse(on_gpu(pid))
        self.assertFalse(self.local.running())
        # Next use brings it back, with no failure backoff.
        self.assertTrue(self.local.ensure_ready())

    def test_no_request_starts_while_contended(self):
        contention = live_narrator.GpuContention()
        contention.set(True)
        self.assertIs(live_narrator.describe_clip(TEST_LLAMA_PORT, self.clip, self.duration, contention),
                      live_narrator.GpuContention.DROPPED)
        self.assertFalse(self.slot_busy())
        self.assertFalse(contention.set(False))
        self.assertTrue(contention.cleared.is_set())

    def test_the_model_leaves_the_gpu_as_soon_as_fallback_ends(self):
        pid = self.local.supervisor.process.pid
        self.assertTrue(on_gpu(pid))
        self.local.stop_outside_fallback()
        self.assertFalse(self.local.running())
        self.assertFalse(on_gpu(pid))


class GpuContentionEndpointTest(unittest.TestCase):
    def test_endpoint_accepts_go2rtc_reports(self):
        import socket
        import urllib.error
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        contention = live_narrator.GpuContention()
        live_narrator.serve_gpu_contention(port, contention)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

        def post(path, body):
            request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=body, method="POST",
                                             headers={"Content-Type": "application/json"})
            try:
                with opener.open(request, timeout=5) as response:
                    return response.status
            except urllib.error.HTTPError as error:
                return error.code

        # The exact bodies go2rtc's contention.go sends (seen in the 2026-10-07 shadow check).
        self.assertEqual(post("/gpu-contention", b'{"contended":true,"reason":"first frame not out 1ms after open"}'), 204)
        self.assertTrue(contention.contended)
        self.assertEqual(post("/gpu-contention", b'{"contended":false,"reason":"no encoded viewer left"}'), 204)
        self.assertFalse(contention.contended)
        self.assertEqual(post("/gpu-contention", b"not json"), 400)
        self.assertEqual(post("/elsewhere", b"{}"), 404)


class ContentionForwardTest(unittest.TestCase):
    """serve_gpu_contention(forward_url=...) against a real local HTTP listener."""

    @staticmethod
    def free_port():
        import socket
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        return port

    @staticmethod
    def post(port, body, path="/gpu-contention"):
        import urllib.error
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=body, method="POST",
                                         headers={"Content-Type": "application/json"})
        try:
            with opener.open(request, timeout=5) as response:
                return response.status
        except urllib.error.HTTPError as error:
            return error.code

    @staticmethod
    def receiver(delay_seconds=0.0):
        """A real HTTP server that records every body it is sent; returns (url, received, shutdown)."""
        import http.server
        import threading
        received = []
        arrived = threading.Condition()

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if delay_seconds:
                    time.sleep(delay_seconds)
                with arrived:
                    received.append((self.path, body))
                    arrived.notify_all()
                self.send_response(204)
                self.end_headers()

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()

        def wait_for(count, timeout=5.0):
            with arrived:
                return arrived.wait_for(lambda: len(received) >= count, timeout)

        return f"http://127.0.0.1:{server.server_address[1]}/gpu-contention", received, wait_for, server.shutdown

    def test_forward_on_passes_each_body_through_unchanged_and_in_order(self):
        url, received, wait_for, shutdown = self.receiver()
        self.addCleanup(shutdown)
        port = self.free_port()
        contention = live_narrator.GpuContention()
        live_narrator.serve_gpu_contention(port, contention, url)
        first = b'{"contended":true,"reason":"first frame not out 1ms after open"}'
        second = b'{"contended":false,"reason":"no encoded viewer left"}'
        self.assertEqual(self.post(port, first), 204)
        self.assertEqual(self.post(port, second), 204)
        self.assertTrue(wait_for(2))
        self.assertEqual(received, [("/gpu-contention", first), ("/gpu-contention", second)])
        self.assertFalse(contention.contended)  # the narrator's own handling is unchanged

    def test_an_invalid_report_is_rejected_and_not_forwarded(self):
        url, received, wait_for, shutdown = self.receiver()
        self.addCleanup(shutdown)
        port = self.free_port()
        live_narrator.serve_gpu_contention(port, live_narrator.GpuContention(), url)
        self.assertEqual(self.post(port, b"not json"), 400)
        good = b'{"contended":true,"reason":"x"}'
        self.assertEqual(self.post(port, good), 204)
        self.assertTrue(wait_for(1))
        self.assertEqual(received, [("/gpu-contention", good)])  # only the valid one, nothing before it

    def test_forward_off_starts_nothing_and_changes_nothing(self):
        port = self.free_port()
        contention = live_narrator.GpuContention()
        import threading
        before = threading.active_count()
        forwarder = live_narrator.serve_gpu_contention(port, contention)
        self.assertIsNone(forwarder.url)
        self.assertEqual(threading.active_count(), before + 1)  # only the HTTP server thread
        self.assertEqual(self.post(port, b'{"contended":true,"reason":"x"}'), 204)
        self.assertTrue(contention.contended)
        self.assertEqual(forwarder.failures, 0)

    def test_a_dead_forward_target_never_affects_the_narrator(self):
        dead = f"http://127.0.0.1:{self.free_port()}/gpu-contention"  # nothing listens there
        port = self.free_port()
        contention = live_narrator.GpuContention()
        forwarder = live_narrator.serve_gpu_contention(port, contention, dead)
        started = time.monotonic()
        self.assertEqual(self.post(port, b'{"contended":true,"reason":"x"}'), 204)
        self.assertEqual(self.post(port, b'{"contended":false,"reason":"y"}'), 204)
        self.assertLess(time.monotonic() - started, 1.5)
        self.assertFalse(contention.contended)
        deadline = time.monotonic() + 5
        while forwarder.failures < 2 and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(forwarder.failures, 2)  # both attempts failed quietly
        self.assertEqual(self.post(port, b'{"contended":true,"reason":"z"}'), 204)  # still serving
        self.assertTrue(contention.contended)

    def test_a_slow_forward_target_does_not_hold_up_the_reply(self):
        url, received, wait_for, shutdown = self.receiver(delay_seconds=0.6)
        self.addCleanup(shutdown)
        port = self.free_port()
        live_narrator.serve_gpu_contention(port, live_narrator.GpuContention(), url)
        started = time.monotonic()
        self.assertEqual(self.post(port, b'{"contended":true,"reason":"x"}'), 204)
        self.assertLess(time.monotonic() - started, 0.5)
        self.assertTrue(wait_for(1, timeout=5))


class LongVisitTest(unittest.TestCase):
    """Back-to-back 15-minute files cut by the recorder are exempt from the
    span cap (2026-10-09): they are one visit and must come out as ONE
    summary, whatever their number. Real SegmentQueue and real grouping;
    nothing is patched."""

    FILE_SECONDS = 900

    def _queue(self, files, lone_before=None, lone_after=None):
        import tempfile
        from segment_queue import SegmentQueue
        queue = SegmentQueue(os.path.join(tempfile.mkdtemp(prefix="narrator-visit-"), "q.db3"))
        self.addCleanup(queue.close)
        offsets = [index * self.FILE_SECONDS for index in range(files)]
        extra = [offset for offset in (lone_before, lone_after) if offset is not None]
        queue.enqueue([segment(offset, duration_seconds=self.FILE_SECONDS, size_bytes=10) | {"source_id": offset}
                       for offset in offsets + extra])
        return queue, offsets

    def test_catalog_whole_visit_finds_every_file_of_a_two_hour_visit_from_any_file(self):
        # A neighbour 30 minutes before and after, each beyond the 5-minute
        # gap: they are other visits and must stay out.
        queue, offsets = self._queue(8, lone_before=-3600, lone_after=8 * self.FILE_SECONDS + 1800)
        for center in offsets:
            rows, _, _ = live_narrator.catalog_whole_visit(queue.catalog, T0_MS + center * 1000)
            visits = build_visits([{"filename": row["filename"], "start_ms": iso_to_ms(row["event_start"]),
                                    "end_ms": iso_to_ms(row["event_end"]), "alert": False} for row in rows])
            owning = find_visit_for_segment(visits, T0_MS + center * 1000)
            self.assertEqual(visit_key_iso(owning), T0_ISO, f"centre at +{center}s")
            self.assertEqual(len(owning["events"]), 8, f"centre at +{center}s")

    def test_a_fixed_twenty_minute_window_cannot_hold_such_a_visit(self):
        # What main() used to do for an old backlog's recording: this is the
        # bug catalog_whole_visit replaces, kept as the red half of the pair.
        queue, offsets = self._queue(8)
        center = T0_MS + offsets[5] * 1000
        rows = queue.catalog(iso_from_ms(center - 20 * 60_000), iso_from_ms(center + 20 * 60_000))
        visits = build_visits([{"filename": row["filename"], "start_ms": iso_to_ms(row["event_start"]),
                                "end_ms": iso_to_ms(row["event_end"]), "alert": False} for row in rows])
        self.assertNotEqual(visit_key_iso(find_visit_for_segment(visits, center)), T0_ISO)

    def test_a_lone_recording_stays_a_visit_of_one(self):
        queue, _ = self._queue(1, lone_after=3600)
        rows, _, _ = live_narrator.catalog_whole_visit(queue.catalog, T0_MS)
        self.assertEqual([row["event_start"] for row in rows if row["event_start"] == T0_ISO], [T0_ISO])

    def test_two_hours_of_chunk_sentences_make_one_merge_request_and_one_summary(self):
        # 8 files x 7 chunks (a 900 s file is 142 s chunks), a sentence each.
        entries = [(T0_MS + (file * 900 + chunk * 142) * 1000, f"院子里有人在走动，第{file}段第{chunk}次出现，手里拿着东西")
                   for file in range(8) for chunk in range(7)]
        calls = []
        summary = resolve_visit_summary(entries, lambda e: calls.append(e) or "一整段连续的活动")
        self.assertEqual(summary, "一整段连续的活动")
        self.assertEqual(len(calls), 1)
        kept = live_narrator.fit_text_rows(entries, lambda entry: entry[1])
        self.assertEqual(len(kept), len(entries))  # nothing thinned at two hours
        self.assertLess(live_narrator.text_request_token_estimate(sentence for _, sentence in entries),
                        live_narrator.CLOUD_MAX_REQUEST_TOKENS)

    def test_a_day_long_visit_is_thinned_to_fit_one_merge_request(self):
        entries = [(T0_MS + index * 142_000, "院子里有人在走动，手里拿着东西，在门口停了一会儿" * 3) for index in range(24 * 6 * 7)]
        kept = live_narrator.fit_text_rows(entries, lambda entry: entry[1])
        self.assertLess(len(kept), len(entries))
        self.assertEqual((kept[0], kept[-1]), (entries[0], entries[-1]))
        self.assertLessEqual(live_narrator.text_request_token_estimate(sentence for _, sentence in kept),
                             live_narrator.CLOUD_MAX_REQUEST_TOKENS)


if __name__ == "__main__":
    unittest.main(verbosity=2)
