"""Tests for the visit-grouping rule and frame sampling in narrate_visits.py.

The grouping rule is the one piece of logic that exists twice on purpose --
here and in domain/camera/visit-grouping.ts -- because the browser decides what
to render and `.11` decides what to narrate, on different machines. Every case
below is a case the TypeScript mirror must also produce, which is what makes
this file the shared specification rather than one side's private tests.

No mocks: these are pure functions over plain values, exercised directly.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from narrate_visits import (  # noqa: E402
    VISIT_CUT_GAP_MS,
    VISIT_CUT_SEGMENT_MS,
    VISIT_MAX_SPAN_MS,
    VISIT_PROMPT,
    VISIT_TOLERANCE_MS,
    build_context_prefix,
    build_daily_summary_body,
    build_prompt_text,
    group_into_visits,
    iso_from_ms,
    sample_events,
    select_context_summaries,
)

T0 = 1_757_500_000_000

# The exact wording PLAN_CAM_VISIT.md §6.1 measured on 2026-09-12 (adjacent
# 0.281, sentence length p50 36 chars). Copied here as a LITERAL, not as
# `from narrate_visits import CONTEXT_TEMPLATE`: a test that compares
# `build_context_prefix(..., legacy_template=True)` against
# `CONTEXT_TEMPLATE.format(...)` references the same constant on both sides
# of assertEqual, so editing CONTEXT_TEMPLATE by even one character changes
# both sides together and the assertion can never go red -- a test that
# cannot fail is not a pin, it is a tautology dressed up as one. Caught by
# 2026-09-17 review's reverse falsification (edit CONTEXT_TEMPLATE by one
# character, rerun, watch nothing turn red). This literal is what
# `legacy_template=True` is FOR: staying comparable to that one historical
# measurement regardless of what narrate_visits.py's source does later.
LEGACY_WORDING_2026_09_12 = (
    "上一段录像的描述是：「{previous}」。如果这一段的场景和上一段基本相同，"
    "不要再把场景重复描述一遍，只说这一段里不一样的地方。"
)


def event(offset_seconds, duration_seconds=16, alert=False, name=None):
    start = T0 + offset_seconds * 1000
    return {
        "filename": name or f"seg_{offset_seconds}.mkv",
        "start_ms": start,
        "end_ms": start + duration_seconds * 1000,
        "alert": alert,
    }


class GroupIntoVisitsTest(unittest.TestCase):
    def test_single_segment_is_one_visit(self):
        visits = group_into_visits([event(0)])
        self.assertEqual(len(visits), 1)
        self.assertEqual(visits[0]["events"][0]["filename"], "seg_0.mkv")

    def test_segments_forty_seconds_apart_are_one_visit(self):
        # 44% of this camera's real gaps are under 30s and 59% under 60s
        # (measure-segment-gaps.py). Splitting these is exactly the behaviour
        # that produced 1266 timeline rows for one day.
        visits = group_into_visits([event(0), event(56)])
        self.assertEqual(len(visits), 1)
        self.assertEqual(len(visits[0]["events"]), 2)

    def test_gap_just_over_tolerance_splits(self):
        second = int(VISIT_TOLERANCE_MS / 1000) + 17
        visits = group_into_visits([event(0), event(second)])
        self.assertEqual(len(visits), 2)

    def test_gap_exactly_at_tolerance_does_not_split(self):
        # The boundary is inclusive: `<=` tolerance joins. Pinned because an
        # off-by-one here silently changes every row count on screen.
        visits = group_into_visits([event(0), event(16 + int(VISIT_TOLERANCE_MS / 1000))])
        self.assertEqual(len(visits), 1)

    def test_span_cap_splits_a_continuous_run(self):
        # The bound that gap-alone grouping lacked: this camera records nearly
        # continuously during active hours, so without a cap one "visit" ran
        # 208 segments across six hours.
        events = [event(offset) for offset in range(0, 40 * 60, 30)]
        visits = group_into_visits(events)
        self.assertGreater(len(visits), 1)
        for visit in visits:
            self.assertLessEqual(visit["end_ms"] - visit["start_ms"], VISIT_MAX_SPAN_MS)

    def test_visits_may_be_back_to_back_when_the_span_cap_fires(self):
        # A consequence the renderer has to handle: two visits can touch with
        # no quiet stretch between them, because the split came from the cap
        # rather than from a gap.
        events = [event(offset) for offset in range(0, 40 * 60, 30)]
        visits = group_into_visits(events)
        boundary_gaps = [visits[i + 1]["start_ms"] - visits[i]["end_ms"] for i in range(len(visits) - 1)]
        self.assertTrue(any(gap <= VISIT_TOLERANCE_MS for gap in boundary_gaps))

    # --- the one exception to the span cap: a segment cut by the recorder's
    # 900s limit continues the visit (2026-10-09). Mirrored case for case in
    # tests/domain/camera-visit-grouping.test.ts.

    def test_cut_files_chain_past_the_span_cap(self):
        # 2026-10-09 19:15-20:30: six 900s files, each starting ~1s after the last.
        events = [event(index * 901, duration_seconds=900) for index in range(6)]
        visits = group_into_visits(events)
        self.assertEqual(len(visits), 1)
        self.assertGreater(visits[0]["end_ms"] - visits[0]["start_ms"], VISIT_MAX_SPAN_MS)
        self.assertEqual(len(visits[0]["events"]), 6)

    def test_cut_threshold_is_inclusive_and_below_it_nothing_chains(self):
        at_threshold = VISIT_CUT_SEGMENT_MS // 1000
        # Two files of exactly the threshold, then a third: the third is past the cap.
        chained = group_into_visits([event(i * at_threshold, duration_seconds=at_threshold) for i in range(3)])
        self.assertEqual(len(chained), 1)
        below = group_into_visits([event(i * (at_threshold - 1), duration_seconds=at_threshold - 1) for i in range(3)])
        self.assertGreater(len(below), 1)

    def test_a_night_of_short_clips_still_splits_at_the_cap(self):
        # ~27 s apart, 16 s long: five hours of them must not become one visit.
        events = [event(index * 27) for index in range(5 * 3600 // 27)]
        visits = group_into_visits(events)
        self.assertGreater(len(visits), 10)
        for visit in visits:
            self.assertLessEqual(visit["end_ms"] - visit["start_ms"], VISIT_MAX_SPAN_MS)

    def test_short_clips_then_a_cut_file_follow_the_cap_rule(self):
        # 6 minutes of clips + a 900s file = 21 minutes > cap, and the clips
        # did not end in a cut, so the file starts a new visit.
        clips = [event(offset) for offset in range(0, 360, 30)]
        cut = event(360, duration_seconds=900)
        self.assertEqual(len(group_into_visits(clips + [cut])), 2)
        # Within the cap it joins as before.
        self.assertEqual(len(group_into_visits([event(0), event(30, duration_seconds=900)])), 1)

    def test_the_segment_right_after_a_cut_file_joins_and_the_clips_after_it_start_a_new_visit(self):
        # Only the segment that follows the cut is exempt from the cap. The
        # visit then ends on a short clip, so the next clip is capped again,
        # starts a visit of its own, and the clips after it join THAT one.
        cuts = [event(index * 901, duration_seconds=900) for index in range(3)]
        tail = [event(3 * 901 + offset) for offset in (0, 40, 80)]
        visits = group_into_visits(cuts + tail)
        self.assertEqual([len(visit["events"]) for visit in visits], [4, 2])

    def test_clips_after_a_cut_chain_resume_the_cap_once_the_chain_ends_short(self):
        # cut, cut, then a short clip ends the chain: the clips after IT are
        # past the cap again and split off.
        cuts = [event(index * 901, duration_seconds=900) for index in range(2)]
        short_end = event(2 * 901)
        later = [event(2 * 901 + 100 + offset) for offset in range(0, 600, 30)]
        visits = group_into_visits(cuts + [short_end] + later)
        self.assertEqual(len(visits[0]["events"]), 3)
        self.assertGreater(len(visits), 1)

    def test_a_cut_file_does_not_chain_across_a_gap_over_tolerance(self):
        cut = event(0, duration_seconds=900)
        after = event(900 + int(VISIT_TOLERANCE_MS / 1000) + 17)
        self.assertEqual(len(group_into_visits([cut, after])), 2)

    def test_the_gap_after_a_cut_file_is_inclusive_at_ten_seconds(self):
        gap = VISIT_CUT_GAP_MS // 1000
        first = [event(index * 901, duration_seconds=900) for index in range(2)]
        start = 901 + 900  # where the second file ends
        self.assertEqual(len(group_into_visits(first + [event(start + gap)])), 1)
        self.assertEqual(len(group_into_visits(first + [event(start + gap + 1)])), 2)

    def test_a_short_segment_inside_a_cut_one_keeps_the_cut_tail(self):
        # Overlap: the visit's end is still the 900s file's, so the chain holds.
        events = [event(0, duration_seconds=900), event(60, duration_seconds=10), event(901, duration_seconds=900)]
        self.assertEqual(len(group_into_visits(events)), 1)

    def test_alert_propagates_to_the_visit(self):
        visits = group_into_visits([event(0), event(56, alert=True), event(120)])
        self.assertEqual(len(visits), 1)
        self.assertTrue(visits[0]["alert"])

    def test_visit_without_any_alert_is_not_flagged(self):
        visits = group_into_visits([event(0), event(56)])
        self.assertFalse(visits[0]["alert"])

    def test_unordered_input_is_sorted_not_mangled(self):
        visits = group_into_visits([event(120), event(0), event(56)])
        self.assertEqual(len(visits), 1)
        self.assertEqual(visits[0]["start_ms"], T0)

    def test_overlapping_segments_do_not_shrink_the_visit_end(self):
        # A long segment followed by a short one wholly inside it must not pull
        # the visit's end backwards.
        visits = group_into_visits([event(0, duration_seconds=300), event(60, duration_seconds=10)])
        self.assertEqual(len(visits), 1)
        self.assertEqual(visits[0]["end_ms"], T0 + 300 * 1000)

    def test_empty_input(self):
        self.assertEqual(group_into_visits([]), [])


class SampleEventsTest(unittest.TestCase):
    def test_returns_all_when_under_the_limit(self):
        events = [event(0), event(56)]
        self.assertEqual(len(sample_events(events, limit=4)), 2)

    def test_samples_evenly_and_keeps_both_ends(self):
        # Keeping the last one matters: the tail of a visit is where someone
        # leaves, and a head-only sample would systematically miss it.
        events = [event(offset) for offset in range(0, 200, 20)]
        chosen = sample_events(events, limit=4)
        self.assertEqual(len(chosen), 4)
        self.assertEqual(chosen[0], events[0])
        self.assertEqual(chosen[-1], events[-1])

    def test_limit_of_one_does_not_divide_by_zero(self):
        events = [event(0), event(56), event(120)]
        self.assertEqual(len(sample_events(events, limit=1)), 1)


class IsoFormatTest(unittest.TestCase):
    def test_round_trip_shape_matches_the_ingest_contract(self):
        # contracts/camera-narrative.ts parses these; a missing millisecond
        # field or a local-time offset would be rejected at the boundary.
        self.assertRegex(iso_from_ms(T0), r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")


# PLAN_CAM_PLAYBACK_UI.md §4: the "how many previous visits' sentences do we
# hand back" question, tested as three separate pure functions so each part
# -- which history is available, what text it turns into, what actually goes
# to the model -- can be pinned independently of the other two and of the
# real HTTP call (which nothing here makes; see verify-visit-narration.py for
# that, gated on real GPU/model per the plan).
class SelectContextSummariesTest(unittest.TestCase):
    def test_n_zero_returns_no_context_regardless_of_history(self):
        # This is production's current behaviour (n=0): describe_visit must
        # never see a previous sentence.
        self.assertEqual(select_context_summaries(["a", "b", "c"], 0), [])

    def test_first_visit_has_no_history_yet(self):
        self.assertEqual(select_context_summaries([], 3), [])

    def test_second_visit_only_has_one_summary_even_if_n_asks_for_more(self):
        # Degradation case named explicitly in the task: the 2nd visit cannot
        # be handed 3 previous summaries when only 1 exists. It must get what
        # is available, not error and not pad.
        self.assertEqual(select_context_summaries(["first"], 3), ["first"])

    def test_returns_the_last_n_in_chronological_order(self):
        self.assertEqual(select_context_summaries(["a", "b", "c", "d"], 2), ["c", "d"])

    def test_n_equal_to_available_history_returns_all_of_it(self):
        self.assertEqual(select_context_summaries(["a", "b"], 2), ["a", "b"])


class BuildContextPrefixTest(unittest.TestCase):
    def test_no_history_produces_no_prefix(self):
        self.assertEqual(build_context_prefix([]), "")

    def test_default_wording_is_uniform_across_n_so_the_sweep_has_one_variable(self):
        # 2026-09-17 review, PLAN_CAM_PLAYBACK_UI.md §4.2: n=1 and n=2 must
        # differ in exactly one thing -- how many previous sentences are fed
        # back -- not also in wording, or a difference between them can't be
        # attributed to either cause (JOURNAL.md 2026-09-12's "a number I
        # can't decide between two explanations is an unfinished experiment").
        # So the DEFAULT (non-legacy) path for one summary must NOT be the
        # old CONTEXT_TEMPLATE -- it must be the same multi-item wording n=2
        # and n=3 use, just with one item in the list.
        one = build_context_prefix(["院子里没有人"])
        self.assertNotEqual(one, LEGACY_WORDING_2026_09_12.format(previous="院子里没有人"))
        self.assertIn("院子里没有人", one)

    def test_legacy_template_reproduces_the_2026_09_12_wording_byte_for_byte(self):
        # The historical anchor: this is the ONLY thing 0.281/36-char remains
        # comparable to, so this exact string must never drift. Compared
        # against the LITERAL above, not narrate_visits.CONTEXT_TEMPLATE --
        # see that constant's comment for why the literal is what makes this
        # assertion capable of failing at all.
        self.assertEqual(
            build_context_prefix(["院子里没有人"], legacy_template=True),
            LEGACY_WORDING_2026_09_12.format(previous="院子里没有人"),
        )

    def test_legacy_template_rejects_more_than_one_summary(self):
        # legacy_template exists solely to reproduce the single-sentence
        # 2026-09-12 arm; --context-n is enforced to 1 wherever it's used
        # (see main()'s validation), so build_context_prefix defends the same
        # invariant here rather than silently doing something else.
        with self.assertRaises(ValueError):
            build_context_prefix(["a", "b"], legacy_template=True)

    def test_two_previous_summaries_are_both_present_in_order(self):
        prefix = build_context_prefix(["第一段的描述", "第二段的描述"])
        self.assertIn("第一段的描述", prefix)
        self.assertIn("第二段的描述", prefix)
        self.assertLess(prefix.index("第一段的描述"), prefix.index("第二段的描述"))

    def test_n_greater_than_one_does_not_reduce_to_the_single_item_template(self):
        # Guards against a "simplification" that loops a single-item template:
        # that would make the uniform-wording property above pass for the
        # wrong reason (any n would look identical modulo item count) and
        # would hand the model n copies of a sentence stacked on top of each
        # other instead of a single "here are your last n sentences" prompt.
        one = build_context_prefix(["同一句话"])
        two = build_context_prefix(["同一句话", "同一句话"])
        self.assertNotEqual(one, two)


class BuildPromptTextTest(unittest.TestCase):
    def test_no_context_matches_production_today(self):
        self.assertEqual(build_prompt_text([]), VISIT_PROMPT)

    def test_default_one_previous_summary_does_not_use_the_legacy_wording(self):
        self.assertNotEqual(
            build_prompt_text(["previous"]),
            LEGACY_WORDING_2026_09_12.format(previous="previous") + VISIT_PROMPT,
        )

    def test_legacy_template_flag_matches_the_old_with_context_flag_exactly(self):
        # This is the string that actually reaches the model for the
        # historical n=1-legacy arm, i.e. the real regression judgement, not
        # just the prefix in isolation. Compared against the LITERAL, same
        # reasoning as BuildContextPrefixTest's byte-for-byte pin above.
        self.assertEqual(
            build_prompt_text(["previous"], legacy_template=True),
            LEGACY_WORDING_2026_09_12.format(previous="previous") + VISIT_PROMPT,
        )



# PLAN_LIVE_NARRATION.md §2.6: run-narrative-batch.ps1's live-mode branch calls
# summarize_day against a different (Qwen3.5) server and must pass
# extra_body={"chat_template_kwargs": {"enable_thinking": False}} without
# changing the default (nightly-batch) request shape at all.
class BuildDailySummaryBodyTest(unittest.TestCase):
    DESCRIBED = [{"start_ms": T0, "summary": "院子里没有人"}]

    def test_default_body_has_no_extra_body_default_omitted_matches_the_three_original_fields_exactly(self):
        body = build_daily_summary_body(self.DESCRIBED)
        self.assertEqual(set(body.keys()), {"messages", "temperature", "max_tokens"})
        self.assertEqual(body["temperature"], 0.2)
        self.assertEqual(body["max_tokens"], 160)

    def test_extra_body_none_is_byte_identical_to_omitting_it(self):
        self.assertEqual(
            build_daily_summary_body(self.DESCRIBED),
            build_daily_summary_body(self.DESCRIBED, extra_body=None),
        )

    def test_extra_body_merges_in_additional_fields(self):
        body = build_daily_summary_body(
            self.DESCRIBED, extra_body={"chat_template_kwargs": {"enable_thinking": False}}
        )
        self.assertEqual(body["chat_template_kwargs"], {"enable_thinking": False})
        # The original three fields must still be present and unchanged.
        self.assertEqual(body["temperature"], 0.2)
        self.assertEqual(body["max_tokens"], 160)

    def test_extra_body_empty_dict_behaves_like_none(self):
        self.assertEqual(
            build_daily_summary_body(self.DESCRIBED, extra_body={}),
            build_daily_summary_body(self.DESCRIBED),
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
