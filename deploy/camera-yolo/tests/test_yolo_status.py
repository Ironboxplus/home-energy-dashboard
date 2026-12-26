"""White-box tests for the backlog pacing arithmetic, the head/backlog classification and the status heartbeat.

No model, no ffmpeg, no mocks: pure functions on constructed inputs, a real SQLite samples.db, and a real local
HTTP server for the heartbeat. The same pieces over real clips are in test_yolo_pipeline.py.

Run:  python -m unittest discover -s deploy/camera-yolo/tests -p "test_yolo_status.py"
"""
import http.server
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import yolo_core as yc  # noqa: E402
import yolo_marker as ym  # noqa: E402

NOW = yc.ms_from_iso("2026-10-09T14:00:00.000Z")
MINUTE = 60_000


class PaceArithmeticTests(unittest.TestCase):
    def test_a_fast_segment_owes_the_difference_to_the_cap(self):
        # 16 s of video at <= 3x must take >= 5.33 s; it took 1.6 s (10x), so 3.73 s are owed
        self.assertAlmostEqual(ym.pace_wait_s(16, 1.6, 3), 16 / 3 - 1.6, places=9)

    def test_a_segment_already_slower_than_the_cap_owes_nothing(self):
        self.assertEqual(ym.pace_wait_s(16, 5.4, 3), 0.0)
        self.assertEqual(ym.pace_wait_s(16, 100, 3), 0.0)

    def test_zero_turns_pacing_off(self):
        self.assertEqual(ym.pace_wait_s(16, 0.1, 0), 0.0)
        self.assertEqual(ym.pace_wait_s(16, 0.1, -1), 0.0)

    def test_degenerate_inputs_never_owe_a_negative_or_infinite_wait(self):
        self.assertEqual(ym.pace_wait_s(0, 1, 3), 0.0)
        self.assertEqual(ym.pace_wait_s(-5, 1, 3), 0.0)
        self.assertAlmostEqual(ym.pace_wait_s(16, -1, 3), 16 / 3, places=9)   # a negative wall is clamped, not added

    def test_the_resulting_rate_is_exactly_the_cap(self):
        for cap in (1.0, 2.0, 3.0, 4.5):
            owed = ym.pace_wait_s(16, 0.5, cap)
            self.assertAlmostEqual(16 / (0.5 + owed), cap, places=9)


