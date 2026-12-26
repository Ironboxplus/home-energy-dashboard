"""Round 3 of PLAN-2026-11-06-daily-summary-ab.md §10: what people did, per time
block. Code groups the YOLO-confirmed person visits into at most six blocks and
writes their time labels; the model writes one short phrase per block; code
validates it and falls back to the block's own longest sentence.

Fixtures: 11-05 and 11-02 are real days (rows + YOLO marks as exported from
`.88`). The grouping rule's edges use plain rows built here: values, not mocks.
"""
import json
import os
import sys
import unittest
from datetime import datetime, timedelta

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


MARKS = f.person_marks_from_export(load("daily_facts_marks.json") + load("daily_facts_marks_1102.json"))
DAYS = f.rows_by_day(f.rows_from_export(load("daily_facts_rows.json") + load("daily_facts_rows_1102.json")))
BLOCKS_1105 = f.person_blocks(DAYS["2026-11-05"], MARKS)
BLOCKS_1102 = f.person_blocks(DAYS["2026-11-02"], MARKS)


def synthetic(spec):
    """rows (start 'HH:MM', minutes) on 2026-11-05, each with a mark over it."""
    rows, marks = [], []
    base = datetime(2026, 11, 5, tzinfo=f.SHANGHAI)
    for at, minutes in spec:
        hour, minute = (int(x) for x in at.split(":"))
        start = base + timedelta(hours=hour, minutes=minute)
        rows.append({"start": start, "end": start + timedelta(minutes=minutes), "summary": f"一名男子在院子里干活 {at}"})
        marks.append({"start": start, "end": start + timedelta(minutes=minutes), "confidence": 0.9})
    return rows, marks


class BlockGroupingTest(unittest.TestCase):
    def test_gap_of_exactly_45_minutes_merges_46_does_not(self):
        rows, marks = synthetic([("08:00", 5), ("08:50", 5)])   # 08:05 -> 08:50 is 45
        self.assertEqual(len(f.person_blocks(rows, marks)), 1)
        rows, marks = synthetic([("08:00", 5), ("08:51", 5)])   # 46
        self.assertEqual(len(f.person_blocks(rows, marks)), 2)

    def test_more_than_six_blocks_merge_the_closest_pair_until_six(self):
        # eight visits two hours apart, except 12:00 / 13:50 (closest, 100 minutes) and 06:00 / 07:50.
        rows, marks = synthetic([("06:00", 5), ("07:50", 5), ("10:00", 5), ("12:00", 5), ("13:50", 5), ("16:00", 5),
                                 ("18:00", 5), ("20:00", 5)])
        blocks = f.person_blocks(rows, marks)
        self.assertEqual(len(blocks), 6)
        self.assertEqual([b["label"] for b in blocks],
                         ["06:00–07:55", "10:00", "12:00–13:55", "16:00", "18:00", "20:00"])

    def test_ties_merge_the_earlier_pair(self):
        rows, marks = synthetic([("06:00", 5), ("08:00", 5), ("10:00", 5), ("12:00", 5), ("14:00", 5), ("16:00", 5), ("18:00", 5)])
        self.assertEqual([b["label"] for b in f.person_blocks(rows, marks)],
                         ["06:00–08:05", "10:00", "12:00", "14:00", "16:00", "18:00"])

    def test_only_person_visits_are_blocked(self):
        rows, marks = synthetic([("08:00", 5)])
        rows.append({"start": rows[0]["start"] + timedelta(minutes=20), "end": rows[0]["start"] + timedelta(minutes=25),
                     "summary": "庭院空无一人，场景静止"})
        self.assertEqual(len(f.person_blocks(rows, marks)[0]["visits"]), 1)

    def test_no_person_no_blocks(self):
        rows, _ = synthetic([("08:00", 5)])
        self.assertEqual(f.person_blocks(rows, []), [])

    def test_label_of_a_single_visit_and_of_a_run_that_passes_midnight(self):
        rows, marks = synthetic([("23:50", 20)])
        self.assertEqual(f.person_blocks(rows, marks)[0]["label"], "23:50")
        rows, marks = synthetic([("23:30", 5), ("23:50", 20)])
        self.assertEqual(f.person_blocks(rows, marks)[0]["label"], "23:30–24:00")

    def test_real_days_match_golden(self):
        self.assertEqual("\n".join(b["label"] for b in BLOCKS_1105), golden("blocks-11-05"))
        self.assertEqual("\n".join(b["label"] for b in BLOCKS_1102), golden("blocks-11-02"))
        for blocks, day in ((BLOCKS_1105, "2026-11-05"), (BLOCKS_1102, "2026-11-02")):
            self.assertLessEqual(len(blocks), 6)
            self.assertEqual(sum(len(b["visits"]) for b in blocks), f.day_facts(DAYS[day], MARKS)["person"])


