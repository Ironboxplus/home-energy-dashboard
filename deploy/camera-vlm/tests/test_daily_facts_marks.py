"""Round 2 of PLAN-2026-11-06-daily-summary-ab.md §9: who is "a person" comes
from YOLO marks, and the 和平时比 / 录像 lines are written by code.

Fixtures: tests/fixtures/daily_facts_marks.json is the camera_detection_mark
rows (start, end, patterns, confidence) of 2026-10-23 and 11-03..11-05 as
exported from `.88`; the rows are daily_facts_rows.json (11-03..05) and
daily_facts_rows_1023.json. 10-23 is the noisy night: the keyword rule called
the 01:35 "监控显示庭院长期空无一人且静止，期间仅有一根电线横穿、白色物体快速飞过" visit a person.

No mocks: pure functions over real rows and real marks.
"""
import json
import os
import sys
import unittest
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import daily_facts as f  # noqa: E402

FIXTURES = os.path.join(HERE, "fixtures")


def load(name):
    with open(os.path.join(FIXTURES, name), encoding="utf-8") as handle:
        return json.load(handle)


def golden(name: str) -> str:
    with open(os.path.join(FIXTURES, name + ".golden.txt"), encoding="utf-8") as handle:
        return handle.read()


RAW_MARKS = load("daily_facts_marks.json")
MARKS = f.person_marks_from_export(RAW_MARKS)
DAYS = f.rows_by_day(f.rows_from_export(load("daily_facts_rows.json") + load("daily_facts_rows_1023.json")))


def facts_of(day, marks=MARKS):
    return f.day_facts(DAYS[day], marks)


BASE = f.baseline([facts_of("2026-11-03"), facts_of("2026-11-04")])
FACTS_1105 = facts_of("2026-11-05")
ITEMS_1105 = f.differences(FACTS_1105, BASE)


class NightThresholdTest(unittest.TestCase):
    def test_the_threshold_is_the_one_the_sample_chose(self):
        # 30 night marks looked at, seed 20261107: 3 real at >= 0.896, 27 false at <= 0.735.
        self.assertEqual(f.NIGHT_PERSON_CONFIDENCE, 0.8)
        self.assertEqual(f.NIGHT_END_HOUR, 6)

    def test_low_confidence_night_marks_are_dropped_and_day_marks_are_not(self):
        night = [m for m in RAW_MARKS if f.parse_iso(m["start"]).hour < 6]
        kept_night = [m for m in MARKS if m["start"].hour < 6]
        self.assertGreater(len(night), 200)
        self.assertEqual(len(kept_night), sum(1 for m in night if m["confidence"] >= 0.8))
        self.assertTrue(all(m["confidence"] >= 0.8 for m in kept_night))
        day = [m for m in RAW_MARKS if f.parse_iso(m["start"]).hour >= 6]
        self.assertEqual(len([m for m in MARKS if m["start"].hour >= 6]), len(day))

    def test_marks_without_a_person_pattern_are_not_people(self):
        marks = f.person_marks_from_export([
            {"start": "2026-11-05T02:00:00.000Z", "end": "2026-11-05T02:00:10.000Z", "patterns": '["vehicle"]', "confidence": 0.95}])
        self.assertEqual(marks, [])


class NoisyNightTest(unittest.TestCase):
    """10-23: keywords made 01:35 the first person; no YOLO person was there."""

    def test_the_keyword_rule_called_it_a_person(self):
        old = f.day_facts(DAYS["2026-10-23"])
        self.assertEqual(f"{old['first_person']:%H:%M}", "01:35")

    def test_marks_say_the_first_person_came_at_01_50(self):
        # The 01:35 visit lasts 20 minutes and a real walker crosses the yard in it at 01:50:37.
        new = facts_of("2026-10-23")
        self.assertEqual(f"{new['first_person']:%H:%M}", "01:50")

    def test_no_headline_person_at_01_35_in_the_facts_block(self):
        self.assertIn("有人：最早 01:50，", f.facts_block(facts_of("2026-10-23")))
        self.assertNotIn("最早 01:35", f.facts_block(facts_of("2026-10-23")))
        self.assertIn("最早 01:35", f.facts_block(f.day_facts(DAYS["2026-10-23"])))

    def test_longest_visits_are_person_visits_that_overlap_a_mark(self):
        for row in facts_of("2026-10-23")["longest"]:
            self.assertTrue(f.has_person_mark(row, MARKS), row["start"])