class HeadBacklogTests(unittest.TestCase):
    def pacer(self, cap=3.0, head=10.0):
        return ym.Pacer(cap, head)

    def test_a_segment_that_closed_within_the_window_is_the_head(self):
        pacer = self.pacer()
        self.assertTrue(pacer.is_head(NOW - 1, NOW))
        self.assertTrue(pacer.is_head(NOW - 9 * MINUTE, NOW))
        self.assertTrue(pacer.is_head(NOW - 10 * MINUTE, NOW))        # the edge itself is still the head
        self.assertFalse(pacer.is_head(NOW - 10 * MINUTE - 1, NOW))
        self.assertFalse(pacer.is_head(NOW - 24 * 60 * MINUTE, NOW))

    def test_a_segment_ending_in_the_future_is_the_head(self):
        self.assertTrue(self.pacer().is_head(NOW + 5000, NOW))        # clock skew between the NVR index and this host

    def test_the_window_is_configurable(self):
        self.assertFalse(self.pacer(head=1).is_head(NOW - 2 * MINUTE, NOW))
        self.assertTrue(self.pacer(head=30).is_head(NOW - 25 * MINUTE, NOW))
        self.assertFalse(self.pacer(head=0).is_head(NOW - 1, NOW))

    def test_only_backlog_segments_set_a_debt(self):
        pacer = self.pacer()
        self.assertEqual(pacer.finished(NOW - MINUTE, 16, 1.6, NOW, 100.0), 0.0)            # head: full speed, nothing owed
        self.assertEqual(pacer.remaining_s(NOW - 60 * MINUTE, NOW, 100.0), 0.0)
        owed = pacer.finished(NOW - 60 * MINUTE, 16, 1.6, NOW, 100.0)
        self.assertAlmostEqual(owed, 16 / 3 - 1.6, places=9)
        self.assertAlmostEqual(pacer.remaining_s(NOW - 61 * MINUTE, NOW, 100.0), owed, places=9)

    def test_a_head_segment_never_waits_even_while_a_backlog_debt_is_open(self):
        pacer = self.pacer()
        pacer.finished(NOW - 60 * MINUTE, 16, 0.1, NOW, 100.0)
        self.assertGreater(pacer.remaining_s(NOW - 60 * MINUTE, NOW, 100.0), 5)
        self.assertEqual(pacer.remaining_s(NOW - 30_000, NOW, 100.0), 0.0)                  # jumps the queue
        self.assertEqual(pacer.remaining_s(NOW - 10 * MINUTE, NOW, 100.0), 0.0)

    def test_the_debt_shrinks_with_the_clock_and_ends(self):
        pacer = self.pacer()
        owed = pacer.finished(NOW - 60 * MINUTE, 16, 0.0, NOW, 100.0)
        self.assertAlmostEqual(owed, 16 / 3, places=9)
        self.assertAlmostEqual(pacer.remaining_s(NOW - 60 * MINUTE, NOW, 102.0), 16 / 3 - 2, places=9)
        self.assertEqual(pacer.remaining_s(NOW - 60 * MINUTE, NOW, 100.0 + 16 / 3), 0.0)
        self.assertEqual(pacer.remaining_s(NOW - 60 * MINUTE, NOW, 500.0), 0.0)

    def test_pacing_off_never_waits(self):
        pacer = self.pacer(cap=0)
        self.assertEqual(pacer.finished(NOW - 60 * MINUTE, 16, 0.1, NOW, 100.0), 0.0)
        self.assertEqual(pacer.remaining_s(NOW - 60 * MINUTE, NOW, 100.0), 0.0)

    def test_a_wait_slice_ends_at_the_next_discovery_not_after(self):
        self.assertEqual(ym.Pacer.slice_s(5.0, 2.0, 10.0), 5.0)      # the debt ends first
        self.assertEqual(ym.Pacer.slice_s(50.0, 2.0, 10.0), 8.0)     # discovery is due in 8 s: a new head segment shows up there
        self.assertEqual(ym.Pacer.slice_s(50.0, 12.0, 10.0), 0.05)   # discovery is overdue: a short slice, never a busy spin or a negative

    def test_defaults_are_three_x_and_ten_minutes(self):
        args = ym.parse_args(["--model", "m.onnx", "--thumbnail-dir", "t"])
        self.assertEqual((args.backlog_max_realtime, args.head_minutes, args.status_interval), (3.0, 10.0, 30.0))
        args = ym.parse_args(["--model", "m.onnx", "--thumbnail-dir", "t", "--backlog-max-realtime", "0", "--head-minutes", "5"])
        self.assertEqual((args.backlog_max_realtime, args.head_minutes), (0.0, 5.0))


class StoreFrontierTests(unittest.TestCase):
    def test_the_frontier_is_the_oldest_done_segment_and_remaining_counts_the_pending_ones(self):
        with tempfile.TemporaryDirectory() as work:
            store = ym.Store(os.path.join(work, "samples.db"))
            self.assertIsNone(store.oldest_done_ms())
            rows = [{"source_id": n, "event_start": yc.iso_from_ms(NOW - n * MINUTE), "event_end": yc.iso_from_ms(NOW - n * MINUTE + 16_000),
                     "filename": f"{n}.mkv", "size_bytes": 1000} for n in (5, 4, 3, 2, 1)]
            store.upsert_segments(rows)
            self.assertEqual(store.counts().get("pending"), 5)
            for n in (1, 2):                     # newest first, like the worker
                store.finish_segment(n, [(NOW - n * MINUTE, [])], 2.0)
            self.assertEqual(store.oldest_done_ms(), NOW - 2 * MINUTE)
            self.assertEqual(store.counts().get("pending"), 3)
            store.db.close()


