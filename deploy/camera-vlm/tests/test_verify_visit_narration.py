"""Tests for the pure judging logic in verify-visit-narration.py.

PLAN_CAM_PLAYBACK_UI.md §4.2's criterion has to be code, not a comment, and
code that decides something this consequential (whether a context-n arm goes
to production) needs a pin the same way group_into_visits does. This is the
one function in that script with real branching and no GPU/model dependency,
so it is tested directly here -- no mocks, a plain function over plain
numbers, same convention as test_narrate_visits.py.

verify-visit-narration.py has a hyphen in its filename (deliberately -- it is
an acceptance script invoked with `python verify-visit-narration.py`, not a
module anything imports), so it is loaded via importlib rather than a normal
`import` statement.
"""
import importlib.util
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
MODULE_PATH = os.path.join(HERE, "verify-visit-narration.py")

_spec = importlib.util.spec_from_file_location("verify_visit_narration", MODULE_PATH)
verify_visit_narration = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = verify_visit_narration
_spec.loader.exec_module(verify_visit_narration)

judge_context_arm = verify_visit_narration.judge_context_arm
bigram_similarity = verify_visit_narration.bigram_similarity
context_arm_deltas = verify_visit_narration.context_arm_deltas
build_arm_specs = verify_visit_narration.build_arm_specs


class JudgeContextArmTest(unittest.TestCase):
    def test_2026_09_12_measurement_is_judged_copied_and_not_reopened(self):
        # The real numbers from PLAN_CAM_VISIT.md §6.1 / narrate_visits.py's
        # CONTEXT_TEMPLATE comment: n=1 (then --with-context) measured
        # adjacent 0.281 vs baseline 0.121, length p50 36 vs 44. This is the
        # exact case the whole criterion exists to catch.
        baseline = {"adjacent": 0.121, "length_p50": 44}
        candidate = {"adjacent": 0.281, "length_p50": 36}
        verdict = judge_context_arm(baseline, candidate)
        self.assertTrue(verdict["copied"])
        self.assertTrue(verdict["shorter"])
        self.assertFalse(verdict["reopened"])

    def test_adjacent_strictly_lower_and_length_not_shorter_reopens_the_decision(self):
        baseline = {"adjacent": 0.121, "length_p50": 44}
        candidate = {"adjacent": 0.100, "length_p50": 44}
        verdict = judge_context_arm(baseline, candidate)
        self.assertFalse(verdict["copied"])
        self.assertFalse(verdict["shorter"])
        self.assertTrue(verdict["reopened"])

    def test_ties_on_both_axes_count_as_not_copied_and_not_shorter(self):
        # "不升" / "不降" are non-strict: equal to baseline satisfies both,
        # so an arm that is indistinguishable from n=0 reopens the decision
        # rather than being penalized for merely not improving.
        baseline = {"adjacent": 0.121, "length_p50": 44}
        candidate = {"adjacent": 0.121, "length_p50": 44}
        verdict = judge_context_arm(baseline, candidate)
        self.assertFalse(verdict["copied"])
        self.assertFalse(verdict["shorter"])
        self.assertTrue(verdict["reopened"])

    def test_higher_adjacent_alone_is_copied_even_if_sentences_are_not_shorter(self):
        # Adjacent rising is sufficient on its own per §4.2 -- the length
        # check is corroborating evidence, not a second required condition
        # for "copied".
        baseline = {"adjacent": 0.121, "length_p50": 44}
        candidate = {"adjacent": 0.150, "length_p50": 50}
        verdict = judge_context_arm(baseline, candidate)
        self.assertTrue(verdict["copied"])
        self.assertFalse(verdict["shorter"])
        self.assertFalse(verdict["reopened"])

    def test_lower_adjacent_but_shorter_sentences_does_not_reopen(self):
        # Both conditions are required for "reopened": adjacent must not rise
        # AND sentences must not get shorter. Failing either keeps the
        # 2026-09-12 rejection standing.
        baseline = {"adjacent": 0.121, "length_p50": 44}
        candidate = {"adjacent": 0.110, "length_p50": 30}
        verdict = judge_context_arm(baseline, candidate)
        self.assertFalse(verdict["copied"])
        self.assertTrue(verdict["shorter"])
        self.assertFalse(verdict["reopened"])


