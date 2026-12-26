"""Cloud request deadlines (10 minutes to a first token, one rule for every
kind of request) and the stderr timestamp, against real local HTTP servers
speaking SSE (no mocks). The real 600 s is never waited for: CloudBackend takes
its clocks as arguments and these tests give it small ones."""
import contextlib
import io
import os
import sys
import time
import unittest
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import live_narrator
from sse_servers import ChatServer, answer, chunk


class DeadlineRuleTest(unittest.TestCase):
    def test_one_ten_minute_first_token_wait_and_a_thirty_second_stall_for_every_request(self):
        self.assertEqual(live_narrator.CLOUD_FIRST_TOKEN_SECONDS, 600.0)
        self.assertEqual(live_narrator.CLOUD_IDLE_SECONDS, 30.0)
        cloud = live_narrator.CloudBackend("http://127.0.0.1:9/", "m", "k", live_narrator.CLOUD_FRAME_WIDTH,
                                           80_000, 1_000)
        self.assertEqual((cloud.first_token_seconds, cloud.idle_seconds), (600.0, 30.0))

    def test_the_size_based_deadline_and_the_oversize_hold_are_gone(self):
        for name in ("cloud_request_deadline", "CLOUD_FIRST_TOKEN_BASE_SECONDS",
                     "CLOUD_FIRST_TOKEN_SECONDS_PER_1K_TOKENS", "CLOUD_OVERSIZE_HOLD_SECONDS",
                     "CLOUD_MERGE_TIMEOUT_SECONDS", "cloud_segment_timeout_seconds"):
            self.assertFalse(hasattr(live_narrator, name), name)


