"""Grey-box tests of the backlog pacing and the status heartbeat on the real marker: a real ONNX model on
DirectML, real ffmpeg decoding real (synthetic, generated here) clips, a real SQLite fileDB, a real local HTTP
server standing in for the dashboard. No mocks.

The clips are generated with the real ffmpeg (testsrc2, 12 s each), so no NVR recordings are needed -- only the
model and ffmpeg/ffprobe. Without them the whole module skips, loudly.

Run (from deploy/camera-yolo), for example on the NVR host:
    set YOLO_TEST_MODEL=D:\\tools\\camera-yolo-dev\\yolo11n_736x1280.onnx
    <uv venv>\\Scripts\\python.exe -m unittest tests.test_yolo_pacing_pipeline -v
Optional: YOLO_TEST_FFMPEG / YOLO_TEST_FFPROBE / YOLO_TEST_DECODE (default cpu: the clips are synthetic h264).
"""
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
import yolo_core as yc  # noqa: E402
import yolo_marker as ym  # noqa: E402

MODEL = os.environ.get("YOLO_TEST_MODEL", r"D:\tools\camera-yolo-dev\yolo11n_736x1280.onnx")
VLM_DIR = os.environ.get("YOLO_TEST_VLM_DIR", os.path.join(HERE, "..", "..", "camera-vlm"))
FFMPEG = os.environ.get("YOLO_TEST_FFMPEG") or shutil.which("ffmpeg") or r"D:\uD\ffmpeg.exe"
FFPROBE = os.environ.get("YOLO_TEST_FFPROBE") or shutil.which("ffprobe") or r"D:\uD\ffprobe.exe"
DECODE = os.environ.get("YOLO_TEST_DECODE", "cpu")
CLIP_S = 12
TOKEN = "test-token-not-a-secret"

READY = all(os.path.exists(p) for p in (MODEL, FFMPEG, FFPROBE, os.path.join(VLM_DIR, "query_events.py")))
SKIP = "needs the model, ffmpeg/ffprobe and query_events.py (see the module docstring)"


def make_clip(path: str, seed: int) -> None:
    for codec in (["libx264", "-preset", "ultrafast"], ["mpeg4"]):
        result = subprocess.run([FFMPEG, "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=size=1280x720:rate=10:duration={CLIP_S}", "-vf", f"hue=h={seed * 40}",
                                 "-c:v", codec[0], *codec[1:], "-g", "10", "-an", path], capture_output=True, timeout=120)
        if result.returncode == 0 and os.path.getsize(path) > 0:
            return
    raise RuntimeError("ffmpeg could not make a test clip: " + result.stderr.decode("utf-8", "replace")[-300:])


