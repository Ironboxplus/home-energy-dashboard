"""The marks file the narrator reads (docs/plans/PLAN-2026-11-07-daily-summary-h2-rollout.md §2.1).

No model, no ffmpeg, no mocks: a real samples.db (Store) holding real-shaped segments and frames, the real
mark rules, a real directory. The question each test answers is when `complete` is true.

Run:  python -m unittest discover -s deploy/camera-yolo/tests -p "test_yolo_marks_file.py"
"""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import yolo_core as yc  # noqa: E402
import yolo_marker as ym  # noqa: E402

DAY = "2026-10-08"
DAY_START, DAY_END = yc.shanghai_day_bounds_ms(DAY)
CONFIG = yc.MarkConfig()
TAIL_END = DAY_END + int(CONFIG.day_tail_s * 1000)
SEG_MS = 16_000


def segment(source_id: int, start_ms: int, size: int = 1000) -> dict:
    return {"source_id": source_id, "event_start": yc.iso_from_ms(start_ms), "event_end": yc.iso_from_ms(start_ms + SEG_MS),
            "filename": f"2_{source_id}.mkv", "size_bytes": size}


def person_frames(start_ms: int, count: int = 12, conf: float = 0.9) -> list:
    return [(start_ms + i * 500, [(yc.PERSON, conf, (0.1, 0.1, 0.4, 0.9))]) for i in range(count)]