class BuildStatusTests(unittest.TestCase):
    def build(self, **kw):
        base = dict(object_id=2, now_ms=NOW, contended=False, busy=True, mode="backlog", oldest_ms=NOW - 3600_000, remaining=1200, fps=2.0, speeds=[2.5, 3.0, 3.5])
        base.update(kw)
        return ym.build_status(**base)

    def test_running_backlog(self):
        status = self.build()
        self.assertEqual(status, {"object_id": 2, "updated_at": "2026-10-09T14:00:00.000Z", "state": "running", "paused_reason": None, "mode": "backlog",
                                  "backlog": {"oldest_instant": "2026-10-09T13:00:00.000Z", "remaining": 1200}, "fps": 2.0, "realtime_x": 3.0})

    def test_contention_means_paused_with_the_reason_and_wins_over_busy(self):
        status = self.build(contended=True)
        self.assertEqual((status["state"], status["paused_reason"]), ("paused", "直播优先"))

    def test_nothing_pending_is_idle_with_no_speed_yet(self):
        status = self.build(busy=False, mode="head", oldest_ms=None, remaining=0, speeds=[])
        self.assertEqual((status["state"], status["mode"], status["realtime_x"]), ("idle", "head", None))
        self.assertEqual(status["backlog"], {"oldest_instant": None, "remaining": 0})

    def test_the_body_is_small_and_carries_no_path_or_token_shaped_string(self):
        body = json.dumps(self.build())
        self.assertLess(len(body), 400)
        for text in (":\\", "/", ".mkv", ".db", "token", "Bearer"):
            self.assertNotIn(text, body.replace("2026-10-09T14:00:00.000Z", "").replace("2026-10-09T13:00:00.000Z", ""))

    def test_the_keys_are_exactly_the_contract(self):
        self.assertEqual(set(self.build()), {"object_id", "updated_at", "state", "paused_reason", "mode", "backlog", "fps", "realtime_x"})


