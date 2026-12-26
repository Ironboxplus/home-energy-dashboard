"""The H2 day summary in the live narrator (docs/plans/PLAN-2026-11-07-daily-summary-h2-rollout.md §2.2, §2.3).

Real SQLite queue holding real visit rows (the fixtures of 11-02..11-05 exported from `.88`), real marks files in
yolo_marker's format, a real local SSE server for the model. No mocks: what is asserted is what the model server
received and what the journal handed to the batch contains.
"""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from argparse import Namespace

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)
import daily_facts as f  # noqa: E402
import live_narrator  # noqa: E402
from live_narrator import iso_to_ms  # noqa: E402
from segment_queue import SegmentQueue  # noqa: E402
from sse_servers import ChatServer, answer  # noqa: E402

FIXTURES = os.path.join(HERE, "fixtures")
DAY = "2026-11-05"


def load(name):
    with open(os.path.join(FIXTURES, name), encoding="utf-8") as handle:
        return json.load(handle)


ROWS = load("daily_facts_rows.json")
MARKS = load("daily_facts_marks.json")


def marks_day(record):
    return f.parse_iso(record["start"]).strftime("%Y-%m-%d")


class Base(unittest.TestCase):
    def setUp(self):
        live_narrator.DAILY_REQUEST_ERRORS.clear()
        live_narrator.DAILY_BLOCK_ANSWERS.clear()
        live_narrator.DAILY_RETRY_AT.clear()
        self.addCleanup(live_narrator.DAILY_REQUEST_ERRORS.clear)
        self.addCleanup(live_narrator.DAILY_BLOCK_ANSWERS.clear)
        self.addCleanup(live_narrator.DAILY_RETRY_AT.clear)
        root = tempfile.mkdtemp(prefix="narrator-h2-")
        self.queue = SegmentQueue(os.path.join(root, "q.db3"))
        self.addCleanup(self.queue.close)
        self.marks_dir = os.path.join(root, "marks")
        os.makedirs(self.marks_dir)
        self.work_dir = os.path.join(root, "work")
        self.posts = []
        for number, row in enumerate(ROWS, 1):
            self.queue.enqueue([{"event_start": row["event_start"], "event_end": row["event_end"], "filename": f"2_{number}.mkv",
                                 "source_id": number, "size_bytes": 10}])
            self.queue.finish_attempt(row["event_start"], {"status": "done", "sentences": [row["summary"]]}, 0)
            self.queue.record_visit(row["event_start"], {"signature": "s", "summary": row["summary"]}, None)

    def write_marks(self, day, complete=True, signature=None):
        records = [m for m in MARKS if marks_day(m) == day]
        body = {"day": day, "signature": signature or f"sig-{day}", "complete": complete, "failed_segments": 0, "marks": records}
        with open(os.path.join(self.marks_dir, f"marks-{day}.json"), "w", encoding="utf-8") as handle:
            json.dump(body, handle, ensure_ascii=False)

    def all_marks(self, days=("2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06")):
        for day in days:
            self.write_marks(day)

    def start(self, script, **cloud_kwargs):
        self.model = ChatServer(script)
        self.addCleanup(self.model.close)
        self.cloud = live_narrator.CloudBackend(self.model.url, "m", "k", live_narrator.CLOUD_FRAME_WIDTH, 10_000_000, 100_000,
                                                retry_pauses=(), **cloud_kwargs)
        self.args = Namespace(cloud=self.cloud, local=None, work_dir=self.work_dir, marks_dir=self.marks_dir,
                              since="2026-10-06T00:00:00.000Z")

    def post_daily(self, args, day, journal_dir):
        with open(os.path.join(journal_dir, f"visits-{day}.json"), encoding="utf-8") as handle:
            self.posts.append((day, json.load(handle)))
        return True

    def unsettled(self, day):
        return self.queue.unsettled_between(*live_narrator.shanghai_day_window(day), live_narrator.MAX_ATTEMPTS) > 0

    def roll_up(self):
        inputs = live_narrator.activity_inputs(self.marks_dir, self.queue, DAY, self.unsettled)
        with contextlib.redirect_stderr(io.StringIO()) as log:
            written = live_narrator.write_activity_roll_up(self.args, DAY, live_narrator.day_visits_of(self.queue, DAY), inputs,
                                                           self.post_daily)
        self.cloud.retry_at = 0.0     # a failed request backs the cloud off; the next attempt is made after DAILY_RETRY_MS
        return written, log.getvalue()


