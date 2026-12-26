"""Merges and the day's roll-up run off the main loop (TextJobs), and every
cloud request still goes through the one TokenBucket. Real SQLite, a real
local SSE server for the model (requests held open on a threading.Event when
a test needs them to hang) and a real local dashboard; no mocks."""
import concurrent.futures
import contextlib
import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from argparse import Namespace

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import live_narrator
from live_narrator import iso_from_ms, iso_to_ms
from segment_queue import SegmentQueue
from sse_servers import ChatServer, Dashboard, answer, is_segment

T0_ISO = "2026-09-27T01:00:00.000Z"
T0_MS = iso_to_ms(T0_ISO)


def visit(end_offset, offsets):
    return {"start_ms": T0_MS, "end_ms": T0_MS + end_offset * 1000, "alert": False,
            "events": [{"filename": f"seg_{o}.mkv", "start_ms": T0_MS + o * 1000, "end_ms": T0_MS + o * 1000 + 16_000,
                        "alert": False} for o in offsets]}


def sentences_state(*sentences):
    return {"since": T0_ISO, "thumbnails": {}, "posted": {},
            "segments": {iso_from_ms(T0_MS + index * 10_000): {"status": "done", "sentences": [sentence]}
                         for index, sentence in enumerate(sentences)}}


class AsyncTestCase(unittest.TestCase):
    def setUp(self):
        self.release = threading.Event()  # what a hanging request waits for
        self.addCleanup(self.release.set)
        self.queue = SegmentQueue(os.path.join(tempfile.mkdtemp(prefix="narrator-async-"), "q.db3"))
        self.addCleanup(self.queue.close)
        self.dashboard = Dashboard()
        self.addCleanup(self.dashboard.close)
        self.opener = live_narrator.build_dashboard_opener()
        self.work_dir = tempfile.mkdtemp(prefix="narrator-work-")
        self.wake = threading.Event()
        self.daily_posts = []

    def start(self, script, **cloud_kwargs):
        self.model = ChatServer(script)
        self.addCleanup(self.model.close)
        self.cloud = live_narrator.CloudBackend(self.model.url, "m", "k", live_narrator.CLOUD_FRAME_WIDTH,
                                                10_000_000, 100_000, **cloud_kwargs)
        self.args = Namespace(object_id=2, port=8736, ffmpeg=r"D:\ffmpeg.exe", thumbnail_dir=r"D:\thumbs",
                              model_version="test-model", cloud=self.cloud, local=None, work_dir=self.work_dir,
                              since="2026-10-06T00:00:00.000Z")
        self.jobs = live_narrator.TextJobs(workers=4, wake=self.wake, post_daily=self.post_daily)
        self.addCleanup(self.jobs.shutdown)

    def post_daily(self, args, day, journal_dir):
        with open(os.path.join(journal_dir, f"visits-{day}.json"), encoding="utf-8") as handle:
            self.daily_posts.append((day, json.load(handle)))
        return True

    def ingest(self, state, visits):
        live_narrator.ingest_visits(self.opener, self.dashboard.base_url, "tok", self.args, state, self.queue,
                                    visits, [], lambda: {}, self.jobs)

    def wait_for(self, condition, timeout=10):
        deadline = time.monotonic() + timeout
        while not condition():
            self.assertLess(time.monotonic(), deadline, "timed out")
            time.sleep(0.005)

    def summaries(self):
        return [body["summary"] for body in self.dashboard.events()]