class RequestTextTest(unittest.TestCase):
    def test_strip_times(self):
        cases = {
            "12:56 一名男子在院中坐着；12:58 该女子离开": "一名男子在院中坐着；该女子离开",
            "凌晨 3 点 49 分，庭院内挂满白色条状物；至 3 点 51 分，画面依旧静止": "庭院内挂满白色条状物；画面依旧静止",
            "一名男子穿过庭院": "一名男子穿过庭院",
        }
        for raw, wanted in cases.items():
            self.assertEqual(f.strip_times(raw), wanted, raw)

    def test_the_model_sees_no_time_in_the_request(self):
        for blocks in (BLOCKS_1105, BLOCKS_1102):
            text = f.activity_request_text(blocks)
            self.assertEqual(f.output_candidates(text), [])

    def test_request_text_matches_golden(self):
        self.assertEqual(f.activity_request_text(BLOCKS_1105), golden("activity-request-11-05"))

    def test_prompt_byte_exact(self):
        self.assertEqual(
            f.ACTIVITY_PROMPT,
            "下面是家里院子这一天里有人的几个时间段，每段列出了那段时间里每次来访的描述。\n"
            "给每一段写一句话，说清楚那段时间人在做什么，不超过 20 个汉字。\n"
            "只根据描述写具体的动作和物品，例如“清扫院子、整理蔬菜”“搬运货物上三轮车”；"
            "不要写时间、数字，也不要做任何比较（比平时、提前、推迟、增多、减少）。\n"
            "描述里只有“人影”“模糊”而没有具体动作的段，写“有人短暂出现”。\n"
            "不要猜测任何人的身份。按“1. …”“2. …”逐行输出，一段一行，段数和给出的一致，不要写别的。\n"
            "不要用这些词：清晨至、午后至、傍晚至夜间、整体、基本静止、这是一段、监控录像、画面显示。")


class ValidatorTest(unittest.TestCase):
    def test_a_good_answer_has_no_errors(self):
        text = "1. 清扫院子、整理蔬菜\n2. 搬运货物上三轮车\n3. 有人短暂出现"
        self.assertEqual(f.validate_activity(text, 3), [])
        self.assertEqual(f.parse_activity(text), {1: "清扫院子、整理蔬菜", 2: "搬运货物上三轮车", 3: "有人短暂出现"})

    def test_wrong_line_count(self):
        self.assertEqual(f.validate_activity("1. 清扫院子\n2. 整理蔬菜", 3), ["只有 2 行，需要 3 行，每段一行"])

    def test_digits_times_and_comparisons_are_errors_named_per_line(self):
        text = "1. 凌晨清扫院子\n2. 搬运 3 个箱子\n3. 比平时早整理蔬菜\n4. 提前离开"
        self.assertEqual(f.validate_activity(text, 4), [
            "第 1 行写了时间词“凌晨”",
            "第 2 行写了数字",
            "第 3 行写了比较词“比平时”",
            "第 4 行写了比较词“提前”",
        ])

    def test_over_length_is_an_error(self):
        text = "1. " + "清扫院子" * 6
        self.assertEqual(f.validate_activity(text, 1), ["第 1 行超过 20 个汉字"])

    def test_numbering_must_be_one_to_n(self):
        self.assertEqual(f.validate_activity("1. 清扫\n3. 整理", 2), ["编号不是 1 到 2"])

    def test_retry_note_names_the_errors(self):
        self.assertEqual(f.activity_retry_note(["第 2 行写了数字"]),
                         "上一次的回答有这些问题：第 2 行写了数字。请重写，仍按同样的格式，只输出重写后的几行。")