class StatusServer:
    """A real HTTP server shaped like PUT /api/v1/camera/detections/status: bearer check, strict body keys."""

    KEYS = {"object_id", "updated_at", "state", "paused_reason", "mode", "backlog", "fps", "realtime_x"}

    def __init__(self, token: str, codes=()):
        outer = self
        self.token = token
        self.codes = list(codes)
        self.bodies: list[dict] = []
        self.problems: list[str] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_PUT(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if self.path != "/api/v1/camera/detections/status":
                    self.send_response(404)
                    self.end_headers()
                    return
                if self.headers.get("Authorization") != f"Bearer {outer.token}":
                    self.send_response(403)
                    self.end_headers()
                    return
                code = outer.codes.pop(0) if outer.codes else 200
                if code == 200:
                    parsed = json.loads(body.decode("utf-8"))
                    if set(parsed) != outer.KEYS:
                        outer.problems.append(f"keys {sorted(parsed)}")
                    outer.bodies.append(parsed)
                self.send_response(code)
                self.end_headers()

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class PostStatusTests(unittest.TestCase):
    def test_a_real_round_trip_with_the_token_and_failure_modes(self):
        server = StatusServer("tok-not-a-secret")
        self.addCleanup(server.close)
        snapshot = BuildStatusTests().build()
        self.assertTrue(ym.post_status(OPENER, server.url + "/", "tok-not-a-secret", snapshot))
        self.assertEqual(server.bodies, [snapshot])
        self.assertFalse(ym.post_status(OPENER, server.url, "wrong-token", snapshot))      # 403
        server.codes.append(503)
        self.assertFalse(ym.post_status(OPENER, server.url, "tok-not-a-secret", snapshot))  # 5xx
        self.assertEqual(server.problems, [])
        port = server.server.server_address[1]
        server.close()
        self.assertFalse(ym.post_status(OPENER, f"http://127.0.0.1:{port}", "tok-not-a-secret", snapshot))  # nobody listening


class ReporterTests(unittest.TestCase):
    """The decision logic with a real server and a real, mutable state source."""

    def setUp(self):
        self.server = StatusServer("t")
        self.addCleanup(self.server.close)
        self.state = dict(contended=False, busy=True, mode="backlog")

    def snapshot(self):
        return ym.build_status(2, int(time.time() * 1000), self.state["contended"], self.state["busy"], self.state["mode"], NOW, 7, 2.0, [3.0])

    def send(self, snapshot):
        return ym.post_status(OPENER, self.server.url, "t", snapshot)

    def reporter(self, interval=30.0, min_gap=0.0):
        return ym.StatusReporter(self.snapshot, self.send, interval, min_gap)

    def test_first_step_sends_then_an_unchanged_state_stays_quiet_until_the_interval(self):
        reporter = self.reporter()
        reporter.step(1000.0)
        reporter.step(1010.0)
        reporter.step(1029.9)
        self.assertEqual(len(self.server.bodies), 1)
        reporter.step(1030.0)                    # the 30 s heartbeat
        self.assertEqual(len(self.server.bodies), 2)

    def test_every_state_change_sends_at_once(self):
        reporter = self.reporter()
        reporter.step(1000.0)
        self.state["contended"] = True
        reporter.step(1001.0)
        self.state["contended"] = False
        reporter.step(1002.0)
        self.state.update(mode="head")
        reporter.step(1003.0)
        self.state.update(busy=False)
        reporter.step(1004.0)
        self.assertEqual([(b["state"], b["paused_reason"], b["mode"]) for b in self.server.bodies],
                         [("running", None, "backlog"), ("paused", "直播优先", "backlog"), ("running", None, "backlog"), ("running", None, "head"), ("idle", None, "head")])
        self.assertEqual(self.server.problems, [])

    def test_a_failed_send_is_not_recorded_as_sent_and_the_next_interval_tries_again(self):
        self.server.codes.extend([503])
        reporter = self.reporter()
        reporter.step(1000.0)
        self.assertEqual((self.server.bodies, reporter.sent), ([], []))
        reporter.step(1031.0)
        self.assertEqual(len(self.server.bodies), 1)
        self.assertEqual(len(reporter.sent), 1)

    def test_the_thread_sends_on_notify_and_close_wakes_it_at_once(self):
        reporter = self.reporter(interval=300.0, min_gap=0.0)
        reporter.start()
        end = time.monotonic() + 5
        while not self.server.bodies and time.monotonic() < end:
            time.sleep(0.005)
        self.assertEqual(len(self.server.bodies), 1)                  # the very first heartbeat, not 300 s later
        self.state["contended"] = True
        reporter.notify()
        end = time.monotonic() + 5
        while len(self.server.bodies) < 2 and time.monotonic() < end:
            time.sleep(0.005)
        self.assertEqual(self.server.bodies[-1]["state"], "paused")
        began = time.monotonic()
        reporter.close()
        self.assertLess(time.monotonic() - began, 1.0)
        self.assertFalse(reporter._thread.is_alive())

    def test_min_gap_spaces_a_flapping_gate(self):
        reporter = self.reporter(interval=300.0, min_gap=0.4)
        reporter.start()
        began = time.monotonic()
        end = began + 5
        while not self.server.bodies and time.monotonic() < end:
            time.sleep(0.005)
        for flip in range(6):                                          # six changes inside the gap
            self.state["contended"] = bool(flip % 2 == 0)
            reporter.notify()
            time.sleep(0.01)
        time.sleep(0.9)
        reporter.close()
        self.assertLessEqual(len(self.server.bodies), 3)               # the first, then at most one per 0.4 s


if __name__ == "__main__":
    unittest.main(verbosity=2)
