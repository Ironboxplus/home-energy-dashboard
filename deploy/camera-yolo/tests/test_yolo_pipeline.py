"""Grey-box tests: the real marker over real NVR clips with real ffmpeg, a real ONNX model on DirectML,
a real SQLite fileDB, and a real local HTTP server standing in for the dashboard. No mocks.

Run on the NVR host (the clips stay there):
    set YOLO_TEST_CLIPS=D:\\tools\\camera-yolo-dev\\clips   (folder with the .mkv clips + manifest.json)
    set YOLO_TEST_MODEL=D:\\tools\\camera-yolo-dev\\yolo11n_736x1280.onnx
    <uv venv>\\Scripts\\python.exe -m unittest tests.test_yolo_pipeline    (from deploy/camera-yolo)

Without the clips or the model (a dev machine) the whole module skips, loudly.
Which clip is what comes from the confirmed Phase 0 labels (UTC instants in the file names).
"""
import io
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

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
import yolo_core as yc  # noqa: E402
import yolo_marker as ym  # noqa: E402

CLIPS = os.environ.get("YOLO_TEST_CLIPS", r"D:\tools\camera-yolo-dev\clips")
MODEL = os.environ.get("YOLO_TEST_MODEL", r"D:\tools\camera-yolo-dev\yolo11n_736x1280.onnx")
VLM_DIR = os.environ.get("YOLO_TEST_VLM_DIR", r"D:\tools\camera-vlm")
FFMPEG = os.environ.get("YOLO_TEST_FFMPEG", r"D:\uD\ffmpeg.exe")
FFPROBE = os.environ.get("YOLO_TEST_FFPROBE", r"D:\uD\ffprobe.exe")

DAY_PERSON = "20261008T062822422Z.mkv"        # man in a white cap crosses the yard (day)
DOG_PARKED = "20261008T110418809Z.mkv"        # a dog and the parked car/motorcycle: nobody
BLACK_CAT = "20261007T201803555Z.mkv"         # black cat at night: person conf 0.54 at 640, must not become a mark
MID_GOP = "20261008T105856621Z.mkv"           # starts mid-GOP (first ~1.7 s undecodable); an old man walks in
NIGHT_PERSON = "20261007T214754349Z.mkv"      # IR night, a person walks out (05:47 Shanghai)
ALL = [DAY_PERSON, DOG_PARKED, BLACK_CAT, MID_GOP, NIGHT_PERSON]

READY = all(os.path.exists(p) for p in (CLIPS, MODEL, FFMPEG, FFPROBE, os.path.join(VLM_DIR, "query_events.py"))) and \
    all(os.path.exists(os.path.join(CLIPS, name)) for name in ALL)


def manifest() -> dict:
    with open(os.path.join(CLIPS, "manifest.json"), encoding="utf-8") as handle:
        return {item["clip"]: item for item in json.load(handle)}


def make_file_db(path: str, clips: list[str], object_id: int = 2) -> None:
    """A real Agent DVR-shaped fileDB.db3 (the one table the marker reads) listing the given clips."""
    sys.path.insert(0, VLM_DIR)
    from query_events import ticks_from_iso  # noqa: E402

    info = manifest()
    connection = sqlite3.connect(path)
    connection.execute("CREATE TABLE AgentFile (ID INTEGER PRIMARY KEY, ObjectId INTEGER, Filename TEXT, CreatedDateTicksUTC INTEGER, "
                       "DurationSeconds INTEGER, ContainsAlert INTEGER, ContainsAIAlert INTEGER, SizeBytes INTEGER)")
    for number, name in enumerate(clips, start=1):
        item = info[name]
        connection.execute("INSERT INTO AgentFile VALUES (?,?,?,?,?,?,?,?)",
                           (number, object_id, name, ticks_from_iso(yc.iso_from_ms(item["start_ms"])), int(round(item["dur"])), 0, 0, os.path.getsize(os.path.join(CLIPS, name))))
    connection.commit()
    connection.close()