class FallbackTest(unittest.TestCase):
    def test_fallback_is_the_longest_visit_sentence_cut_to_20(self):
        block = BLOCKS_1105[0]
        longest = max(block["visits"], key=lambda r: (r["end"] - r["start"]).total_seconds())
        phrase = f.fallback_phrase(block)
        self.assertEqual(phrase, f.strip_leading_time(longest["summary"])[:20] + ("…" if len(f.strip_leading_time(longest["summary"])) > 20 else ""))

    def test_final_phrases_take_the_valid_lines_and_fall_back_for_the_rest(self):
        text = "1. 清扫院子\n2. 搬运 3 个箱子\n3. 整理蔬菜"
        blocks = [BLOCKS_1105[0], BLOCKS_1105[1], BLOCKS_1105[2]]
        result = f.final_phrases(text, blocks)
        self.assertEqual([(p, s) for p, s in result][0], ("清扫院子", "model"))
        self.assertEqual(result[1], (f.fallback_phrase(blocks[1]), "fallback"))
        self.assertEqual(result[2], ("整理蔬菜", "model"))

    def test_one_line_per_visit_instead_of_per_block_falls_back_everywhere(self):
        # 10-26, run 1: two blocks, twenty lines. The first two lines are valid on their own
        # but describe the first two visits, not the blocks.
        text = "\n".join(f"{i}. 清扫院子" for i in range(1, 21))
        result = f.final_phrases(text, BLOCKS_1105[:2])
        self.assertEqual([s for _, s in result], ["fallback", "fallback"])

    def test_an_unparseable_answer_falls_back_everywhere(self):
        result = f.final_phrases("今天院子里有人干活。", BLOCKS_1105[:2])
        self.assertEqual([s for _, s in result], ["fallback", "fallback"])


class ComposeTest(unittest.TestCase):
    def test_summary_is_the_activity_block_then_the_code_lines(self):
        phrases = [(f"动作{i}", "model") for i in range(len(BLOCKS_1105))]
        facts = f.day_facts(DAYS["2026-11-05"], MARKS)
        base = f.baseline([f.day_facts(DAYS["2026-11-03"], MARKS)])
        items = f.differences(facts, base)
        summary = f.compose_activity_summary(BLOCKS_1105, phrases, items)
        lines = summary.splitlines()
        self.assertEqual(lines[0], "做了什么：")
        self.assertEqual(lines[1], BLOCKS_1105[0]["label"] + " 动作0")
        self.assertEqual(lines[1 + len(BLOCKS_1105)], f.compare_line(items))

    def test_no_blocks_says_so(self):
        self.assertEqual(f.compose_activity_summary([], [], []).splitlines()[0], "做了什么：全天没有人来过。")


class GroundingTest(unittest.TestCase):
    def test_overlap_counts_phrase_bigrams_found_in_the_sources(self):
        sources = ["一名男子在庭院清扫并驾驶三轮车离开", "女子在晾晒蔬菜的院子里整理物品"]
        self.assertGreaterEqual(f.grounding_overlap("清扫庭院、整理物品", sources), 0.5)
        self.assertLess(f.grounding_overlap("修理摩托车发动机", sources), 0.5)

    def test_the_stock_phrase_has_no_special_case_since_round_4(self):
        # Round 3 scored it 1.0 whatever the block said (PLAN §11.1); now it is scored like any phrase.
        self.assertLess(f.grounding_overlap("有人短暂出现", ["模糊人影"]), f.GROUNDING_OK)


if __name__ == "__main__":
    unittest.main(verbosity=2)
