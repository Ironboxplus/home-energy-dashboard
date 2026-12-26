"""§12 of PLAN-2026-11-06-daily-summary-ab.md (H2): the prompt is untouched, the
check is looser. Over-long limit 20 -> 30 Han characters, "猫短暂出现" is no longer a
stock phrase, an answer under 4 Han characters is an error, the fallback is cut
to 30.

The answers are real ones, from round 4's results.jsonl (arm H) and round 3's
(arm G, for "有人短暂出现", which H never wrote). No mocks.
"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

import daily_facts as f  # noqa: E402
from test_daily_facts_h import DAYS, MARKS, block_at  # noqa: E402

# H, 10-28 10:01, run 2 first answer: 25 Han characters
LONG_GOOD = "女子抱孩子进院互动，男子活动整理物品，老人推电动车入棚。"
# H, 10-23 01:35, run 1 retry: 20 Han characters, with a cat
CAT = "浅色人进出庭院，电线横穿，白物飞过，猫短暂出现。"
# H, 10-25 03:06, both runs: the whole answer
NOTHING = "无"
# G, round 3, many days: the stock phrase
STOCK = "有人短暂出现"


class CheckTest(unittest.TestCase):
    def test_a_good_answer_of_25_characters_passes_now_and_did_not_before(self):
        self.assertEqual(f.han_count(LONG_GOOD), 25)
        self.assertIsNotNone(f.block_phrase_error(LONG_GOOD))
        self.assertIsNone(f.block_phrase_error_2(LONG_GOOD))

    def test_the_cat_answer_passes_now_and_did_not_before(self):
        self.assertIn("短暂出现", f.block_phrase_error(CAT))
        self.assertIsNone(f.block_phrase_error_2(CAT))

    def test_a_single_character_answer_fails(self):
        self.assertIsNone(f.block_phrase_error(NOTHING))
        self.assertIn("少于 4 个汉字", f.block_phrase_error_2(NOTHING))

    def test_the_stock_phrase_with_a_person_still_fails(self):
        self.assertIn("人短暂出现", f.block_phrase_error_2(STOCK))

    def test_the_other_banned_words_still_fail(self):
        self.assertIn("有人出现", f.block_phrase_error_2("院子里有人出现后离开"))
        self.assertIn("无人", f.block_phrase_error_2("全程无人经过庭院"))

    def test_over_30_still_fails_and_30_passes(self):
        self.assertIn("超过 30 个汉字", f.block_phrase_error_2("搬" * 31))
        self.assertIsNone(f.block_phrase_error_2("搬运纸箱" * 7 + "到棚"))

    def test_the_limit_names_are_pinned(self):
        self.assertEqual((f.ACTIVITY_ACCEPT_MAX_HAN, f.ACTIVITY_MIN_HAN, f.ACTIVITY_MAX_HAN), (30, 4, 20))
        self.assertEqual(f.ACTIVITY_BANNED_WORDS_2, ("人短暂出现", "有人出现", "无人"))
        self.assertEqual(f.ACTIVITY_BANNED_WORDS, ("短暂出现", "有人出现", "无人"))

    def test_the_prompt_is_unchanged(self):
        self.assertIn("不超过 20 个汉字", f.ACTIVITY_BLOCK_PROMPT)

    def test_the_other_rules_are_the_same(self):
        self.assertIn("不止一行", f.block_phrase_error_2("穿过庭院\n进入室内"))
        self.assertIn("时间词", f.block_phrase_error_2("夜间有人穿过庭院进入室内"))
        self.assertIn("数字", f.block_phrase_error_2("3人穿过庭院进入室内"))
        self.assertIn("比较词", f.block_phrase_error_2("比平时更早穿过庭院"))


class BlockPhraseTest(unittest.TestCase):
    def test_nothing_falls_back_to_the_blocks_sentence_cut_at_30(self):
        block = block_at("2026-10-25", "03:06")
        phrase, source = f.block_phrase_2(block, NOTHING, None)
        self.assertEqual(source, "fallback")
        self.assertEqual(phrase, f.fallback_phrase(block, 30))
        self.assertEqual(len(phrase), 31)
        self.assertTrue(phrase.endswith("…"))
        self.assertEqual(f.block_phrase(block, NOTHING, None), ("无", "model"))   # H, as it was

    def test_the_first_answer_is_used_when_valid(self):
        block = block_at("2026-10-25", "03:06")
        self.assertEqual(f.block_phrase_2(block, LONG_GOOD, None), (LONG_GOOD, "model"))

    def test_a_bad_first_answer_gives_way_to_a_good_retry(self):
        block = block_at("2026-10-25", "03:06")
        self.assertEqual(f.block_phrase_2(block, STOCK, LONG_GOOD), (LONG_GOOD, "model"))

    def test_both_bad_falls_back(self):
        block = block_at("2026-10-25", "03:06")
        self.assertEqual(f.block_phrase_2(block, STOCK, NOTHING)[1], "fallback")

    def test_a_static_block_is_still_written_by_code(self):
        block = block_at("2026-10-25", "23:54")
        self.assertEqual(f.block_phrase_2(block, None, None), (f.ACTIVITY_CODE_PHRASE, "code"))

    def test_the_old_fallback_is_still_cut_at_20(self):
        block = block_at("2026-10-25", "03:06")
        self.assertEqual(len(f.fallback_phrase(block)), 21)


class RequestTextTest(unittest.TestCase):
    """Rollout plan §2.3: the 150-character cut per visit becomes 3000 characters per block shared by its visits."""

    def test_the_default_is_the_old_cut_and_the_03_06_block_loses_the_person_walking(self):
        block = block_at("2026-10-25", "03:06")
        self.assertEqual(len(block["visits"]), 1)
        old = f.block_request_text(block)
        self.assertNotIn("走出", old)
        self.assertLessEqual(len(old), 2 + f.ACTIVITY_SENTENCE_CHARS + 1)

    def test_with_3000_characters_the_03_06_block_keeps_the_person_walking_out_of_the_doorway(self):
        block = block_at("2026-10-25", "03:06")
        new = f.block_request_text(block, f.BLOCK_INPUT_CHARS)
        self.assertIn("走出", new)
        self.assertIn("穿过庭院", new)
        self.assertGreater(len(new), 1000)
        self.assertTrue(f.block_has_action(block))

    def test_a_block_of_twenty_visits_is_cut_exactly_as_before(self):
        block = block_at("2026-11-02", "05:31")
        self.assertGreaterEqual(len(block["visits"]), 20)
        self.assertEqual(f.block_request_text(block, f.BLOCK_INPUT_CHARS), f.block_request_text(block))

    def test_the_share_is_equal_and_never_below_150(self):
        block = {"visits": [{"summary": "甲" * 2000}, {"summary": "乙" * 1000}]}
        text = f.block_request_text(block, 3000).splitlines()
        self.assertEqual([len(line) for line in text], [2 + 1500 + 1, 2 + 1000])      # 3000 // 2 = 1500 each; the short one is not padded
        many = {"visits": [{"summary": "丙" * 400}] * 30}
        self.assertEqual({len(line) for line in f.block_request_text(many, 3000).splitlines()}, {2 + 150 + 1})

    def test_the_constants_are_pinned(self):
        self.assertEqual((f.BLOCK_INPUT_CHARS, f.ACTIVITY_SENTENCE_CHARS, f.DAILY_REQUEST_ERRORS_MAX), (3000, 150, 3))


if __name__ == "__main__":
    unittest.main()