class DashboardServer:
    """A real HTTP server that behaves like PUT /api/v1/camera/detections: checks the bearer token and
    validates the body against the contract; `plan` lists the status codes to answer with, in order."""

    PATTERNS = {"person", "person_linger", "person_night"}

    def __init__(self, token: str, plan=()):
        import http.server

        self.token = token
        self.plan = list(plan)
        self.bodies: list[dict] = []
        self.errors: list[str] = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_PUT(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if self.path != "/api/v1/camera/detections":
                    self.send_response(404)
                    self.end_headers()
                    return
                if self.headers.get("Authorization") != f"Bearer {outer.token}":
                    self.send_response(403)
                    self.end_headers()
                    return
                code = outer.plan.pop(0) if outer.plan else 204
                if code == 204:
                    parsed = json.loads(body.decode("utf-8"))
                    outer.errors += outer.validate(parsed)
                    outer.bodies.append(parsed)
                self.send_response(code)
                self.end_headers()

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def validate(self, body: dict) -> list[str]:
        problems = []
        if set(body) != {"object_id", "day_start", "day_end", "model_version", "marks"}:
            problems.append(f"body keys {sorted(body)}")
        for mark in body.get("marks", []):
            if set(mark) != {"start", "end", "instant", "patterns", "reason", "confidence", "frame_filename"}:
                problems.append(f"mark keys {sorted(mark)}")
            if not set(mark["patterns"]) <= self.PATTERNS or "person" not in mark["patterns"]:
                problems.append(f"patterns {mark['patterns']}")
            if len(mark["reason"]) > 80 or not 0 <= mark["confidence"] <= 1:
                problems.append("reason/confidence out of range")
            if not (body["day_start"] <= mark["start"] < body["day_end"]):
                problems.append("mark outside its day")
            if not mark["frame_filename"].startswith("yolo_2_") or not mark["frame_filename"].endswith(".jpg"):
                problems.append(f"frame filename {mark['frame_filename']}")
        return problems

    def close(self):
        self.server.shutdown()
        self.server.server_close()


@unittest.skipUnless(READY, "needs the real clips, model, ffmpeg and query_events.py (run on the NVR host; see the module docstring)")
class PipelineBase(unittest.TestCase):
    token = "test-token-not-a-secret"

    @classmethod
    def new_workdir(cls, name: str) -> str:
        path = tempfile.mkdtemp(prefix=f"yolo-{name}-")
        cls.addClassCleanup(shutil.rmtree, path, True)
        return path

    @classmethod
    def argv(cls, work, clips, url="", extra=()):
        db = os.path.join(work, "fileDB.db3")
        if not os.path.exists(db):
            make_file_db(db, clips)
        token_file = os.path.join(work, "token.txt")
        with open(token_file, "w", encoding="utf-8") as handle:
            handle.write(cls.token + "\n")
        return ["--model", MODEL, "--file-db", db, "--media-root", CLIPS, "--vlm-dir", VLM_DIR, "--db", os.path.join(work, "samples.db"),
                "--thumbnail-dir", os.path.join(work, "thumbs"), "--dashboard-base-url", url, "--ingest-token-file", token_file,
                "--ffmpeg", FFMPEG, "--ffprobe", FFPROBE, "--since", "2026-10-01T00:00:00Z", "--listen-port", "0", "--min-put-interval", "0", "--once",
                "--backlog-max-realtime", "0", *extra]   # these tests are about the pipeline, not the pacing (test_yolo_pacing_pipeline.py)

    @staticmethod
    def run_marker(argv, stop=None):
        """One real run of the marker in this process (a session on the real GPU); returns the Marker."""
        args = ym.parse_args(argv)
        session = ym.build_session(args)
        store = ym.Store(args.db)
        marker = ym.Marker(args, session, store, ym.ContentionGate(), stop or threading.Event())
        marker.run()
        return marker

    @staticmethod
    def rgb_of(image_bytes_path) -> np.ndarray:
        from PIL import Image
        return np.asarray(Image.open(image_bytes_path).convert("RGB"))


class ProviderTests(unittest.TestCase):
    def test_anything_but_directml_first_is_a_hard_failure(self):
        for providers in ([], ["CPUExecutionProvider"], ["CUDAExecutionProvider", "DmlExecutionProvider"]):
            with self.assertRaises(SystemExit) as raised:
                ym.require_dml(providers)
            self.assertEqual(raised.exception.code, 2, providers)
        ym.require_dml(["DmlExecutionProvider", "CPUExecutionProvider"])  # fine

    @unittest.skipUnless(READY, "needs the model")
    def test_the_real_session_runs_on_directml(self):
        args = ym.parse_args(["--model", MODEL, "--thumbnail-dir", "x"])
        session = ym.build_session(args)  # raises SystemExit(2) when DML is not first
        self.assertEqual(session.get_providers()[0], "DmlExecutionProvider")


class GovernorTests(unittest.TestCase):
    def test_three_slow_segments_drop_to_the_fallback_fps_and_ten_good_ones_bring_it_back(self):
        governor = ym.Governor(2.0, 1.0, 2.0)
        self.assertIsNone(governor.record(16, 4))          # 4x
        self.assertIsNone(governor.record(16, 9))          # 1.8x
        self.assertIsNone(governor.record(16, 9))          # window mean (4+1.8+1.8)/3 = 2.5: still ok
        self.assertEqual(governor.fps, 2.0)
        governor = ym.Governor(2.0, 1.0, 2.0)
        notes = [governor.record(16, 12) for _ in range(3)]  # 1.33x three times
        self.assertIn("falls back to 1 fps", notes[-1])
        self.assertEqual(governor.fps, 1.0)
        for _ in range(9):
            self.assertIsNone(governor.record(16, 1))      # 16x at 1 fps -> 8x projected at 2 fps >= 3x
        self.assertIn("back to 2 fps", governor.record(16, 1))
        self.assertEqual(governor.fps, 2.0)

    def test_disabled_fallback_never_changes_fps(self):
        governor = ym.Governor(2.0, 0.0, 2.0)
        for _ in range(10):
            self.assertIsNone(governor.record(16, 100))
        self.assertEqual(governor.fps, 2.0)


class PureHelperTests(unittest.TestCase):
    def test_decode_command_shapes(self):
        gpu = ym.decode_command("ffmpeg", "a.mkv", "cuda", 2, 1.705)
        self.assertEqual(gpu[gpu.index("-hwaccel") + 1], "cuda")
        self.assertIn("scale_cuda=1280:720", gpu[gpu.index("-vf") + 1])
        self.assertLess(gpu.index("-ss"), gpu.index("-i"))   # input seek: frames before the keyframe are never decoded
        cpu = ym.decode_command("ffmpeg", "a.mkv", "cpu", 1, 0)
        self.assertNotIn("-hwaccel", cpu)
        self.assertNotIn("-ss", cpu)
        self.assertIn("fps=1,scale=1280:720", cpu[cpu.index("-vf") + 1])

    def test_days_affected_covers_the_lead_and_tail_windows(self):
        config = yc.MarkConfig()
        noon = yc.ms_from_iso("2026-10-08T04:00:00.000Z")   # 12:00 Shanghai
        self.assertEqual(ym.days_affected(noon, noon + 16_000, config), ["2026-10-08"])
        late = yc.ms_from_iso("2026-10-08T15:55:00.000Z")   # 23:55 Shanghai: also inside the next day's 2 h lead
        self.assertEqual(ym.days_affected(late, late + 16_000, config), ["2026-10-08", "2026-10-09"])
        early = yc.ms_from_iso("2026-10-08T16:20:00.000Z")  # 00:20 Shanghai: still inside the previous day's 1 h tail
        self.assertEqual(ym.days_affected(early, early + 16_000, config), ["2026-10-08", "2026-10-09"])

    def test_the_day_body_matches_the_contract(self):
        marks = yc.build_marks([yc.Frame(yc.ms_from_iso("2026-10-08T04:00:00.000Z") + i * 500, (yc.Detection(0, 0.9, (0.1, 0.1, 0.2, 0.5)),)) for i in range(6)])
        body = ym.day_body("2026-10-08", marks, "v", 2)
        self.assertEqual(body["day_start"], "2026-10-07T16:00:00.000Z")
        self.assertEqual(body["day_end"], "2026-10-08T16:00:00.000Z")
        self.assertEqual(set(body["marks"][0]), {"start", "end", "instant", "patterns", "reason", "confidence", "frame_filename"})


@unittest.skipUnless(READY, "needs the real clips, model, ffmpeg and query_events.py")
class RealDecodeTests(unittest.TestCase):
    def test_first_clean_start_finds_the_first_keyframe(self):
        self.assertAlmostEqual(ym.first_clean_start(FFPROBE, os.path.join(CLIPS, MID_GOP)), 1.705, places=2)

    def frame(self, mode, start_s):
        command = ym.decode_command(FFMPEG, os.path.join(CLIPS, MID_GOP), mode, 2, start_s, frames=1)
        raw = subprocess.run(command, capture_output=True, timeout=120).stdout
        return np.frombuffer(raw[: ym.DECODE_W * ym.DECODE_H * 3], dtype=np.uint8).reshape(ym.DECODE_H, ym.DECODE_W, 3)

    def test_decoding_from_the_start_gives_a_green_garbage_frame_and_from_the_keyframe_a_clean_one(self):
        garbage = self.frame("cuda", 0)
        self.assertGreater(float((garbage[:, :, 1] > 200).mean()), 0.5)       # NVDEC without references: green
        self.assertLess(float(garbage[:, :, 0].mean()), 60)
        clean = self.frame("cuda", ym.first_clean_start(FFPROBE, os.path.join(CLIPS, MID_GOP)))
        self.assertLess(abs(float(clean[:, :, 1].mean()) - float(clean[:, :, 0].mean())), 20)  # IR night picture: grey
        self.assertGreater(float(clean.std()), 20)


class FullRunTests(PipelineBase):
    """One real pass over five clips, PUT to a real local server; most assertions read its outputs."""

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.work = cls.new_workdir("full")
        cls.server = DashboardServer(cls.token)
        cls.addClassCleanup(cls.server.close)
        cls.argv_full = cls.argv(cls.work, ALL, cls.server.url)
        cls.marker = cls.run_marker(cls.argv_full)
        cls.store = ym.Store(os.path.join(cls.work, "samples.db"))
        cls.info = manifest()

    def marks(self):
        out = {}
        for body in self.server.bodies:       # the last body per day wins
            out[body["day_start"]] = body
        return out

    def marks_overlapping(self, clip):
        item = self.info[clip]
        lo, hi = item["start_ms"], item["start_ms"] + int(item["dur"] * 1000)
        found = []
        for body in self.marks().values():
            for mark in body["marks"]:
                if yc.ms_from_iso(mark["start"]) <= hi and yc.ms_from_iso(mark["end"]) >= lo:
                    found.append(mark)
        return found

    def test_every_put_met_the_contract_and_carried_the_token(self):
        self.assertEqual(self.server.errors, [])
        self.assertTrue(self.server.bodies)

    def test_the_day_person_clip_is_marked_with_a_person(self):
        (mark, *rest) = self.marks_overlapping(DAY_PERSON)
        self.assertEqual(rest, [])
        self.assertEqual(mark["patterns"], ["person"])
        self.assertEqual(mark["reason"], "有人出现")
        self.assertGreaterEqual(mark["confidence"], 0.6)

    def test_the_parked_car_and_dog_clip_gets_no_mark(self):
        self.assertEqual(self.marks_overlapping(DOG_PARKED), [])

    def test_the_black_cat_does_not_become_a_mark(self):
        self.assertEqual(self.marks_overlapping(BLACK_CAT), [])

    def test_the_night_ir_person_is_a_night_mark(self):
        marks = self.marks_overlapping(NIGHT_PERSON)
        self.assertEqual(len(marks), 1)
        self.assertEqual(marks[0]["patterns"], ["person", "person_night"])
        self.assertEqual(marks[0]["reason"], "夜间有人")

    def test_the_mid_gop_clip_drops_its_undecodable_head_and_still_finds_the_man(self):
        item = self.info[MID_GOP]
        frames = self.store.frames_between(item["start_ms"], item["start_ms"] + int(item["dur"] * 1000) + 5000)
        self.assertTrue(frames)
        self.assertGreaterEqual(frames[0].t_ms - item["start_ms"], 1650)       # nothing before the first keyframe at ~1.7 s
        self.assertLessEqual(frames[0].t_ms - item["start_ms"], 1800)
        self.assertTrue(any(d.conf >= 0.8 for f in frames for d in f.detections))
        self.assertEqual(len(self.marks_overlapping(MID_GOP)), 1)

    def test_stored_detections_are_person_only(self):
        for name in ALL:
            item = self.info[name]
            for f in self.store.frames_between(item["start_ms"], item["start_ms"] + int(item["dur"] * 1000) + 5000):
                self.assertTrue(all(d.cls == yc.PERSON for d in f.detections))

    def test_each_mark_has_a_1080p_jpeg_with_the_yellow_box(self):
        from PIL import Image

        thumbs = os.path.join(self.work, "thumbs")
        seen = 0
        for body in self.marks().values():
            for mark in body["marks"]:
                path = os.path.join(thumbs, mark["frame_filename"])
                self.assertTrue(os.path.exists(path), mark["frame_filename"])
                image = Image.open(path)
                self.assertEqual(image.size, (1920, 1080))
                self.assertEqual(image.format, "JPEG")
                self.assertTrue(80_000 < os.path.getsize(path) < 800_000, os.path.getsize(path))
                rgb = np.asarray(image.convert("RGB")).astype(int)
                yellow = (abs(rgb[:, :, 0] - 255) < 40) & (abs(rgb[:, :, 1] - 214) < 40) & (rgb[:, :, 2] < 90)
                self.assertGreater(int(yellow.sum()), 800, mark["frame_filename"])
                seen += 1
        self.assertGreaterEqual(seen, 3)

    def test_the_mark_frame_name_follows_the_instant(self):
        for body in self.marks().values():
            for mark in body["marks"]:
                self.assertEqual(mark["frame_filename"], yc.frame_filename(mark["instant"]))

    def test_a_second_run_changes_nothing_and_sends_nothing(self):
        thumbs = os.path.join(self.work, "thumbs")
        before = {name: os.stat(os.path.join(thumbs, name)).st_mtime_ns for name in os.listdir(thumbs)}
        puts = len(self.server.bodies)
        frames = self.store.db.execute("SELECT count(*) FROM frames").fetchone()[0]
        marker = self.run_marker(self.argv_full)
        self.assertEqual(marker.puts, [])
        self.assertEqual(len(self.server.bodies), puts)
        self.assertEqual(self.store.db.execute("SELECT count(*) FROM frames").fetchone()[0], frames)
        self.assertEqual({name: os.stat(os.path.join(thumbs, name)).st_mtime_ns for name in os.listdir(thumbs)}, before)

    def test_the_stored_samples_reproduce_the_marks_without_the_model(self):
        for day, body in self.marks().items():
            label = yc.shanghai_day(yc.ms_from_iso(body["day_start"]) + 1)
            start_ms, end_ms = yc.shanghai_day_bounds_ms(label)
            frames = self.store.frames_between(start_ms - 7_200_000, end_ms + 3_600_000)
            self.assertEqual([m.start for m in yc.marks_for_day(frames, label)], [m["start"] for m in body["marks"]])


class RetryTests(PipelineBase):
    def test_a_failed_put_leaves_the_day_dirty_and_the_next_pass_sends_it(self):
        work = self.new_workdir("retry")
        server = DashboardServer(self.token, plan=[500, 503])
        self.addCleanup(server.close)
        argv = self.argv(work, [DAY_PERSON], server.url)
        first = self.run_marker(argv)          # the in-loop publish and the final forced one both meet a 5xx
        self.assertEqual(first.puts, [])
        store = ym.Store(os.path.join(work, "samples.db"))
        (entry,) = store.dirty_days()
        self.assertGreaterEqual(entry["fail_count"], 2)
        self.assertEqual(server.bodies, [])
        second = self.run_marker(argv)         # nothing new to decode; the dirty day is sent now that the server answers 204
        self.assertEqual(len(second.puts), 1)
        self.assertEqual(len(server.bodies), 1)
        self.assertEqual(server.errors, [])
        self.assertEqual(store.dirty_days(), [])

    def test_a_wrong_token_is_never_marked_as_sent(self):
        work = self.new_workdir("badtoken")
        server = DashboardServer("some-other-token")
        self.addCleanup(server.close)
        marker = self.run_marker(self.argv(work, [DAY_PERSON], server.url))
        self.assertEqual(marker.puts, [])
        self.assertEqual(len(ym.Store(os.path.join(work, "samples.db")).dirty_days()), 1)

    def test_no_dashboard_url_renders_frames_but_sends_nothing(self):
        work = self.new_workdir("nourl")
        marker = self.run_marker(self.argv(work, [DAY_PERSON], ""))
        self.assertEqual(marker.puts, [])
        self.assertTrue(os.listdir(os.path.join(work, "thumbs")))


class FallbackTests(PipelineBase):
    def test_an_impossible_realtime_target_drops_the_next_segments_to_one_fps(self):
        work = self.new_workdir("fallback")
        clips = [DAY_PERSON, DOG_PARKED, BLACK_CAT, MID_GOP, NIGHT_PERSON]
        self.run_marker(self.argv(work, clips, "", ["--min-realtime", "1000"]))
        store = ym.Store(os.path.join(work, "samples.db"))
        fps = [row[0] for row in store.db.execute("SELECT fps FROM segments WHERE status='done' ORDER BY start_ms DESC")]
        self.assertEqual(fps[:3], [2.0, 2.0, 2.0])         # the window of three has to fill first
        self.assertEqual(fps[3:], [1.0, 1.0])
        times = [row[0] for row in store.db.execute("SELECT t_ms FROM frames WHERE source_id=(SELECT source_id FROM segments ORDER BY start_ms LIMIT 1) ORDER BY t_ms")]
        self.assertTrue(all(b - a == 1000 for a, b in zip(times, times[1:])))


class ContentionTests(PipelineBase):
    def test_a_contention_push_pauses_after_the_current_frame_and_the_all_clear_resumes_to_the_same_samples(self):
        # reference: the same clips, never contended
        clips = [MID_GOP, DAY_PERSON]
        reference_dir = self.new_workdir("contention-ref")
        self.run_marker(self.argv(reference_dir, clips, ""))
        reference = ym.Store(os.path.join(reference_dir, "samples.db"))

        work = self.new_workdir("contention")
        argv = self.argv(work, clips, "")
        args = ym.parse_args(argv)
        session = ym.build_session(args)
        store = ym.Store(args.db)
        gate = ym.ContentionGate()
        server = ym.serve_contention(0, gate)
        self.addCleanup(server.shutdown)
        port = server.server_address[1]
        marker = ym.Marker(args, session, store, gate, threading.Event())
        done = threading.Event()
        threading.Thread(target=lambda: (marker.run(), done.set()), daemon=True).start()

        def post(contended):
            body = json.dumps({"contended": contended, "reason": "test"}).encode()
            request = urllib.request.Request(f"http://127.0.0.1:{port}/gpu-contention", data=body, method="POST", headers={"Content-Type": "application/json"})
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=5) as response:
                return response.status

        def wait(predicate, timeout=120):
            end = time.monotonic() + timeout
            while time.monotonic() < end:
                if predicate():
                    return True
                time.sleep(0.005)
            return False

        # let it get going: push while the first segment is being worked on
        self.assertTrue(wait(lambda: marker.progress >= 5 or done.is_set()))
        pushed_at = time.perf_counter()
        self.assertEqual(post(True), 204)
        self.assertTrue(wait(lambda: any(e["ev"] == "paused" for e in gate.events) or done.is_set(), 30))
        paused = [e for e in gate.events if e["ev"] == "paused"]
        if paused:                                 # the run was still busy: it must stay quiet while contended
            self.assertLess(time.perf_counter() - pushed_at, 5)
            frozen = marker.progress
            time.sleep(2.0)
            self.assertEqual(marker.progress, frozen)   # no frame inferred while contended
            self.assertFalse(done.is_set())
        self.assertEqual(post(False), 204)
        self.assertTrue(done.wait(180))
        if not paused:
            self.skipTest("the run finished before the push could land; rerun")
        self.assertTrue(any(e["ev"] == "resumed" for e in gate.events))
        # resuming loses and duplicates nothing: same frame times as the uncontended run
        got = [row[0] for row in store.db.execute("SELECT t_ms FROM frames ORDER BY t_ms")]
        want = [row[0] for row in reference.db.execute("SELECT t_ms FROM frames ORDER BY t_ms")]
        self.assertEqual(got, want)
        got_dets = store.db.execute("SELECT count(*) FROM dets WHERE conf>=0.5").fetchone()[0]
        want_dets = reference.db.execute("SELECT count(*) FROM dets WHERE conf>=0.5").fetchone()[0]
        self.assertAlmostEqual(got_dets, want_dets, delta=max(2, want_dets // 20))

    def test_the_listener_only_answers_the_narrators_report(self):
        gate = ym.ContentionGate()
        server = ym.serve_contention(0, gate)
        self.addCleanup(server.shutdown)
        port = server.server_address[1]
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

        def post(path, body):
            import urllib.error
            request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=body, method="POST")
            try:
                return opener.open(request, timeout=5).status
            except urllib.error.HTTPError as error:
                return error.code

        self.assertEqual(post("/gpu-contention", b'{"contended":true,"reason":"first frame not out 1ms after open"}'), 204)
        self.assertTrue(gate.contended.is_set())
        self.assertFalse(gate.cleared.is_set())
        self.assertEqual(post("/gpu-contention", b'{"contended":false,"reason":"no encoded viewer left"}'), 204)
        self.assertFalse(gate.contended.is_set())
        self.assertTrue(gate.cleared.is_set())
        self.assertEqual(post("/gpu-contention", b"not json"), 400)
        self.assertEqual(post("/elsewhere", b"{}"), 404)


class CommandLineTests(unittest.TestCase):
    @unittest.skipUnless(READY, "needs the model")
    def test_the_console_entry_point_refuses_a_missing_model_with_a_non_zero_exit(self):
        result = subprocess.run([sys.executable, os.path.join(HERE, "..", "yolo_marker.py"), "--model", os.path.join(tempfile.gettempdir(), "no-such-model.onnx"),
                                 "--thumbnail-dir", tempfile.gettempdir(), "--listen-port", "0"], capture_output=True, text=True, timeout=120)
        self.assertNotEqual(result.returncode, 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