class Fixture(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.store = ym.Store(os.path.join(self.dir.name, "samples.db"))
        self.addCleanup(self.store.db.close)      # runs before the directory is removed
        self.marks_dir = os.path.join(self.dir.name, "marks")
        self.noon = DAY_START + 4 * 3600_000

    def sampled(self, source_id, start_ms, frames=None):
        self.store.upsert_segments([segment(source_id, start_ms)])
        self.store.finish_segment(source_id, frames if frames is not None else [(start_ms, [])], 2.0)

    def discovered_at(self, ms):
        self.store.set_meta("last_discover_ms", ms)

    def built(self):
        return ym.build_day_marks(self.store, CONFIG, DAY)


class CompleteTests(Fixture):
    def test_a_sampled_day_after_its_window_with_a_later_discovery_is_complete(self):
        self.sampled(1, self.noon, person_frames(self.noon))
        self.discovered_at(TAIL_END + 1000)
        marks, _, complete, gaps = self.built()
        self.assertTrue(complete)
        self.assertEqual((len(marks), gaps), (1, (0, 0)))

    def test_a_pending_segment_in_the_window_holds_the_day_back(self):
        self.sampled(1, self.noon, person_frames(self.noon))
        self.store.upsert_segments([segment(2, self.noon + 3600_000)])      # size > 0 and not sampled yet: pending
        self.discovered_at(TAIL_END + 1000)
        self.assertFalse(self.built()[2])

    def test_a_segment_still_being_written_holds_the_day_back(self):
        self.sampled(1, self.noon, person_frames(self.noon))
        self.store.upsert_segments([segment(2, DAY_END - 60_000, size=0)])  # size 0: waiting
        self.discovered_at(TAIL_END + 1000)
        self.assertFalse(self.built()[2])

    def test_an_empty_segment_with_a_newer_one_after_it_is_closed_and_does_not_hold_the_day_back(self):
        # size 0 and never grew (the store has such rows from 2026-09-28): one camera writes one file at a time
        self.sampled(1, self.noon, person_frames(self.noon))
        self.store.upsert_segments([segment(2, self.noon + 3600_000, size=0)])
        self.sampled(3, self.noon + 7200_000)
        self.discovered_at(TAIL_END + 1000)
        marks, _, complete, gaps = self.built()
        self.assertTrue(complete)
        self.assertEqual(gaps, (0, 1))

    def test_an_empty_newest_segment_may_still_be_being_written(self):
        self.sampled(1, self.noon, person_frames(self.noon))
        self.store.upsert_segments([segment(2, self.noon + 3600_000, size=0)])
        self.discovered_at(TAIL_END + 1000)
        self.assertFalse(self.built()[2])

    def test_a_segment_after_midnight_inside_the_tail_counts_for_the_day(self):
        self.sampled(1, self.noon, person_frames(self.noon))
        self.store.upsert_segments([segment(2, DAY_END + 30 * 60_000)])
        self.discovered_at(TAIL_END + 1000)
        self.assertFalse(self.built()[2])

    def test_a_segment_after_the_tail_does_not(self):
        self.sampled(1, self.noon, person_frames(self.noon))
        self.store.upsert_segments([segment(2, TAIL_END + 1000)])
        self.discovered_at(TAIL_END + 5000)
        self.assertTrue(self.built()[2])

    def test_before_a_discovery_that_began_after_the_window_the_day_is_not_complete(self):
        self.sampled(1, self.noon, person_frames(self.noon))
        self.discovered_at(TAIL_END - 1)
        self.assertFalse(self.built()[2])

    def test_no_discovery_ever_is_not_complete(self):
        self.sampled(1, self.noon, person_frames(self.noon))
        self.assertFalse(self.built()[2])

    def test_a_failed_segment_is_a_permanent_gap_not_a_hold_and_is_counted(self):
        self.sampled(1, self.noon, person_frames(self.noon))
        self.store.upsert_segments([segment(2, self.noon + 3600_000)])
        for _ in range(3):
            self.store.fail_segment(2, 0)
        self.discovered_at(TAIL_END + 1000)
        marks, _, complete, gaps = self.built()
        self.assertTrue(complete)
        self.assertEqual(gaps, (1, 0))

    def test_a_day_with_recordings_and_nobody_is_complete_with_no_marks(self):
        self.sampled(1, self.noon)
        self.discovered_at(TAIL_END + 1000)
        marks, _, complete, _ = self.built()
        self.assertEqual((marks, complete), ([], True))

    def test_a_segment_known_after_the_window_proves_discovery_got_there_without_the_running_marker(self):
        # A backfill reads a samples.db whose marker may be an older version that keeps no last_discover_ms.
        self.sampled(1, self.noon, person_frames(self.noon))
        self.assertFalse(self.built()[2])
        self.sampled(2, TAIL_END + 5000)
        self.assertTrue(self.built()[2])

    def test_a_segment_after_the_window_does_not_excuse_one_inside_it_that_is_still_open(self):
        self.sampled(1, self.noon, person_frames(self.noon))
        self.store.upsert_segments([segment(2, self.noon + 3600_000)])      # pending, inside the window
        self.sampled(3, TAIL_END + 5000)
        self.assertFalse(self.built()[2])

    def test_a_segment_just_before_the_window_ends_is_not_proof(self):
        self.sampled(1, self.noon, person_frames(self.noon))
        self.sampled(2, TAIL_END - 1000)
        self.assertFalse(self.built()[2])

    def test_day_complete_is_pure(self):
        self.assertFalse(ym.day_complete(1, TAIL_END + 1, None, DAY_END, CONFIG))
        self.assertFalse(ym.day_complete(0, None, None, DAY_END, CONFIG))
        self.assertTrue(ym.day_complete(0, TAIL_END, None, DAY_END, CONFIG))
        self.assertTrue(ym.day_complete(0, None, TAIL_END, DAY_END, CONFIG))
        self.assertFalse(ym.day_complete(0, TAIL_END - 1, TAIL_END - 1, DAY_END, CONFIG))


class FileTests(Fixture):
    def test_the_file_body_reads_back_through_the_narrators_mark_reader(self):
        sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "camera-vlm"))
        import daily_facts  # noqa: E402
        self.sampled(1, self.noon, person_frames(self.noon))
        self.discovered_at(TAIL_END + 1000)
        ym.export_marks_file(self.store, CONFIG, self.marks_dir, DAY)
        with open(os.path.join(self.marks_dir, f"marks-{DAY}.json"), encoding="utf-8") as handle:
            body = json.load(handle)
        self.assertEqual((body["day"], body["complete"], body["failed_segments"], body["empty_segments"]), (DAY, True, 0, 0))
        self.assertEqual(body["signature"], self.built()[1])
        self.assertIsInstance(body["marks"][0]["patterns"], str)
        counted = daily_facts.person_marks_from_export(body["marks"])
        self.assertEqual(len(counted), 1)
        self.assertEqual(counted[0]["start"].strftime("%Y-%m-%d"), DAY)
        self.assertEqual(os.listdir(self.marks_dir), [f"marks-{DAY}.json"])      # no .tmp left behind

    def test_an_identical_file_is_not_rewritten_and_a_change_is(self):
        self.sampled(1, self.noon, person_frames(self.noon))
        self.assertTrue(ym.export_marks_file(self.store, CONFIG, self.marks_dir, DAY))
        self.assertFalse(ym.export_marks_file(self.store, CONFIG, self.marks_dir, DAY))
        self.discovered_at(TAIL_END + 1000)
        self.assertTrue(ym.export_marks_file(self.store, CONFIG, self.marks_dir, DAY))   # complete flipped
        self.assertEqual(self.store.meta(f"marks_complete:{DAY}"), "1")

    def test_a_day_with_no_marks_still_gets_a_file(self):
        self.sampled(1, self.noon)
        self.discovered_at(TAIL_END + 1000)
        ym.export_marks_file(self.store, CONFIG, self.marks_dir, DAY)
        with open(os.path.join(self.marks_dir, f"marks-{DAY}.json"), encoding="utf-8") as handle:
            body = json.load(handle)
        self.assertEqual((body["marks"], body["complete"]), ([], True))

    def test_the_backfill_writes_every_day_in_range(self):
        self.sampled(1, self.noon, person_frames(self.noon))
        changed = ym.export_marks_since(self.store, CONFIG, self.marks_dir, "2026-10-06", "2026-10-09")
        self.assertEqual(changed, 4)
        self.assertEqual(sorted(os.listdir(self.marks_dir)), [f"marks-2026-10-0{d}.json" for d in (6, 7, 8, 9)])


if __name__ == "__main__":
    unittest.main(verbosity=2)