class StreamDeadlineTest(unittest.TestCase):
    FIRST, IDLE = 1.0, 0.6

    def setUp(self):
        self.servers = []

    def tearDown(self):
        for server in self.servers:
            server.close()

    def cloud_for(self, server, retry_pauses=(), **kwargs):
        self.servers.append(server)
        return live_narrator.CloudBackend(server.url, "m", "k", live_narrator.CLOUD_FRAME_WIDTH, 10_000_000, 100_000,
                                          first_token_seconds=self.FIRST, idle_seconds=self.IDLE,
                                          retry_pauses=retry_pauses, **kwargs)

    def ask(self, script, retry_pauses=(), **server_kwargs):
        server = ChatServer(script, **server_kwargs)
        cloud = self.cloud_for(server, retry_pauses)
        log = io.StringIO()
        started = time.monotonic()
        with contextlib.redirect_stderr(log):
            result = cloud.merge([(1, "a"), (2, "b")])
        return result, time.monotonic() - started, server, log.getvalue()

    def test_no_first_token_in_time_fails_and_is_not_asked_again(self):
        # Retries are allowed (two pauses); a first-token timeout must not use them.
        result, took, server, log = self.ask(lambda handler, request: time.sleep(3), retry_pauses=(0.05, 0.05))
        self.assertIsNone(result)
        self.assertGreaterEqual(took, 0.9)
        self.assertLess(took, 2.0)
        self.assertEqual(server.count(), 1)
        self.assertIn("no first token in 1s", log)
        self.assertNotIn("retrying", log)

    def test_a_server_that_does_not_even_send_headers_is_the_same_failure(self):
        result, took, server, log = self.ask(lambda handler, request: time.sleep(3), retry_pauses=(0.05, 0.05),
                                             send_headers=False)
        self.assertIsNone(result)
        self.assertLess(took, 2.0)
        self.assertEqual(server.count(), 1)
        self.assertIn("no first token in 1s", log)

    def test_keepalive_lines_do_not_postpone_the_first_token_deadline(self):
        def keepalive(handler, request):
            for _ in range(20):
                handler.wfile.write(b": keep-alive\n\n")
                handler.wfile.flush()
                time.sleep(0.2)
        result, took, server, log = self.ask(keepalive, retry_pauses=(0.05,))
        self.assertIsNone(result)
        self.assertLess(took, 2.0)
        self.assertEqual(server.count(), 1)
        self.assertIn("no first token", log)

    def test_a_503_is_asked_again_twice_then_fails(self):
        result, took, server, log = self.ask(lambda handler, request: None, retry_pauses=(0.05, 0.05), status=503)
        self.assertIsNone(result)
        self.assertEqual(server.count(), 3)
        self.assertEqual(log.count("retrying"), 2)
        self.assertIn("HTTP 503", log)

    def test_a_503_that_clears_is_answered_on_the_retry(self):
        seen = []

        def flaky(handler, request):
            seen.append(request)
            if len(seen) == 1:
                handler.send_response(503)
                handler.send_header("Content-Length", "0")
                handler.end_headers()
                return
            handler.send_response(200)
            handler.send_header("Content-Type", "text/event-stream")
            handler.end_headers()
            answer(handler, "男子离开")

        result, took, server, log = self.ask(flaky, retry_pauses=(0.05, 0.05), send_headers=False)
        self.assertEqual(result, "男子离开")
        self.assertEqual(server.count(), 2)
        self.assertEqual(log.count("retrying"), 1)

    def test_a_stall_after_the_first_token_fails_on_the_idle_clock_and_is_asked_again(self):
        def stalls(handler, request):
            handler.wfile.write(chunk("男子"))
            handler.wfile.flush()
            time.sleep(3)
        result, took, server, log = self.ask(stalls, retry_pauses=(0.05,))
        self.assertIsNone(result)
        self.assertGreaterEqual(took, 1.0)  # two tries, each cut after 0.6 s of silence
        self.assertLess(took, 3.0)
        self.assertEqual(server.count(), 2)
        self.assertEqual(log.count("retrying"), 1)
        self.assertNotIn("no first token", log)

    def test_a_slow_answer_that_keeps_coming_is_not_cut_by_total_time(self):
        def slow(handler, request):
            time.sleep(0.5)
            for word in "一二三四五六七八":
                handler.wfile.write(chunk(word))
                handler.wfile.flush()
                time.sleep(0.4)  # 3.2 s in all: far past both clocks if they were totals
            handler.wfile.write(chunk("", {"total_tokens": 10, "prompt_tokens": 5, "completion_tokens": 5}))
            handler.wfile.write(b"data: [DONE]\n\n")
        result, took, server, log = self.ask(slow)
        self.assertEqual(result, "一二三四五六七八")
        self.assertGreater(took, 3.0)

    def test_every_kind_of_request_gets_the_same_first_token_deadline(self):
        server = ChatServer(lambda handler, request: time.sleep(3))
        cloud = self.cloud_for(server)
        with contextlib.redirect_stderr(io.StringIO()):
            for ask in (lambda: cloud.merge([(1, "a"), (2, "b")]),
                        lambda: cloud.summarize_day([{"start_ms": 1, "summary": "a"}]),
                        lambda: cloud.describe_frames([b"\xff\xd8x\xff\xd9"], 1.0)):
                started = time.monotonic()
                self.assertIsNone(ask())
                self.assertAlmostEqual(time.monotonic() - started, self.FIRST, delta=0.5)

    def test_the_failure_line_counts_the_wait_for_the_budget_apart(self):
        server = ChatServer(lambda handler, request: time.sleep(3))
        cloud = self.cloud_for(server)
        cloud.budget = live_narrator.TokenBucket(60_000, 1_000)
        cloud.budget.charge(60_900, time.monotonic())  # a merge (~400 tokens) fits after about a second
        log = io.StringIO()
        with contextlib.redirect_stderr(log):
            self.assertIsNone(cloud.merge([(1, "a"), (2, "b")]))
        line = next(line for line in log.getvalue().splitlines() if "failed after" in line)
        waited = float(line.split("waited ")[1].split("s")[0])
        failed = float(line.split("failed after ")[1].split("s")[0])
        self.assertGreater(waited, 0.5)
        self.assertAlmostEqual(failed, self.FIRST, delta=0.4)  # not first + waited
        self.assertIn("no first token in 1s", line)


class TimestampTest(unittest.TestCase):
    def test_every_line_starts_with_the_utc_time_however_it_is_written(self):
        sink = io.StringIO()
        stream = live_narrator.TimestampedStream(
            sink, clock=lambda: datetime(2026, 10, 31, 12, 34, 56, tzinfo=timezone.utc))
        print("one", file=stream)
        stream.write("two ")
        stream.write("still two\nthree\n")
        lines = sink.getvalue().split("\n")
        self.assertEqual(lines, ["2026-10-31T12:34:56Z one", "2026-10-31T12:34:56Z two still two",
                                 "2026-10-31T12:34:56Z three", ""])


if __name__ == "__main__":
    unittest.main()