class ContextArmDeltasTest(unittest.TestCase):
    # 2026-09-17 review, issue B: judge_context_arm's strict `>` makes a
    # +0.002 rise and a +0.160 rise both print as COPIED. That's the right
    # call for the pass/fail decision, but a reader of the table needs to be
    # able to tell those two facts apart -- this is the arithmetic behind the
    # table's Δ columns, kept separate from the verdict so the verdict itself
    # (issue B says explicitly: don't touch it) doesn't have to change.
    def test_2026_09_12_measurement_deltas(self):
        baseline = {"adjacent": 0.121, "length_p50": 44}
        candidate = {"adjacent": 0.281, "length_p50": 36}
        deltas = context_arm_deltas(baseline, candidate)
        self.assertAlmostEqual(deltas["delta_adjacent"], 0.160, places=3)
        self.assertEqual(deltas["delta_length_p50"], -8)

    def test_deltas_are_signed_not_absolute(self):
        baseline = {"adjacent": 0.121, "length_p50": 44}
        candidate = {"adjacent": 0.100, "length_p50": 50}
        deltas = context_arm_deltas(baseline, candidate)
        self.assertLess(deltas["delta_adjacent"], 0)
        self.assertGreater(deltas["delta_length_p50"], 0)

    def test_zero_delta_for_an_arm_identical_to_baseline(self):
        baseline = {"adjacent": 0.121, "length_p50": 44}
        deltas = context_arm_deltas(baseline, dict(baseline))
        self.assertEqual(deltas["delta_adjacent"], 0)
        self.assertEqual(deltas["delta_length_p50"], 0)


class BuildArmSpecsTest(unittest.TestCase):
    # 2026-09-17 review, issue A: n=1 (uniform wording) and the historical
    # n=1-legacy arm (2026-09-12's exact wording) must both exist and never
    # collide -- neither reuses the other's label or --context-n/template
    # combination.
    def test_default_sweep_is_baseline_then_legacy_then_the_uniform_series(self):
        specs = build_arm_specs([0, 1, 2, 3])
        self.assertEqual(specs, [
            ("0", 0, False),
            ("1-legacy", 1, True),
            ("1", 1, False),
            ("2", 2, False),
            ("3", 3, False),
        ])

    def test_legacy_arm_always_present_even_if_1_is_not_in_the_sweep(self):
        # The historical anchor is not optional: it's what keeps today's
        # baseline comparable to the 2026-09-12 numbers regardless of which
        # n values someone chooses to sweep.
        specs = build_arm_specs([0, 3])
        self.assertIn(("1-legacy", 1, True), specs)

    def test_zero_is_never_duplicated_even_if_repeated_in_the_input(self):
        specs = build_arm_specs([0, 0, 2])
        self.assertEqual(specs, [("0", 0, False), ("1-legacy", 1, True), ("2", 2, False)])

    def test_n_1_and_1_legacy_are_distinct_specs(self):
        specs = build_arm_specs([0, 1])
        labels = [label for label, _n, _legacy in specs]
        self.assertEqual(labels, ["0", "1-legacy", "1"])
        # Same --context-n, different template -- the whole point of issue A.
        by_label = {label: (n, legacy) for label, n, legacy in specs}
        self.assertEqual(by_label["1-legacy"], (1, True))
        self.assertEqual(by_label["1"], (1, False))


class BigramSimilarityTest(unittest.TestCase):
    def test_identical_strings_are_maximally_similar(self):
        self.assertEqual(bigram_similarity("院子里没有人", "院子里没有人"), 1.0)

    def test_disjoint_strings_are_not_similar(self):
        self.assertEqual(bigram_similarity("院子里没有人", "厨房的灯亮着呢"), 0.0)

    def test_empty_string_yields_zero_not_a_crash(self):
        self.assertEqual(bigram_similarity("", "院子里没有人"), 0.0)
        self.assertEqual(bigram_similarity("", ""), 0.0)

    def test_whitespace_is_stripped_before_comparing(self):
        # bigram_similarity re.sub(r"\s+", "", text) before bigramming --
        # pinned because the sentences it compares can carry stray
        # whitespace from the model's output.
        self.assertEqual(bigram_similarity("院子 里没有人", "院子里没有人"), 1.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
