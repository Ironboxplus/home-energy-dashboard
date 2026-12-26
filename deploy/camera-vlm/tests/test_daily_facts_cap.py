"""Rollout plan follow-up: a block is at most PRODUCTION_BLOCK_MINUTES long and a day has at most
PRODUCTION_MAX_BLOCKS blocks. Real data: the 73 visits the narrator's queue holds for 2026-10-29 (a day
with a person mark at least every 38 minutes from 05:38 to 23:59, which the 45-minute rule alone makes one
18-hour block) and that day's YOLO marks. No mocks."""
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import daily_facts as f  # noqa: E402


def load(name):
    with open(os.path.join(HERE, "fixtures", name), encoding="utf-8") as handle:
        return json.load(handle)


ROWS = f.rows_from_export(load("daily_facts_rows_1029_queue.json"))
MARKS = f.person_marks_from_export(load("daily_facts_marks_1029.json"))
PERSON = [row for row, flag in zip(ROWS, f.visit_flags(ROWS, MARKS)) if flag["person"]]


def minutes(block):
    return (block["end"] - block["start"]).total_seconds() / 60


class CapTest(unittest.TestCase):
    def test_the_fixture_is_the_real_day(self):
        self.assertEqual((len(ROWS), len(PERSON)), (73, 53))

    def test_without_a_cap_the_day_is_the_two_blocks_of_the_experiment_rules(self):
        blocks = f.person_blocks(ROWS, MARKS)
        self.assertEqual([b["label"] for b in blocks], ["01:59", "05:38–23:59"])
        self.assertGreater(minutes(blocks[1]), 1000)

    def test_the_default_limits_are_unchanged(self):
        self.assertEqual(f.person_blocks(ROWS, MARKS), f.person_blocks(ROWS, MARKS, None, f.MAX_BLOCKS))

    def test_with_the_production_limits_no_block_is_longer_than_120_minutes_and_there_are_at_most_12(self):
        blocks = f.person_blocks(ROWS, MARKS, f.PRODUCTION_BLOCK_MINUTES, f.PRODUCTION_MAX_BLOCKS)
        self.assertEqual((f.PRODUCTION_BLOCK_MINUTES, f.PRODUCTION_MAX_BLOCKS), (120, 12))
        self.assertLessEqual(len(blocks), 12)
        self.assertTrue(all(minutes(b) <= 120 for b in blocks), [round(minutes(b)) for b in blocks])
        self.assertEqual([b["label"] for b in blocks], [
            "01:59", "05:38–07:20", "07:23–09:22", "09:24–11:16", "11:47–13:29", "13:30–15:28",
            "15:29–17:03", "17:20–19:03", "19:04–21:03", "21:03–23:02", "23:02–23:59"])

    def test_every_person_visit_is_in_exactly_one_block_in_time_order(self):
        blocks = f.person_blocks(ROWS, MARKS, 120, 12)
        flat = [row for b in blocks for row in b["visits"]]
        self.assertEqual([r["start"] for r in flat], [r["start"] for r in PERSON])
        self.assertEqual(len(flat), len(PERSON))

    def test_within_a_block_the_gap_rule_still_holds(self):
        for block in f.person_blocks(ROWS, MARKS, 120, 12):
            visits = block["visits"]
            for before, after in zip(visits, visits[1:]):
                self.assertLessEqual((after["start"] - before["end"]).total_seconds() / 60, f.BLOCK_GAP_MINUTES)

    def test_merging_never_makes_a_block_longer_than_the_cap_even_when_that_leaves_too_many(self):
        blocks = f.person_blocks(ROWS, MARKS, 120, 3)
        self.assertGreater(len(blocks), 3)
        self.assertTrue(all(minutes(b) <= 120 for b in blocks))

    def test_another_cap_cuts_at_that_cap(self):
        blocks = f.person_blocks(ROWS, MARKS, 180, 9)
        self.assertEqual(len(blocks), 8)
        self.assertTrue(all(minutes(b) <= 180 for b in blocks), [round(minutes(b)) for b in blocks])
        self.assertEqual(sum(len(b["visits"]) for b in blocks), len(PERSON))


if __name__ == "__main__":
    unittest.main()