class InputsTest(Base):
    def test_the_visit_rows_are_the_real_ones(self):
        rows = live_narrator.day_visit_rows(self.queue, DAY)
        expected = f.rows_by_day(f.rows_from_export(ROWS))[DAY]
        self.assertEqual([(r["start"], r["end"], r["summary"]) for r in rows], [(r["start"], r["end"], r["summary"]) for r in expected])

    def test_no_marks_file_means_no_inputs(self):
        self.assertIsNone(live_narrator.activity_inputs(self.marks_dir, self.queue, DAY, self.unsettled))

    def test_a_file_that_is_not_complete_means_no_inputs(self):
        self.write_marks(DAY, complete=False)
        self.assertIsNone(live_narrator.activity_inputs(self.marks_dir, self.queue, DAY, self.unsettled))

    def test_a_complete_file_gives_the_rows_the_marks_and_the_signature(self):
        self.all_marks()
        with contextlib.redirect_stderr(io.StringIO()) as log:
            inputs = live_narrator.activity_inputs(self.marks_dir, self.queue, DAY, self.unsettled)
        self.assertEqual(inputs["marks_signature"], f"sig-{DAY}")
        self.assertEqual(sorted(inputs["previous"]), ["2026-11-03", "2026-11-04"])      # the usual: the days that have both
        self.assertIn("the usual leaves out 2026-10-31 (no complete marks file)", log.getvalue())
        expected = f.person_marks_from_export([m for m in MARKS if marks_day(m) in ("2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05")])
        self.assertEqual(len(inputs["marks"]), len(expected))
        self.assertNotIn("sentence", log.getvalue())

    def test_a_previous_day_with_a_file_still_to_be_described_is_left_out_of_the_usual(self):
        self.all_marks()
        late = "2026-11-04T05:00:00.000Z"
        self.queue.enqueue([{"event_start": late, "event_end": "2026-11-04T05:00:10.000Z", "filename": "late.mkv", "source_id": 999,
                             "size_bytes": 10}])      # pending: 11-04 is not settled
        with contextlib.redirect_stderr(io.StringIO()) as log:
            inputs = live_narrator.activity_inputs(self.marks_dir, self.queue, DAY, self.unsettled)
        self.assertEqual(sorted(inputs["previous"]), ["2026-11-03"])
        self.assertIn("2026-11-04 (visits not all described yet)", log.getvalue())