class FirstPersonFromHourTest(unittest.TestCase):
    """first_person_from_hour: the night walker is not "the earliest person"; everything else still counts the night."""

    def test_default_is_unchanged(self):
        self.assertEqual(f.day_facts(DAYS["2026-10-23"], MARKS, None), facts_of("2026-10-23"))

    def test_from_05_the_earliest_is_the_first_mark_after_05_00(self):
        new = f.day_facts(DAYS["2026-10-23"], MARKS, 5)
        self.assertEqual(f"{new['first_person']:%H:%M}", "05:35")  # was 01:50

    def test_the_night_still_counts_in_the_buckets_and_the_last_person(self):
        old, new = facts_of("2026-10-23"), f.day_facts(DAYS["2026-10-23"], MARKS, 5)
        self.assertEqual(new["buckets"], old["buckets"])
        self.assertGreater(new["buckets"][0], 0)
        for key in ("person", "last_person", "longest", "gap", "total"):
            self.assertEqual(new[key], old[key], key)

    def test_a_day_without_a_night_person_is_the_same(self):
        self.assertEqual(f.day_facts(DAYS["2026-11-05"], MARKS, 5), FACTS_1105)

    def test_a_visit_that_spans_05_00_counts_from_its_first_mark_after_05_00(self):
        row = {"start": f.parse_iso("2026-11-05T20:30:00.000Z"), "end": f.parse_iso("2026-11-05T21:30:00.000Z"), "summary": "有人"}  # 04:30-05:30
        marks = [{"start": f.parse_iso(t), "end": f.parse_iso(t)} for t in ("2026-11-05T20:40:00.000Z", "2026-11-05T21:10:00.000Z")]
        facts = f.day_facts([row], marks, 5)
        self.assertEqual(f"{facts['first_person']:%H:%M}", "05:10")
        self.assertEqual(f"{f.day_facts([row], marks)['first_person']:%H:%M}", "04:40")

    def test_only_a_night_person_means_no_earliest(self):
        row = {"start": f.parse_iso("2026-11-05T18:00:00.000Z"), "end": f.parse_iso("2026-11-05T18:05:00.000Z"), "summary": "有人"}  # 02:00
        marks = [{"start": row["start"], "end": row["end"]}]
        facts = f.day_facts([row], marks, 5)
        self.assertEqual(facts["person"], 1)
        self.assertIsNone(facts["first_person"])
        self.assertIn("有人：1 次，最晚 02:00。", f.facts_block(facts))

    def test_without_marks_the_visit_start_is_used(self):
        rows = DAYS["2026-10-23"]
        new = f.day_facts(rows, None, 5)
        self.assertGreaterEqual(new["first_person"].hour, 5)
        self.assertEqual(f.day_facts(rows)["first_person"].hour, 1)

    def test_production_roll_up_counts_from_05_00(self):
        self.assertEqual(f.PRODUCTION_FIRST_PERSON_FROM_HOUR, 5)
        previous = {day: DAYS[day] for day in ("2026-11-03", "2026-11-04")}
        summary = f.activity_roll_up(DAYS["2026-10-23"], previous, MARKS, lambda text: "有人走动。")["summary"]
        compare = [line for line in summary.splitlines() if line.startswith("和平时比")][0]
        self.assertNotIn("最早有人", compare)  # the night walker at 01:50 does not make the day "4 小时 22 分钟 早"
        night_facts = f.day_facts(DAYS["2026-10-23"], MARKS)
        night_base = f.baseline([f.day_facts(rows, MARKS, 5) for rows in previous.values()])
        self.assertIn("最早有人 01:50", f.compare_line(f.differences(night_facts, night_base)))