class Dashboard:
    """Real HTTP server: PUT /api/v1/camera/detections and /status, bearer-checked, bodies recorded."""

    def __init__(self):
        import http.server

        outer = self
        self.status: list[dict] = []
        self.days: list[dict] = []
        self.rejected = 0
        self.lock = threading.Lock()

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_PUT(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                    outer.rejected += 1
                    self.send_response(403)
                    self.end_headers()
                    return
                parsed = json.loads(body.decode("utf-8"))
                with outer.lock:
                    if self.path == "/api/v1/camera/detections/status":
                        outer.status.append(parsed)
                    elif self.path == "/api/v1/camera/detections":
                        outer.days.append(parsed)
                self.send_response(200)
                self.end_headers()

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def snapshot(self) -> list[dict]:
        with self.lock:
            return list(self.status)

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def wait_for(predicate, timeout=60.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(0.01)
    return False


@unittest.skipUnless(READY, SKIP)
class PacingPipelineBase(unittest.TestCase):
    OLD_START = "2026-10-08T01:00:00.000Z"

    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="yolo-pace-")
        cls.addClassCleanup(shutil.rmtree, cls.root, True)
        cls.clips = os.path.join(cls.root, "clips")
        os.makedirs(cls.clips)
        for number in range(4):
            make_clip(os.path.join(cls.clips, f"clip{number}.mkv"), number)

    def work(self, name: str) -> str:
        path = os.path.join(self.root, name)
        os.makedirs(path, exist_ok=True)
        return path

    def file_db(self, work: str, count: int = 3) -> str:
        """`count` OLD clips (hours before now) in an Agent DVR-shaped fileDB; clip0 is the oldest."""
        sys.path.insert(0, VLM_DIR)
        from query_events import ticks_from_iso  # noqa: E402

        path = os.path.join(work, "fileDB.db3")
        connection = sqlite3.connect(path)
        connection.execute("CREATE TABLE AgentFile (ID INTEGER PRIMARY KEY, ObjectId INTEGER, Filename TEXT, CreatedDateTicksUTC INTEGER, "
                           "DurationSeconds INTEGER, ContainsAlert INTEGER, ContainsAIAlert INTEGER, SizeBytes INTEGER)")
        base = yc.ms_from_iso(self.OLD_START)
        for number in range(count):
            name = f"clip{number}.mkv"
            connection.execute("INSERT INTO AgentFile VALUES (?,?,?,?,?,?,?,?)", (number + 1, 2, name, ticks_from_iso(yc.iso_from_ms(base + number * 60_000)),
                                                                                  CLIP_S, 0, 0, os.path.getsize(os.path.join(self.clips, name))))
        connection.commit()
        connection.close()
        return path

    def add_head_clip(self, db: str) -> None:
        """A row for a clip that closed 30 s ago (the live head), appended while the marker runs."""
        sys.path.insert(0, VLM_DIR)
        from query_events import ticks_from_iso  # noqa: E402

        shutil.copy(os.path.join(self.clips, "clip3.mkv"), os.path.join(self.clips, "head.mkv"))
        started = int(time.time() * 1000) - (CLIP_S + 30) * 1000
        connection = sqlite3.connect(db)
        connection.execute("INSERT INTO AgentFile VALUES (99,2,'head.mkv',?,?,0,0,?)", (ticks_from_iso(yc.iso_from_ms(started)), CLIP_S, os.path.getsize(os.path.join(self.clips, "head.mkv"))))
        connection.commit()
        connection.close()

    def argv(self, work: str, db: str, url: str = "", extra=()):
        token_file = os.path.join(work, "token.txt")
        with open(token_file, "w", encoding="utf-8") as handle:
            handle.write(TOKEN + "\n")
        return ["--model", MODEL, "--file-db", db, "--media-root", self.clips, "--vlm-dir", VLM_DIR, "--db", os.path.join(work, "samples.db"),
                "--thumbnail-dir", os.path.join(work, "thumbs"), "--dashboard-base-url", url, "--ingest-token-file", token_file,
                "--ffmpeg", FFMPEG, "--ffprobe", FFPROBE, "--decode", DECODE, "--since", "2026-10-01T00:00:00Z", "--listen-port", "0",
                "--min-put-interval", "0", "--once", *extra]

    @staticmethod
    def marker_for(argv, stop=None, gate=None):
        args = ym.parse_args(argv)
        session = ym.build_session(args)
        return ym.Marker(args, session, ym.Store(args.db), gate or ym.ContentionGate(), stop or threading.Event())

    @staticmethod
    def timed_run(marker) -> float:
        began = time.perf_counter()
        marker.run()
        return time.perf_counter() - began

    @staticmethod
    def in_thread(marker):
        done = threading.Event()
        threading.Thread(target=lambda: (marker.run(), done.set()), daemon=True).start()
        return done

    @staticmethod
    def done_count(marker) -> int:
        return marker.store.counts().get("done", 0)


class BacklogPacingTests(PacingPipelineBase):
    def test_a_backlog_run_takes_at_least_the_paced_time_and_a_head_run_does_not_wait(self):
        # three old clips of 12 s: the two waits before the 2nd and 3rd segment alone owe (12 + 12) / 3 = 8 s
        owed_floor = (2 * CLIP_S) / 3
        work = self.work("backlog")
        marker = self.marker_for(self.argv(work, self.file_db(work), extra=["--head-minutes", "1"]))
        backlog_wall = self.timed_run(marker)
        self.assertEqual(self.done_count(marker), 3)
        self.assertGreaterEqual(backlog_wall, owed_floor * 0.95, f"the backlog finished in {backlog_wall:.1f} s, faster than {owed_floor:.1f} s = 3x real time")
        self.assertGreater(marker.paced_s, 0)

        head_work = self.work("head")
        head_marker = self.marker_for(self.argv(head_work, self.file_db(head_work), extra=["--head-minutes", "100000000"]))   # every segment counts as the live head
        head_wall = self.timed_run(head_marker)
        self.assertEqual(self.done_count(head_marker), 3)
        self.assertEqual(head_marker.paced_s, 0.0)
        self.assertLess(head_wall, backlog_wall)

    def test_pacing_off_never_waits(self):
        work = self.work("off")
        marker = self.marker_for(self.argv(work, self.file_db(work), extra=["--head-minutes", "1", "--backlog-max-realtime", "0"]))
        self.timed_run(marker)
        self.assertEqual(self.done_count(marker), 3)
        self.assertEqual(marker.paced_s, 0.0)

    def test_stop_wakes_the_pacing_wait_at_once(self):
        work = self.work("stop")
        stop = threading.Event()
        # 0.05x: 240 s owed after each segment; poll 30 s, so only stop.wait itself can end the wait quickly
        marker = self.marker_for(self.argv(work, self.file_db(work), extra=["--head-minutes", "1", "--backlog-max-realtime", "0.05", "--poll-seconds", "30"]), stop=stop)
        done = self.in_thread(marker)
        self.assertTrue(wait_for(lambda: self.done_count(marker) >= 1, 90))
        time.sleep(0.5)                                  # now inside the wait before the second segment
        self.assertFalse(done.is_set())
        self.assertEqual(self.done_count(marker), 1)
        began = time.monotonic()
        stop.set()
        self.assertTrue(done.wait(3.0), "the marker did not stop within 3 s of the stop Event")
        self.assertLess(time.monotonic() - began, 3.0)
        self.assertEqual(self.done_count(marker), 1)

    def test_a_new_head_segment_jumps_ahead_of_the_pacing_wait(self):
        work = self.work("jump")
        db = self.file_db(work)
        stop = threading.Event()
        marker = self.marker_for(self.argv(work, db, extra=["--head-minutes", "10", "--backlog-max-realtime", "0.05", "--poll-seconds", "1"]), stop=stop)
        self.addCleanup(stop.set)
        done = self.in_thread(marker)
        self.assertTrue(wait_for(lambda: self.done_count(marker) >= 1, 90))
        self.assertEqual(self.done_count(marker), 1)     # one backlog segment done, ~240 s of pacing owed
        self.add_head_clip(db)
        self.assertTrue(wait_for(lambda: marker.store.db.execute("SELECT status FROM segments WHERE source_id=99").fetchone() == ("done",), 30),
                        "the head segment did not run ahead of the owed pacing wait")
        counts = marker.store.counts()
        self.assertEqual((counts.get("done"), counts.get("pending")), (2, 2))    # backlog 1 + the head one; two backlog segments still held back
        self.assertFalse(done.is_set())
        stop.set()
        self.assertTrue(done.wait(5.0))


class StatusHeartbeatTests(PacingPipelineBase):
    def test_a_drain_reports_running_backlog_progress_and_ends_idle(self):
        dashboard = Dashboard()
        self.addCleanup(dashboard.close)
        work = self.work("status")
        marker = self.marker_for(self.argv(work, self.file_db(work), dashboard.url, extra=["--head-minutes", "1", "--status-interval", "30"]))
        marker.run()
        bodies = dashboard.snapshot()
        self.assertEqual(dashboard.rejected, 0)
        self.assertTrue(bodies)
        for body in bodies:
            self.assertEqual(set(body), {"object_id", "updated_at", "state", "paused_reason", "mode", "backlog", "fps", "realtime_x"})
            self.assertEqual(set(body["backlog"]), {"oldest_instant", "remaining"})
            self.assertLess(len(json.dumps(body)), 400)
        self.assertEqual((bodies[0]["state"], bodies[0]["mode"]), ("idle", "head"))     # the first heartbeat goes out at start-up, before the first segment
        self.assertIn(("running", "backlog"), [(body["state"], body["mode"]) for body in bodies])
        remaining = [body["backlog"]["remaining"] for body in bodies[1:]]   # after the start-up heartbeat
        self.assertEqual(remaining, sorted(remaining, reverse=True))                   # progress only ever goes down
        self.assertLessEqual(max(remaining), 3)
        last = bodies[-1]
        self.assertEqual((last["state"], last["mode"], last["backlog"]["remaining"]), ("idle", "head", 0))
        self.assertEqual(last["backlog"]["oldest_instant"], self.OLD_START)           # the oldest clip is the frontier
        self.assertIsNotNone(last["realtime_x"])
        self.assertGreater(last["realtime_x"], 0)
        self.assertEqual(last["fps"], 2.0)
        self.assertNotIn(self.clips, json.dumps(bodies))                              # no file path ever
        self.assertNotIn(TOKEN, json.dumps(bodies))

    def test_without_a_dashboard_url_nothing_is_sent_and_nothing_breaks(self):
        work = self.work("quiet")
        marker = self.marker_for(self.argv(work, self.file_db(work, 1), "", extra=["--head-minutes", "1"]))
        marker.run()
        self.assertIsNone(marker.reporter)
        self.assertEqual(marker.status_snapshot()["state"], "idle")

    def test_a_gpu_contention_push_shows_as_paused_with_its_reason_even_while_pacing_and_clears_back(self):
        dashboard = Dashboard()
        self.addCleanup(dashboard.close)
        work = self.work("paused")
        gate = ym.ContentionGate()
        server = ym.serve_contention(0, gate)
        self.addCleanup(server.shutdown)
        port = server.server_address[1]
        stop = threading.Event()
        self.addCleanup(stop.set)
        marker = self.marker_for(self.argv(work, self.file_db(work), dashboard.url, extra=["--head-minutes", "1", "--backlog-max-realtime", "0.05", "--status-interval", "300"]), stop=stop, gate=gate)
        done = self.in_thread(marker)

        def post(contended):
            body = json.dumps({"contended": contended, "reason": "test"}).encode()
            request = urllib.request.Request(f"http://127.0.0.1:{port}/gpu-contention", data=body, method="POST")
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=5) as response:
                return response.status

        self.assertTrue(wait_for(lambda: self.done_count(marker) >= 1, 90))          # now pacing
        self.assertTrue(wait_for(lambda: any(b["state"] == "running" for b in dashboard.snapshot()), 10))
        self.assertEqual(post(True), 204)
        self.assertTrue(wait_for(lambda: dashboard.snapshot()[-1]["state"] == "paused", 10), "no paused heartbeat after the contention push")
        paused = dashboard.snapshot()[-1]
        self.assertEqual(paused["paused_reason"], "直播优先")
        self.assertEqual(self.done_count(marker), 1)                                 # contention does not change the pacing/pause behaviour: nothing new ran
        self.assertEqual(post(False), 204)
        self.assertTrue(wait_for(lambda: dashboard.snapshot()[-1]["state"] == "running", 10), "no running heartbeat after the all-clear")
        self.assertIsNone(dashboard.snapshot()[-1]["paused_reason"])
        stop.set()
        self.assertTrue(done.wait(5.0))


if __name__ == "__main__":
    unittest.main(verbosity=2)