class RollUpTest(Base):
    def blocks_answer(self, handler, request):
        answer(handler, "搬运物品并清扫院子")

    def test_a_day_is_one_request_per_block_with_the_prompt_untouched_and_the_summary_has_the_three_parts(self):
        self.all_marks()
        self.start(self.blocks_answer)
        written, log = self.roll_up()
        self.assertTrue(written)
        day, journal = self.posts[0]
        summary = journal["daily_summary"]
        lines = summary.splitlines()
        self.assertEqual(lines[0], "做了什么：")
        self.assertTrue(any(line.startswith("和平时比：") for line in lines))
        inputs = live_narrator.activity_inputs(self.marks_dir, self.queue, DAY, self.unsettled)
        blocks = f.person_blocks(inputs["rows"], inputs["marks"], f.PRODUCTION_BLOCK_MINUTES, f.PRODUCTION_MAX_BLOCKS)
        asked = [b for b in blocks if f.block_has_action(b)]
        self.assertEqual(self.model.count(), len(asked))
        for request in self.model.calls:
            content = request["messages"][0]["content"]
            self.assertTrue(content.startswith(f.ACTIVITY_BLOCK_PROMPT + "\n\n- "))
            self.assertIs(request["enable_thinking"], False)
            self.assertEqual((request["temperature"], request["max_tokens"], request["model"]), (0.2, f.TASK_MAX_TOKENS, "m"))
        self.assertEqual(sum(1 for line in lines if "搬运物品并清扫院子" in line), len(asked))
        self.assertIn(f"model {len(asked)}, code {len(blocks) - len(asked)}, fallback 0", log)
        self.assertNotIn("搬运物品并清扫院子", log)       # counts only, never a sentence
        self.assertEqual(json.load(open(os.path.join(self.work_dir, "daily", f"visits-{DAY}.json"), encoding="utf-8"))["daily_summary"], summary)

    def test_a_block_request_carries_the_whole_sentence_up_to_3000_characters(self):
        self.all_marks()
        self.start(self.blocks_answer)
        self.roll_up()
        inputs = live_narrator.activity_inputs(self.marks_dir, self.queue, DAY, self.unsettled)
        blocks = [b for b in f.person_blocks(inputs["rows"], inputs["marks"], f.PRODUCTION_BLOCK_MINUTES, f.PRODUCTION_MAX_BLOCKS) if f.block_has_action(b)]
        texts = [request["messages"][0]["content"].split("\n\n", 1)[1] for request in self.model.calls]
        self.assertEqual(texts, [f.block_request_text(b, f.BLOCK_INPUT_CHARS) for b in blocks])

    def test_a_failed_request_is_not_a_verdict_the_day_is_not_written_and_asked_again_later(self):
        self.all_marks()
        self.start(self.blocks_answer)
        broken = ChatServer(lambda handler, request: None, status=503)
        self.addCleanup(broken.close)
        self.cloud.url = broken.url
        written, log = self.roll_up()
        self.assertFalse(written)
        self.assertEqual(broken.count(), 1)       # stopped at the first failed block, the rest is not asked
        self.assertEqual(self.posts, [])
        self.assertEqual(live_narrator.DAILY_REQUEST_ERRORS[DAY], 1)
        self.assertIn("attempt 1 of 3", log)

    def test_after_three_failed_attempts_a_block_whose_request_still_fails_falls_back_to_its_sentence(self):
        self.all_marks()
        self.start(self.blocks_answer)
        broken = ChatServer(lambda handler, request: None, status=503)
        self.addCleanup(broken.close)
        self.cloud.url = broken.url
        for attempt in range(3):
            self.assertFalse(self.roll_up()[0])
        self.assertEqual(live_narrator.DAILY_REQUEST_ERRORS[DAY], 3)
        written, log = self.roll_up()
        self.assertTrue(written)
        inputs = live_narrator.activity_inputs(self.marks_dir, self.queue, DAY, self.unsettled)
        blocks = f.person_blocks(inputs["rows"], inputs["marks"], f.PRODUCTION_BLOCK_MINUTES, f.PRODUCTION_MAX_BLOCKS)
        asked = [b for b in blocks if f.block_has_action(b)]
        self.assertIn(f"model 0, code {len(blocks) - len(asked)}, fallback {len(asked)}", log)
        self.assertIn("3 earlier attempt(s)", log)
        self.assertNotIn(DAY, live_narrator.DAILY_REQUEST_ERRORS)
        summary = self.posts[0][1]["daily_summary"]
        self.assertIn(f.fallback_phrase(asked[0], f.ACTIVITY_ACCEPT_MAX_HAN), summary)

    def test_a_retried_day_asks_only_the_blocks_it_has_no_answer_for(self):
        self.all_marks()
        state = {"answers_left": 1}

        def script(handler, request):
            # the first request is answered; after that the model gives empty answers, which is a failed request
            answer(handler, "搬运物品并清扫院子" if state["answers_left"] > 0 else "")
            state["answers_left"] -= 1
        self.start(script)
        inputs = live_narrator.activity_inputs(self.marks_dir, self.queue, DAY, self.unsettled)
        asked = [b for b in f.person_blocks(inputs["rows"], inputs["marks"], f.PRODUCTION_BLOCK_MINUTES, f.PRODUCTION_MAX_BLOCKS) if f.block_has_action(b)]
        self.assertGreaterEqual(len(asked), 2)
        self.assertFalse(self.roll_up()[0])
        self.assertEqual(self.model.count(), 2)          # the first block answered, the second failed
        state["answers_left"] = 10 ** 6
        self.assertTrue(self.roll_up()[0])
        self.assertEqual(self.model.count(), 2 + len(asked) - 1)      # the first block was not asked twice
        self.assertEqual(live_narrator.DAILY_BLOCK_ANSWERS, {})