class MarksFactsTest(unittest.TestCase):
    def test_facts_block_matches_golden(self):
        self.assertEqual(f.facts_block(FACTS_1105), golden("facts-11-05-marks"))

    def test_overlap_is_by_time_not_by_words(self):
        by_start = {f"{row['start']:%H:%M}": row for row in DAYS["2026-11-05"]}
        self.assertFalse(f.has_person_mark(by_start["02:26"], MARKS))  # "...整个场景在数秒内保持静止"
        self.assertTrue(f.has_person_mark(by_start["06:10"], MARKS))   # the hat walking in the yard

    def test_a_visit_with_person_words_but_no_mark_is_not_a_person(self):
        row = {"start": f.parse_iso("2026-11-05T02:00:00.000Z"), "end": f.parse_iso("2026-11-05T02:01:00.000Z"),
               "summary": "一名男子在庭院里走动"}
        flags = f.visit_flags([row], [])
        self.assertFalse(flags[0]["person"])

    def test_listed_lines_keep_only_visits_that_are_not_quiet(self):
        self.assertEqual(f.visit_lines(DAYS["2026-11-05"], MARKS), golden("visits-11-05-marks"))


class ExactDifferenceLinesTest(unittest.TestCase):
    def test_items_carry_exact_text_and_kind(self):
        self.assertEqual([(i["kind"], i["exact"]) for i in ITEMS_1105], [
            ("recording", "最后一段录像 19:09，比平时（约 23:06）早 3 小时 57 分钟"),
        ] + [(i["kind"], i["exact"]) for i in ITEMS_1105[1:]])

    def test_compare_line_matches_golden(self):
        self.assertEqual(f.compare_line(ITEMS_1105), golden("compare-11-05-marks"))

    def test_compare_line_without_items(self):
        self.assertEqual(f.compare_line([]), "和平时比：没有明显不同。")

    def test_recording_line_only_when_the_last_recording_rule_fired(self):
        self.assertEqual(f.recording_line(ITEMS_1105), "录像：最后一段录像 19:09，之后到 24:00 没有录像（平时约 23:06）。")
        self.assertIsNone(f.recording_line([i for i in ITEMS_1105 if i["kind"] != "recording"]))

    def test_delta_text(self):
        self.assertEqual(f.delta_text(135), "2 小时 15 分钟")
        self.assertEqual(f.delta_text(120), "2 小时")
        self.assertEqual(f.delta_text(46), "46 分钟")

    def test_arithmetic_is_done_by_code(self):
        usual = dict(FACTS_1105)
        usual["last_person"] = f.parse_iso("2026-11-03T14:05:00.000Z")  # 22:05
        base = f.baseline([usual])
        today = dict(FACTS_1105)
        today["last_person"] = f.parse_iso("2026-11-05T11:25:00.000Z")  # 19:25
        exact = [i["exact"] for i in f.differences(today, base) if i["kind"] == "last_person"]
        self.assertEqual(exact, ["最晚有人 19:25，比平时（约 22:05）早 2 小时 40 分钟"])

    def test_composed_summary_is_the_model_line_then_the_code_lines(self):
        composed = f.compose_summary("重点：06:10 起有人清扫。", ITEMS_1105)
        self.assertEqual(composed, "重点：06:10 起有人清扫。\n" + golden("compare-11-05-marks") + "\n"
                         + "录像：最后一段录像 19:09，之后到 24:00 没有录像（平时约 23:06）。")

    def test_composed_summary_adds_the_prefix_the_model_left_off(self):
        self.assertTrue(f.compose_summary("06:10 起有人清扫。", []).startswith("重点：06:10 起有人清扫。\n和平时比：没有明显不同。"))


