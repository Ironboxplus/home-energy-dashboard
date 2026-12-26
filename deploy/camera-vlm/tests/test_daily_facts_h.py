"""Round 4 of PLAN-2026-11-06-daily-summary-ab.md §11 (arm H): one request per
time block, no examples and no stock phrase in the prompt, a block whose
descriptions say nobody did anything is written by code, and a phrase that is
a stock phrase or a copy of the prompt is an error.

Fixtures: real days (rows + YOLO marks as exported from `.88`): 10-24, 10-25,
11-02, 11-05. The blocks the plan names, as the real rows turned out:
  10-25 03:06  NOT static: its 1260-character row merges a quiet night with a person
               walking out of the doorway and across the yard -> asked of the model
  10-24 03:14  "一名…的人出现并穿过庭院，随后…进入室内"        -> asked of the model
  11-02 05:31  twenty visits of sweeping and carrying           -> asked of the model
  10-25 23:54  "画面全程静止，未出现任何人员或物体移动"          -> written by code
No mocks.
"""
import json
import os
import sys
import unittest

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


MARKS = f.person_marks_from_export(load("daily_facts_marks.json") + load("daily_facts_marks_1102.json")
                                   + load("daily_facts_marks_1024_1025.json"))
DAYS = f.rows_by_day(f.rows_from_export(load("daily_facts_rows.json") + load("daily_facts_rows_1102.json")
                                        + load("daily_facts_rows_1024_1025.json")))


def block_at(day, label_start):
    for block in f.person_blocks(DAYS[day], MARKS):
        if block["label"].startswith(label_start):
            return block
    raise KeyError((day, label_start))


class ActionWordsTest(unittest.TestCase):
    def test_a_block_of_only_static_sentences_has_no_action(self):
        block = block_at("2026-10-25", "23:54")
        self.assertIn("全程静止", block["visits"][0]["summary"])
        self.assertFalse(f.block_has_action(block))

    def test_the_03_06_block_is_a_merged_row_with_a_person_walking_in_it(self):
        block = block_at("2026-10-25", "03:06")
        self.assertIn("没有任何人", block["visits"][0]["summary"])
        self.assertIn("从左侧门口走出", block["visits"][0]["summary"])
        self.assertTrue(f.block_has_action(block))

    def test_a_person_crossing_the_yard_is_an_action(self):
        block = block_at("2026-10-24", "03:14")
        self.assertIn("穿过庭院", block["visits"][0]["summary"])
        self.assertTrue(f.block_has_action(block))

    def test_a_morning_of_sweeping_and_carrying_is_an_action(self):
        self.assertTrue(f.block_has_action(block_at("2026-11-02", "05:31")))

    def test_scene_words_are_not_actions(self):
        for text in ("夜间监控显示庭院内停放着一辆电动车，背景堆放着水桶，前景晾晒着衣物，场景保持静止，走廊区域无变化。",
                     "场景中一只猫出现，扫帚靠在墙边，满载蔬菜的三轮车停在一旁。"):
            self.assertFalse(f.text_has_action(text), text)

    def test_negated_clauses_do_not_count(self):
        self.assertFalse(f.text_has_action("期间没有人员进出，也没有任何人走动，场景保持静止。"))
        self.assertTrue(f.text_has_action("没有人说话，随后一名男子走进屋内。"))

    def test_every_real_block_of_the_fixture_days(self):
        # which blocks are written by code, pinned on the real days
        found = {}
        for day in ("2026-10-24", "2026-10-25", "2026-11-02", "2026-11-05"):
            found[day] = [(b["label"], f.block_has_action(b)) for b in f.person_blocks(DAYS[day], MARKS)]
        self.assertEqual(json.dumps(found, ensure_ascii=False, sort_keys=True), golden("block-actions"))