class StepTest(Base):
    NOW = iso_to_ms("2026-11-06T04:00:00.000Z")

    def setUp(self):
        super().setUp()
        self.jobs = live_narrator.TextJobs(workers=2, post_daily=self.post_daily)
        self.addCleanup(self.jobs.shutdown)

    def step(self):
        with contextlib.redirect_stderr(io.StringIO()):
            live_narrator.run_daily_step(self.args, self.queue, self.NOW, self.jobs)

    def start(self, script, **cloud_kwargs):
        super().start(script, **cloud_kwargs)
        self.args.since = "2026-11-05T00:00:00.000+08:00"      # the days looked at: 11-05 only

    def finish(self):
        for job in list(self.jobs.daily.values()):
            job.future.result(timeout=30)
        self.step()

    def test_a_day_waits_without_a_complete_marks_file_and_is_not_asked_for_anything(self):
        self.start(lambda handler, request: answer(handler, "搬运物品并清扫院子"))
        self.write_marks(DAY, complete=False)
        self.step()
        self.assertEqual((self.jobs.daily, self.model.count(), self.posts), ({}, 0, []))

    def test_a_complete_day_is_written_once_and_its_signature_holds_the_marks_signature(self):
        self.start(lambda handler, request: answer(handler, "搬运物品并清扫院子"))
        self.all_marks()
        self.step()
        self.assertIn(DAY, self.jobs.daily)
        self.finish()
        written = [day for day, _ in self.posts]
        self.assertIn(DAY, written)
        visits = live_narrator.day_visits_of(self.queue, DAY)
        self.assertEqual(self.queue.meta(f"daily:{DAY}"), live_narrator.daily_signature(visits, f"sig-{DAY}"))
        self.assertNotEqual(self.queue.meta(f"daily:{DAY}"), live_narrator.daily_signature(visits))
        asked = self.model.count()
        self.step()
        self.assertNotIn(DAY, self.jobs.daily)
        self.assertEqual(self.model.count(), asked)      # nothing is due now: same visits, same marks

    def test_a_changed_marks_signature_makes_the_day_due_again(self):
        self.start(lambda handler, request: answer(handler, "搬运物品并清扫院子"))
        self.all_marks()
        self.step()
        self.finish()
        before = self.model.count()
        self.write_marks(DAY, signature="a-later-signature")
        self.step()
        self.assertIn(DAY, self.jobs.daily)
        self.finish()
        self.assertGreater(self.model.count(), before)
        visits = live_narrator.day_visits_of(self.queue, DAY)
        self.assertEqual(self.queue.meta(f"daily:{DAY}"), live_narrator.daily_signature(visits, "a-later-signature"))

    def test_the_signature_without_marks_is_the_old_one(self):
        visits = live_narrator.day_visits_of(self.queue, DAY)
        material = json.dumps([(key, posted.get("summary")) for key, posted in visits], ensure_ascii=False)
        import hashlib
        self.assertEqual(live_narrator.daily_signature(visits), hashlib.sha256(material.encode("utf-8")).hexdigest()[:16])

    def test_the_h2_start_day_is_pinned(self):
        self.assertEqual(live_narrator.DAILY_H2_SINCE, "2026-10-23")


if __name__ == "__main__":
    unittest.main()