class ArmsTest(unittest.TestCase):
    def test_focus_only_prompt_byte_exact(self):
        intro = ("下面是家里院子这一天的监控记录，写给家里人看，让他们读一眼就知道有没有需要注意的事。\n"
                 "这个院子的日常是：晾晒和整理蔬菜、搬运货物、骑或开三轮车和电动车、猫狗走动。"
                 "这些是平常的事，只用一句话概括，不要展开。\n"
                 "只根据下面给出的“事实”和“来访”来写：数字和时间以事实为准，不要自己数，"
                 "不要补充没有提到的事情，不要猜测任何人的身份。\n")
        self.assertEqual(f.TASK_PROMPT_FOCUS_ONLY,
                         intro + "按下面的格式写，只写“重点”一行，不超过 90 个汉字：\n"
                         "重点：最值得知道的一两件事；没有就写“没什么特别的”。\n"
                         "“和平时比”和“录像”两项由程序另外写，你不用写。\n"
                         "不要用这些词：清晨至、午后至、傍晚至夜间、整体、基本静止、这是一段、监控录像、画面显示。")

    def test_round_one_prompts_are_unchanged(self):
        self.assertTrue(f.TASK_PROMPT_WITH_COMPARE.startswith(f.TASK_PROMPT_FOCUS_ONLY.split("按下面的格式写")[0]))
        self.assertIn("最多三行，三行合计不超过 90 个汉字", f.TASK_PROMPT_WITH_COMPARE)

    def test_e2_and_f_differ_only_in_the_prompt(self):
        rows = DAYS["2026-11-05"]
        e2 = f.arm_input("E2", rows, BASE, MARKS)
        ef = f.arm_input("F", rows, BASE, MARKS)
        self.assertEqual(e2[1], ef[1])
        self.assertEqual(e2[2], ef[2])
        self.assertEqual(e2[0], f.TASK_PROMPT_WITH_COMPARE)
        self.assertEqual(ef[0], f.TASK_PROMPT_FOCUS_ONLY)

    def test_e2_matches_golden(self):
        prompt, rest, _ = f.arm_input("E2", DAYS["2026-11-05"], BASE, MARKS)
        self.assertEqual(prompt + "\n\n" + rest, golden("arm-E2-11-05-marks"))

    def test_key_visits_are_person_visits_with_a_mark(self):
        for row in f.key_visits(DAYS["2026-11-05"], BASE, MARKS):
            self.assertTrue(f.has_person_mark(row, MARKS))


DAY_MARKS = f.marks_of_day(MARKS, "2026-11-05")


class InventedPeopleTest(unittest.TestCase):
    """invented_people gets the marks of the day it is scoring."""

    def test_a_person_at_a_time_with_a_mark_is_fine(self):
        self.assertEqual(f.invented_people("重点：06:10 起有人清扫。", DAY_MARKS), 0)

    def test_a_person_at_a_time_without_a_mark_is_invented(self):
        self.assertEqual(f.invented_people("重点：凌晨 2 点有人进屋。", DAY_MARKS), 1)

    def test_no_time_is_fine_when_the_day_has_a_mark(self):
        self.assertEqual(f.invented_people("重点：白天多人搬运蔬菜。", DAY_MARKS), 0)
        self.assertEqual(f.invented_people("重点：白天多人搬运蔬菜。", []), 1)

    def test_negated_people_and_animals_do_not_count(self):
        self.assertEqual(f.invented_people("重点：凌晨 2 点空无一人，只有猫。", DAY_MARKS), 0)

    def test_focus_line_is_taken_from_the_output(self):
        self.assertEqual(f.focus_line("重点：A。\n和平时比：B。\n录像：C。"), "A。")
        self.assertEqual(f.focus_line("没有前缀的一句话。"), "没有前缀的一句话。")


if __name__ == "__main__":
    unittest.main(verbosity=2)