class PromptTest(unittest.TestCase):
    def test_prompt_byte_exact_and_has_no_example(self):
        self.assertEqual(
            f.ACTIVITY_BLOCK_PROMPT,
            "下面是家里院子里一段时间内每次来访的描述。\n"
            "用一句话说清楚这段时间里人具体做了哪些事，写动作和东西，不超过 20 个汉字。\n"
            "不要写时间、数字，不要做任何比较（比平时、提前、推迟、增多、减少），不要猜测任何人的身份。\n"
            "只输出这一句，不要编号，不要换行。\n"
            "不要用这些词：清晨至、午后至、傍晚至夜间、整体、基本静止、这是一段、监控录像、画面显示。")
        for stock in ("短暂出现", "有人出现", "清扫院子", "整理蔬菜", "搬运货物", "无人"):
            self.assertNotIn(stock, f.ACTIVITY_BLOCK_PROMPT)

    def test_the_code_phrase(self):
        self.assertEqual(f.ACTIVITY_CODE_PHRASE, "有人出现，描述里没写在做什么")

    def test_block_request_text_matches_golden(self):
        self.assertEqual(f.block_request_text(block_at("2026-11-05", "19:00")), golden("block-request-11-05-last"))

    def test_block_request_has_no_clock_time(self):
        for block in f.person_blocks(DAYS["2026-11-02"], MARKS):
            self.assertEqual(f.output_candidates(f.block_request_text(block)), [])


class PhraseErrorTest(unittest.TestCase):
    def test_a_good_phrase(self):
        self.assertIsNone(f.block_phrase_error("清扫地面、整理蔬菜"))

    def test_g_rules_still_apply(self):
        self.assertEqual(f.block_phrase_error("搬运 3 个箱子"), "写了数字")
        self.assertEqual(f.block_phrase_error("比平时早整理蔬菜"), "写了比较词“比平时”")
        self.assertEqual(f.block_phrase_error("凌晨清扫院子"), "写了时间词“凌晨”")
        self.assertEqual(f.block_phrase_error("清扫院子" * 6), "超过 20 个汉字")

    def test_more_than_one_line_is_an_error(self):
        self.assertEqual(f.block_phrase_error("清扫院子\n整理蔬菜"), "写了不止一行，只能写一句")

    def test_stock_words_are_errors_with_the_action_hint(self):
        for word, text in (("短暂出现", "有人短暂出现"), ("有人出现", "庭院有人出现"), ("无人", "庭院无人活动")):
            self.assertEqual(f.block_phrase_error(text), f"含“{word}”，请写这段里具体的动作和东西")

    def test_a_copy_of_a_prompt_phrase_is_an_error(self):
        self.assertEqual(f.block_phrase_error("写动作和东西。"), "和提示词里的一个词组完全相同，请写这段里具体的动作和东西")

    def test_retry_note(self):
        self.assertEqual(f.block_retry_note("写了数字"), "上一次的回答有这个问题：写了数字。请重写，仍只写一句，只输出这一句。")


class BlockPhraseTest(unittest.TestCase):
    def test_a_static_block_is_written_by_code_and_needs_no_request(self):
        block = block_at("2026-10-25", "23:54")
        self.assertEqual(f.block_phrase(block, None, None), (f.ACTIVITY_CODE_PHRASE, "code"))

    def test_a_valid_first_answer_is_the_model_s(self):
        block = block_at("2026-10-24", "03:14")
        self.assertEqual(f.block_phrase(block, "穿过庭院进入室内", None), ("穿过庭院进入室内", "model"))

    def test_an_invalid_first_answer_is_replaced_by_a_valid_retry(self):
        block = block_at("2026-10-24", "03:14")
        self.assertEqual(f.block_phrase(block, "有人短暂出现", "穿过庭院进入室内"), ("穿过庭院进入室内", "model"))

    def test_two_invalid_answers_fall_back_to_the_blocks_own_sentence(self):
        block = block_at("2026-10-24", "03:14")
        self.assertEqual(f.block_phrase(block, "有人短暂出现", "有人出现"), (f.fallback_phrase(block), "fallback"))

    def test_no_answer_falls_back(self):
        block = block_at("2026-10-24", "03:14")
        self.assertEqual(f.block_phrase(block, None, None), (f.fallback_phrase(block), "fallback"))


class GroundingWithoutTheStockCaseTest(unittest.TestCase):
    def test_the_stock_phrase_is_scored_like_any_other(self):
        self.assertLess(f.grounding_overlap("有人短暂出现", ["一名男子穿过庭院进入室内"]), f.GROUNDING_OK)
        self.assertEqual(f.grounding_overlap("有人短暂出现", ["有人短暂出现在门口"]), 1.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