class HungMergeTest(AsyncTestCase):
    def hang_merges(self, handler, request):
        if not is_segment(request):
            self.release.wait(30)
        answer(handler, "合并结果")

    def test_a_hung_merge_does_not_stop_the_loop_and_the_visit_is_updated_when_it_lands(self):
        self.start(self.hang_merges)
        v, state = visit(20, [0, 10]), sentences_state("有人进门", "随后离开")
        started = time.monotonic()
        self.ingest(state, [v])
        for _ in range(5):  # the loop keeps coming round while the merge hangs
            self.ingest(state, [v])
        self.assertLess(time.monotonic() - started, 1.0)
        self.assertEqual(self.summaries(), ["有人进门；随后离开"])  # interim out at once, once
        self.assertEqual(self.model.count(), 1)  # one merge under way per visit
        self.assertTrue(state["posted"][live_narrator.visit_key_iso(v)]["interim"])
        self.release.set()
        self.wait_for(self.wake.is_set)
        self.ingest(state, [v])
        self.assertEqual(self.summaries(), ["有人进门；随后离开", "合并结果"])
        self.assertFalse(state["posted"][live_narrator.visit_key_iso(v)]["interim"])
        self.assertEqual(self.jobs.merges, {})

    def test_a_segment_request_goes_while_a_merge_hangs(self):
        self.start(self.hang_merges)
        v, state = visit(20, [0, 10]), sentences_state("有人进门", "随后离开")
        self.ingest(state, [v])
        self.wait_for(lambda: self.model.count() == 1)
        with contextlib.redirect_stderr(io.StringIO()):
            sentence = self.cloud.describe_frames([b"\xff\xd8x\xff\xd9"], 1.0, T0_MS)
        self.assertEqual(sentence, "合并结果")  # answered although the merge is still held
        self.assertFalse(self.jobs.merges[live_narrator.visit_key_iso(v)].future.done())

    def test_an_answer_for_sentences_the_visit_no_longer_has_is_dropped_and_the_visit_merged_again(self):
        def first_stale_then_current(handler, request):
            if self.model.count() == 1:
                self.release.wait(30)
                answer(handler, "旧的合并")
            else:
                answer(handler, "新的合并")
        self.start(first_stale_then_current)
        v, state = visit(20, [0, 10]), sentences_state("有人进门", "随后离开")
        self.ingest(state, [v])
        self.wait_for(lambda: self.model.count() == 1)
        # A third recording is described while the first merge is out.
        grown, state["segments"] = visit(30, [0, 10, 20]), {
            **state["segments"], iso_from_ms(T0_MS + 20_000): {"status": "done", "sentences": ["又有人经过"]}}
        self.ingest(state, [grown])
        self.assertEqual(self.model.count(), 1)  # not while one is under way
        self.release.set()
        self.wait_for(lambda: all(job.future.done() for job in self.jobs.merges.values()))
        self.ingest(state, [grown])  # the old answer is judged against the new signature: dropped, asked again
        self.wait_for(lambda: self.model.count() == 2 and all(job.future.done() for job in self.jobs.merges.values()))
        self.ingest(state, [grown])
        summaries = self.summaries()
        self.assertNotIn("旧的合并", summaries)
        self.assertEqual(summaries[-1], "新的合并")
        self.assertEqual(self.model.count(), 2)


