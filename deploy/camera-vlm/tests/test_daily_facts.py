"""Pins daily_facts.py byte-for-byte (PLAN-2026-11-06-daily-summary-ab.md §7).

Fixture: tests/fixtures/daily_facts_rows.json is three real days (2026-11-03,
-04, -05) of camera_event_narrative rows exactly as exported from `.88`; the
*.golden.txt files next to it are the strings the code produced for 11-05
(baseline = 11-03 and 11-04) and were read through once by a person. A change
to any prompt, format or threshold has to change a golden file on purpose.

No mocks: pure functions over real rows.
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


def golden(name: str) -> str:
    # Universal newlines: git on Windows may check the file out with CRLF, the code only ever emits LF.
    with open(os.path.join(FIXTURES, name + ".golden.txt"), encoding="utf-8") as handle:
        return handle.read()


with open(os.path.join(FIXTURES, "daily_facts_rows.json"), encoding="utf-8") as handle:
    DAYS = f.rows_by_day(f.rows_from_export(json.load(handle)))
FACTS = {day: f.day_facts(rows) for day, rows in DAYS.items()}
BASE = f.baseline([FACTS["2026-11-03"], FACTS["2026-11-04"]])
TODAY = DAYS["2026-11-05"]


class ClassifyTest(unittest.TestCase):
    def flags(self, text):
        flag = f.classify(text)
        return tuple(key for key in ("person", "animal_only", "quiet", "fault") if flag[key])

    def test_real_sentences(self):
        self.assertEqual(self.flags("一名男子从左侧走出，穿过院子走向镜头方向。"), ("person",))
        self.assertEqual(self.flags("一名戴帽者先在院子操作后移向房屋后方"), ("person",))
        self.assertEqual(self.flags("12:23 庭院空无一人，12:24 一只猫出现走向食盆，12:25 该猫离开画面。"), ("animal_only",))
        self.assertEqual(self.flags("这是一段夜间监控录像，画面显示一个庭院内空无一人，所有物体均保持静止，无任何变化。"), ("quiet",))
        self.assertEqual(self.flags("凌晨时分，监控画面持续显示庭院内空无一人且所有物品保持静止，期间未发生任何人员或动物活动。"), ("quiet",))
        self.assertEqual(self.flags("这是一段夜间监控录像，画面显示一个庭院内晾晒着大量蔬菜，期间一只深色小动物（疑似猫）在地面短暂出现后离开。"),
                         ("animal_only",))

    def test_negated_person_and_animal_are_not_a_person_or_animal(self):
        self.assertEqual(self.flags("场景保持静止，没有任何人或动物出现。"), ("quiet",))
        self.assertEqual(self.flags("全程静止，无任何人员或物体移动。"), ("quiet",))

    def test_fault_can_come_with_a_person(self):
        self.assertEqual(self.flags("19:08 一名人员从左侧进入庭院并走进室内；19:09 画面随后出现技术故障。"), ("person", "fault"))

    def test_nothing_matched_is_none_of_the_three(self):
        self.assertEqual(self.flags("一道光束扫过地面。"), ())


class CleaningTest(unittest.TestCase):
    def test_leading_time_forms(self):
        cases = {
            "19:08 一名人员从左侧进入": "一名人员从左侧进入",
            "从 14:49 到 15:06，监控记录了庭院": "监控记录了庭院",
            "凌晨 3 点 49 分，庭院内挂满白色条状物": "庭院内挂满白色条状物",
            "上午 10 点 22 分至 10 点 34 分，一名男子": "一名男子",
            "从上午 9 点 36 分起，庭院中陆续出现": "庭院中陆续出现",
            "13:59 至 14:01 期间，一男一女": "一男一女",
            "约 06:06 起，一名身穿": "一名身穿",
            "一名男子从左侧走出，穿过院子": "一名男子从左侧走出，穿过院子",
        }
        for raw, cleaned in cases.items():
            self.assertEqual(f.strip_leading_time(raw), cleaned, raw)

    def test_only_the_leading_time_goes(self):
        self.assertEqual(f.strip_leading_time("12:56 一名男子坐着；12:58 该女子离开"), "一名男子坐着；12:58 该女子离开")

    def test_visit_lines_match_golden(self):
        self.assertEqual(f.visit_lines(TODAY), golden("visits-11-05"))

    def test_quiet_and_fault_only_visits_are_not_listed(self):
        listed = f.visit_lines(TODAY).splitlines()
        self.assertEqual(len(listed), 35)  # 38 visits - 3 quiet
        self.assertTrue(all("（" in line and line[5] == "（" for line in listed))


class FactsTest(unittest.TestCase):
    def test_facts_block_matches_golden(self):
        self.assertEqual(f.facts_block(FACTS["2026-11-05"]), golden("facts-11-05"))

    def test_counts(self):
        facts = FACTS["2026-11-05"]
        self.assertEqual((facts["total"], facts["person"], facts["animal_only"], facts["quiet"], facts["fault"]), (38, 31, 4, 3, 3))
        self.assertEqual(facts["buckets"], [0, 7, 6, 8, 8, 2, 0])
        self.assertEqual(facts["last_recording_minutes"], 19 * 60 + 9)

    def test_visit_running_past_midnight_ends_at_24(self):
        rows = f.rows_from_export([{"event_start": "2026-11-05T15:50:00.000Z", "event_end": "2026-11-05T16:05:00.000Z",
                                    "summary": "一名男子在庭院活动"}])
        facts = f.day_facts(rows)
        self.assertEqual(facts["last_recording_minutes"], 1440)
        self.assertEqual(f.facts_block(facts).splitlines()[-1], "- 最后一段录像 24:00。")

    def test_longest_gap_includes_the_tail_to_midnight(self):
        gap_start, gap_end = FACTS["2026-11-05"]["gap"]
        self.assertEqual((f"{gap_start:%H:%M}", f"{gap_end:%d %H:%M}"), ("19:09", "06 00:00"))


class BaselineTest(unittest.TestCase):
    def test_quantile_is_linear(self):
        self.assertEqual(f.quantile([1, 2, 3, 4], 0.5), 2.5)
        self.assertEqual(f.quantile([10], 0.9), 10)
        self.assertAlmostEqual(f.quantile([0, 10], 0.1), 1.0)

    def test_baseline_of_two_days(self):
        self.assertEqual(BASE["days"], 2)
        self.assertEqual(BASE["person"]["median"], 31.5)
        self.assertEqual(f.hhmm(BASE["last_recording"]["median"]), "23:06")

    def test_no_previous_days_means_no_baseline_and_no_differences(self):
        self.assertIsNone(f.baseline([]))
        self.assertEqual(f.differences(FACTS["2026-11-05"], None), [])

    def test_differences_match_golden(self):
        self.assertEqual(f.differences_block(f.differences(FACTS["2026-11-05"], BASE)), golden("diff-11-05"))

    def test_last_recording_rule_fires_on_the_stuck_day(self):
        texts = [item["text"] for item in f.differences(FACTS["2026-11-05"], BASE)]
        self.assertEqual(texts[0], "最后一段录像 19:09，平时通常在 23:06 前后。")

    def test_nothing_crossing_a_threshold_is_said_so(self):
        self.assertEqual(f.differences_block([]), "和平时比（由程序计算，准确）：\n- 没有明显不同。")

    def test_thresholds(self):
        base = f.baseline([FACTS["2026-11-03"], FACTS["2026-11-04"]])
        today = dict(FACTS["2026-11-04"])
        today["person"] = 36
        self.assertEqual([i["text"] for i in f.differences(today, base) if "有人来访 36" in i["text"]], [])  # 4.5 off, under 5
        today["person"] = 20
        self.assertEqual([i["text"] for i in f.differences(today, base) if "有人来访 20" in i["text"]],
                         ["有人来访 20 次，平时约 32 次。"])

    def test_bucket_rules(self):
        usual = dict(FACTS["2026-11-05"])
        usual["buckets"] = [0, 0, 6, 0, 0, 4, 0]
        base = f.baseline([usual])
        today = dict(usual)
        today["buckets"] = [1, 0, 0, 1, 2, 4, 1]
        texts = [i["text"] for i in f.differences(today, base) if "点有人来访" in i["text"]]
        self.assertEqual(texts, [
            "0–6 点有人来访 1 次，平时这个时段通常没有。",   # night: one is enough
            "9–12 点有人来访 0 次，平时约 6 次。",
            "15–18 点有人来访 2 次，平时这个时段通常没有。",  # daytime needs two: the 1 at 12-15 is not said
            "21–24 点有人来访 1 次，平时这个时段通常没有。",
        ])


class KeyVisitsTest(unittest.TestCase):
    def test_eight_person_visits_in_time_order(self):
        chosen = f.key_visits(TODAY, BASE)
        self.assertEqual(len(chosen), 8)
        self.assertEqual([r["start"] for r in chosen], sorted(r["start"] for r in chosen))
        self.assertEqual([f"{r['start']:%H:%M}" for r in chosen],
                         ["06:10", "07:35", "09:36", "09:58", "11:37", "14:49", "16:24", "16:58"])

    def test_first_and_last_person_visit_get_the_bonus(self):
        scores = {f"{row['start']:%H:%M}": score for score, row in f.key_visit_scores(TODAY, BASE)}
        self.assertGreater(scores["06:10"], scores["06:38"])
        self.assertGreater(scores["19:08"], scores["19:00"])


class PromptAndBodyTest(unittest.TestCase):
    def test_production_prompt_is_the_production_text(self):
        # Literal, not an import of narrate_visits.DAILY_PROMPT, so that editing
        # production's prompt turns this red instead of moving both sides.
        self.assertEqual(
            f.PRODUCTION_DAILY_PROMPT,
            "下面是同一天里按时间先后记录的每一次活动的描述。用一到两句简短的中文说清这一天"
            "大致的情况，比如哪些时段有人来、哪些时段一直没有动静。只根据下面列出的内容来说，"
            "不要补充没有提到的事情，不要猜测任何人的身份，不要逐条复述。")

    def test_task_prompts_byte_exact(self):
        head = ("下面是家里院子这一天的监控记录，写给家里人看，让他们读一眼就知道有没有需要注意的事。\n"
                "这个院子的日常是：晾晒和整理蔬菜、搬运货物、骑或开三轮车和电动车、猫狗走动。"
                "这些是平常的事，只用一句话概括，不要展开。\n"
                "只根据下面给出的“事实”和“来访”来写：数字和时间以事实为准，不要自己数，"
                "不要补充没有提到的事情，不要猜测任何人的身份。\n"
                "按下面的格式写，最多三行，三行合计不超过 90 个汉字：\n"
                "重点：最值得知道的一两件事；没有就写“没什么特别的”。\n")
        compare = "和平时比：只照抄或改写“和平时比”里列出的条目，不要自己推断比平时多或少；没有条目就写“无”。\n"
        tail = ("录像：只在事实里说到录像中断或长时间没有录像时才写这一行，否则不要写这一行。\n"
                "不要用这些词：清晨至、午后至、傍晚至夜间、整体、基本静止、这是一段、监控录像、画面显示。")
        self.assertEqual(f.TASK_PROMPT, head + tail)
        self.assertEqual(f.TASK_PROMPT_WITH_COMPARE, head + compare + tail)

    def test_each_arm_matches_golden(self):
        for arm in "ABCDE":
            prompt, rest, _ = f.arm_input(arm, TODAY, BASE)
            self.assertEqual(prompt + "\n\n" + rest, golden(f"arm-{arm}-11-05"), arm)

    def test_max_tokens_per_arm(self):
        self.assertEqual([f.arm_input(arm, TODAY, BASE)[2] for arm in "ABCDE"], [160, 160, 200, 200, 200])

    def test_body_shape(self):
        body = f.build_request_body("Qwen/Qwen3.5-4B", "P", "rest", 200)
        self.assertEqual(body, {"model": "Qwen/Qwen3.5-4B", "messages": [{"role": "user", "content": "P\n\nrest"}],
                                "temperature": 0.2, "max_tokens": 200, "enable_thinking": False})

    def test_arm_a_is_what_production_sends(self):
        from narrate_visits import build_daily_summary_body
        if datetime.now().astimezone().utcoffset().total_seconds() != 8 * 3600:
            self.skipTest("narrate_visits formats the local clock; this machine is not on Shanghai time")
        described = [{"start_ms": int(row["start"].timestamp() * 1000), "summary": row["summary"]} for row in TODAY]
        production = build_daily_summary_body(described, extra_body={"enable_thinking": False})
        prompt, rest, max_tokens = f.arm_input("A", TODAY, BASE)
        ours = f.build_request_body("x", prompt, rest, max_tokens)
        self.assertEqual(ours["messages"], production["messages"])
        self.assertEqual((ours["temperature"], ours["max_tokens"], ours["enable_thinking"]),
                         (production["temperature"], production["max_tokens"], production["enable_thinking"]))


class ScoringTest(unittest.TestCase):
    def test_han_count_and_forbidden(self):
        self.assertEqual(f.han_count("重点：今天有 3 人来 abc。"), 7)
        self.assertEqual(f.forbidden_hits("整体来看，这是一段监控录像，整体安静"), 4)
        self.assertEqual(f.forbidden_hits("今天有人来了三次"), 0)

    def test_output_times(self):
        self.assertEqual(f.output_candidates("06:10 到 19 点 08 分，晚上 7 点半，7 点"),
                         [[370], [1148], [1170], [420, 1140]])
        self.assertEqual(f.output_times("06:10 到 19 点 08 分"), [370, 1148])

    def test_fact_errors(self):
        facts, diff = f.facts_block(FACTS["2026-11-05"]), f.differences_block(f.differences(FACTS["2026-11-05"], BASE))
        self.assertEqual(f.fact_errors("19:09 之后没有录像，有人来访 31 次。", facts, diff), 0)
        self.assertEqual(f.fact_errors("22:30 之后没有录像。", facts, diff), 1)
        self.assertEqual(f.fact_errors("有人来访 45 次。", facts, diff), 1)
        self.assertEqual(f.fact_errors("6 点到 9 点有人 7 次。", facts, diff), 0)

    def test_parse_output(self):
        text = "重点：19:09 起没有录像。\n和平时比：最后一段录像 19:09，平时 23:06。\n"
        self.assertEqual(f.parse_output(text), {"重点": "19:09 起没有录像。", "和平时比": "最后一段录像 19:09，平时 23:06。"})

    def test_diff_line_scores(self):
        items = f.differences(FACTS["2026-11-05"], BASE)
        covered = "重点：没什么特别的。\n和平时比：最后一段录像 19 点 09 分，最早有人 06:10。"
        self.assertEqual(f.diff_line_scores(items, covered), {"covered": 2, "covered_strict": 2, "total": 3, "invented": 0})
        # The last person (19:08) is a minute from the last recording (19:09): only a clause saying 最晚 covers it.
        self.assertEqual(f.diff_line_scores(items, "和平时比：最晚 19:08 有人。"), {"covered": 1, "covered_strict": 1, "total": 3, "invented": 0})
        invented = "和平时比：今天比平时多了几个人。"
        self.assertEqual(f.diff_line_scores(items, invented), {"covered": 0, "covered_strict": 0, "total": 3, "invented": 1})
        self.assertEqual(f.diff_line_scores(items, "和平时比：无"), {"covered": 0, "covered_strict": 0, "total": 3, "invented": 0})

    def test_paraphrase_counts_as_a_mention_but_not_as_strict(self):
        items = f.differences(FACTS["2026-11-05"], BASE)
        line = "和平时比：最早有人提前约 4 小时，录像比平时早停。"
        self.assertEqual(f.diff_line_scores(items, line), {"covered": 2, "covered_strict": 0, "total": 3, "invented": 0})

    def test_says_recording_stopped(self):
        last = 19 * 60 + 9
        self.assertTrue(f.says_recording_stopped("19:09 之后没有录像。", last))
        self.assertFalse(f.says_recording_stopped("白天有人来过。", last))
        self.assertFalse(f.says_recording_stopped("22:00 之后没有录像。", last))


if __name__ == "__main__":
    unittest.main(verbosity=2)