class DailyRollUpTest(AsyncTestCase):
    DAY = "2026-10-06"
    NOW_MS = iso_to_ms("2026-10-07T04:00:00.000Z")

    def day_with_one_described_visit(self):
        start = "2026-10-06T01:00:00.000Z"
        self.queue.enqueue([{"event_start": start, "event_end": "2026-10-06T01:00:16.000Z", "filename": "2_a.mkv",
                             "source_id": 1, "size_bytes": 10}])
        self.queue.finish_attempt(start, {"status": "done", "sentences": ["有人进门"]}, 0)
        self.queue.record_visit(start, {"signature": "s", "summary": "有人进门"}, None)

    def setUp(self):
        super().setUp()
        live_narrator.DAILY_RETRY_AT.clear()
        self.addCleanup(live_narrator.DAILY_RETRY_AT.clear)

    def test_a_hung_roll_up_does_not_stop_the_loop_and_is_written_when_it_lands(self):
        def hang(handler, request):
            self.release.wait(30)
            answer(handler, "这一天的汇总")
        self.start(hang)
        self.day_with_one_described_visit()
        started = time.monotonic()
        for _ in range(4):
            live_narrator.run_daily_step(self.args, self.queue, self.NOW_MS, self.jobs)
        self.assertLess(time.monotonic() - started, 1.0)
        self.wait_for(lambda: self.model.count() == 1)
        live_narrator.run_daily_step(self.args, self.queue, self.NOW_MS, self.jobs)
        self.assertEqual(self.model.count(), 1)  # one roll-up per day at a time
        self.assertIsNone(self.queue.meta(f"daily:{self.DAY}"))
        self.release.set()
        self.wait_for(self.wake.is_set)
        with contextlib.redirect_stderr(io.StringIO()) as log:
            live_narrator.run_daily_step(self.args, self.queue, self.NOW_MS, self.jobs)
        self.assertIsNotNone(self.queue.meta(f"daily:{self.DAY}"))
        self.assertIn(f"daily: {self.DAY} written from 1 described visit(s)", log.getvalue())
        [(day, journal)] = self.daily_posts
        self.assertEqual((day, journal["daily_summary"]), (self.DAY, "这一天的汇总"))
        self.assertEqual(self.jobs.daily, {})
        # Written once, and not asked for again.
        live_narrator.run_daily_step(self.args, self.queue, self.NOW_MS, self.jobs)
        self.assertEqual((self.model.count(), len(self.daily_posts)), (1, 1))

    def test_a_roll_up_the_model_could_not_write_is_tried_again_later_not_recorded(self):
        self.start(lambda handler, request: time.sleep(3), first_token_seconds=0.3, retry_pauses=())
        self.day_with_one_described_visit()
        with contextlib.redirect_stderr(io.StringIO()):
            live_narrator.run_daily_step(self.args, self.queue, self.NOW_MS, self.jobs)
            self.wait_for(lambda: all(job.future.done() for job in self.jobs.daily.values()))
            live_narrator.run_daily_step(self.args, self.queue, self.NOW_MS, self.jobs)
        self.assertIsNone(self.queue.meta(f"daily:{self.DAY}"))
        self.assertEqual(self.daily_posts, [])
        self.assertEqual(self.jobs.daily, {})
        self.assertIn(self.DAY, live_narrator.DAILY_RETRY_AT)  # waits DAILY_RETRY_MS before the next try


class TextRequestsAreNotStarvedTest(AsyncTestCase):
    def test_a_merge_goes_out_while_sixteen_segment_requests_hold_every_segment_thread(self):
        def script(handler, request):
            if is_segment(request):
                self.release.wait(30)
            answer(handler, "一句话")
        self.start(script)
        segments = concurrent.futures.ThreadPoolExecutor(max_workers=16)
        self.addCleanup(segments.shutdown, wait=False, cancel_futures=True)
        for index in range(16):
            segments.submit(self.cloud.describe_frames, [b"\xff\xd8x\xff\xd9"], 1.0, T0_MS + index)
        self.wait_for(lambda: self.model.count(is_segment) == 16)
        v, state = visit(20, [0, 10]), sentences_state("有人进门", "随后离开")
        with contextlib.redirect_stderr(io.StringIO()):
            self.ingest(state, [v])
            self.wait_for(lambda: all(job.future.done() for job in self.jobs.merges.values()))
            self.ingest(state, [v])
        self.assertEqual(self.summaries()[-1], "一句话")
        self.assertEqual(self.model.count(lambda request: not is_segment(request)), 1)


class OneBudgetTest(AsyncTestCase):
    def test_requests_go_by_the_one_bucket_while_a_request_bigger_than_the_bucket_is_in_flight(self):
        def script(handler, request):
            if len(request["messages"][0]["content"]) > 6_000:
                self.release.wait(30)
            answer(handler, "回答")
        self.start(script)
        self.cloud.budget = live_narrator.TokenBucket(10_000, 1_000, window_seconds=1.0)  # 10,000 tokens a second
        big = [(index, "字" * 100) for index in range(70)]  # ~14,400 estimated tokens: more than the whole bucket
        small = [(1, "有人进门"), (2, "随后离开")]
        with contextlib.redirect_stderr(io.StringIO()):
            holder = threading.Thread(target=lambda: self.cloud.merge(big))
            holder.start()
            self.wait_for(lambda: self.model.count() == 1)
            started = time.monotonic()
            self.assertEqual(self.cloud.merge(small), "回答")
            took = time.monotonic() - started
            self.assertLess(took, 3.0)  # owed ~4,000 beyond the bucket: ~0.4 s to drain, while the big one is still held
            self.assertTrue(holder.is_alive())
            self.release.set()
            holder.join(10)
        self.assertEqual(self.cloud.budget.charged, 2)


if __name__ == "__main__":
    unittest.main()
