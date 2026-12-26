"""White-box tests for yolo_core: constructed inputs only, no model, no ffmpeg, no mocks.

Run:  python -m unittest discover -s deploy/camera-yolo/tests -p "test_yolo_core.py"
(needs numpy; Pillow only for the resize test).
"""
import os
import sys
import unittest
from datetime import datetime, timezone

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import yolo_core as yc  # noqa: E402
from yolo_core import Detection, Frame, MarkConfig  # noqa: E402

CFG = MarkConfig()
STEP = 500  # ms between frames at 2 fps


def utc_ms(text):
    return int(datetime.fromisoformat(text.replace("Z", "+00:00")).replace(tzinfo=timezone.utc).timestamp() * 1000)


def person(conf=0.9, box=(0.4, 0.3, 0.5, 0.7)):
    return Detection(yc.PERSON, conf, box)


def car(conf=0.9, box=(0.1, 0.5, 0.4, 0.8), cls=2):
    return Detection(cls, conf, box)


def run(start_iso, pattern, step=STEP):
    """Frames from `start_iso`; pattern is a list of detection tuples (empty = nobody)."""
    t0 = utc_ms(start_iso)
    return [Frame(t0 + i * step, tuple(dets)) for i, dets in enumerate(pattern)]


def synthetic_output(anchors, classes=80, total=8400):
    """A raw (1, 4+classes, total) output with the given (cx, cy, w, h, class, score) anchors."""
    out = np.zeros((1, 4 + classes, total), dtype=np.float32)
    for i, (cx, cy, w, h, cls, score) in enumerate(anchors):
        out[0, 0:4, i] = (cx, cy, w, h)
        out[0, 4 + cls, i] = score
    return out


class LetterboxTests(unittest.TestCase):
    def test_a_640_wide_frame_is_only_padded(self):
        frame = np.full((360, 640, 3), 200, dtype=np.uint8)
        tensor, info = yc.letterbox(frame)
        self.assertEqual(tensor.shape, (1, 3, 640, 640))
        self.assertEqual(tensor.dtype, np.float32)
        self.assertEqual((info.ratio, info.pad_left, info.pad_top), (1.0, 0, 140))
        self.assertAlmostEqual(float(tensor[0, 0, 0, 0]), 114 / 255, places=6)      # padding
        self.assertAlmostEqual(float(tensor[0, 0, 320, 320]), 200 / 255, places=6)  # picture
        self.assertAlmostEqual(float(tensor[0, 0, 140, 0]), 200 / 255, places=6)    # first picture row
        self.assertAlmostEqual(float(tensor[0, 0, 139, 0]), 114 / 255, places=6)

    def test_a_larger_frame_is_scaled_to_fit_and_centred(self):
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        tensor, info = yc.letterbox(frame)
        self.assertEqual(tensor.shape, (1, 3, 640, 640))
        self.assertEqual((info.ratio, info.pad_left, info.pad_top), (0.5, 0, 140))

    def test_odd_padding_follows_the_ultralytics_rounding(self):
        frame = np.zeros((361, 640, 3), dtype=np.uint8)
        _, info = yc.letterbox(frame)
        # (640-361)/2 = 139.5 -> top round(139.4)=139, bottom round(139.6)=140
        self.assertEqual(info.pad_top, 139)

    def test_a_rectangular_canvas_pads_far_less(self):
        frame = np.full((360, 640, 3), 200, dtype=np.uint8)
        tensor, info = yc.letterbox(frame, canvas=(384, 640))
        self.assertEqual(tensor.shape, (1, 3, 384, 640))
        self.assertEqual((info.ratio, info.pad_left, info.pad_top), (1.0, 0, 12))
        self.assertAlmostEqual(float(tensor[0, 0, 11, 0]), 114 / 255, places=6)
        self.assertAlmostEqual(float(tensor[0, 0, 12, 0]), 200 / 255, places=6)

    def test_decode_works_on_a_rectangular_output(self):
        info = yc.LetterboxInfo(ratio=1.0, pad_left=0, pad_top=12, width=640, height=360)
        out = synthetic_output([(320, 192, 100, 100, 0, 0.9)], total=5040)
        (d,) = yc.decode_output(out, info)
        self.assertAlmostEqual(d.box[1], (192 - 50 - 12) / 360, places=5)

    def test_channel_order_is_preserved_as_rgb_planes(self):
        frame = np.zeros((360, 640, 3), dtype=np.uint8)
        frame[..., 0], frame[..., 1], frame[..., 2] = 255, 0, 0
        tensor, _ = yc.letterbox(frame)
        self.assertEqual(float(tensor[0, 0, 320, 320]), 1.0)
        self.assertEqual(float(tensor[0, 1, 320, 320]), 0.0)

    def test_rejects_something_that_is_not_a_colour_frame(self):
        with self.assertRaises(ValueError):
            yc.letterbox(np.zeros((360, 640), dtype=np.uint8))


class NmsTests(unittest.TestCase):
    def test_keeps_the_best_of_two_heavily_overlapping_boxes(self):
        boxes = np.array([[0, 0, 100, 100], [5, 5, 105, 105], [300, 300, 400, 400]], dtype=np.float32)
        scores = np.array([0.6, 0.9, 0.5], dtype=np.float32)
        self.assertEqual(yc.nms(boxes, scores, 0.7), [1, 2])

    def test_keeps_boxes_that_overlap_less_than_the_threshold(self):
        boxes = np.array([[0, 0, 100, 100], [60, 0, 160, 100]], dtype=np.float32)
        scores = np.array([0.9, 0.8], dtype=np.float32)
        self.assertEqual(yc.nms(boxes, scores, 0.7), [0, 1])

    def test_empty_and_single(self):
        self.assertEqual(yc.nms(np.zeros((0, 4), dtype=np.float32), np.zeros(0, dtype=np.float32), 0.7), [])
        self.assertEqual(yc.nms(np.array([[0, 0, 1, 1]], dtype=np.float32), np.array([0.5], dtype=np.float32), 0.7), [0])


class DecodeTests(unittest.TestCase):
    INFO = yc.LetterboxInfo(ratio=1.0, pad_left=0, pad_top=140, width=640, height=360)

    def test_undoes_the_letterbox_into_normalised_coordinates(self):
        # centre (320, 320) in letterboxed space, 100x200 -> frame y centre 180, box 270..370 wide, 80..280 tall
        out = synthetic_output([(320, 320, 100, 200, 0, 0.9)])
        (d,) = yc.decode_output(out, self.INFO)
        self.assertEqual(d.cls, 0)
        self.assertAlmostEqual(d.conf, 0.9, places=5)
        self.assertAlmostEqual(d.box[0], 270 / 640, places=5)
        self.assertAlmostEqual(d.box[2], 370 / 640, places=5)
        self.assertAlmostEqual(d.box[1], (320 - 100 - 140) / 360, places=5)
        self.assertAlmostEqual(d.box[3], (320 + 100 - 140) / 360, places=5)

    def test_scaled_letterbox_is_undone_by_the_ratio(self):
        info = yc.LetterboxInfo(ratio=0.5, pad_left=0, pad_top=140, width=1280, height=720)
        out = synthetic_output([(320, 320, 100, 100, 2, 0.8)])
        (d,) = yc.decode_output(out, info)
        self.assertAlmostEqual(d.box[0], (270 / 0.5) / 1280, places=5)
        self.assertAlmostEqual(d.box[2], (370 / 0.5) / 1280, places=5)

    def test_below_threshold_is_dropped(self):
        out = synthetic_output([(320, 320, 100, 100, 0, 0.29)])
        self.assertEqual(yc.decode_output(out, self.INFO, conf_threshold=0.30), [])

    def test_class_filter(self):
        out = synthetic_output([(100, 300, 50, 50, 0, 0.9), (400, 300, 50, 50, 16, 0.95)])  # person, dog
        got = yc.decode_output(out, self.INFO, classes=yc.KEPT_CLASSES)
        self.assertEqual([d.cls for d in got], [0])
        self.assertEqual(sorted(d.cls for d in yc.decode_output(out, self.INFO)), [0, 16])

    def test_nms_is_per_class(self):
        out = synthetic_output([(320, 320, 100, 100, 0, 0.9), (322, 322, 100, 100, 0, 0.6), (320, 320, 100, 100, 2, 0.7)])
        got = yc.decode_output(out, self.INFO)
        self.assertEqual(sorted((d.cls, round(d.conf, 2)) for d in got), [(0, 0.9), (2, 0.7)])

    def test_each_anchor_takes_only_its_best_class(self):
        out = synthetic_output([(320, 320, 100, 100, 0, 0.6)])
        out[0, 4 + 2, 0] = 0.8
        (d,) = yc.decode_output(out, self.INFO)
        self.assertEqual(d.cls, 2)

    def test_boxes_are_clipped_to_the_frame(self):
        out = synthetic_output([(10, 320, 200, 100, 0, 0.9)])
        (d,) = yc.decode_output(out, self.INFO)
        self.assertEqual(d.box[0], 0.0)

    def test_nothing_detected(self):
        self.assertEqual(yc.decode_output(synthetic_output([]), self.INFO), [])


class FilenameTests(unittest.TestCase):
    def test_matches_the_powershell_rule_with_the_yolo_prefix(self):
        # lib/thumbnail-filename.ps1: "2_2026-09-29T03-00-46-750Z.jpg" for 2026-09-29T03:00:46.750Z
        self.assertEqual(yc.frame_filename("2026-09-29T03:00:46.750Z"), "yolo_2_2026-09-29T03-00-46-750Z.jpg")

    def test_iso_roundtrip(self):
        ms = utc_ms("2026-10-08T06:39:12.500Z")
        self.assertEqual(yc.iso_from_ms(ms), "2026-10-08T06:39:12.500Z")
        self.assertEqual(yc.ms_from_iso("2026-10-08T06:39:12.500Z"), ms)


class PersonEpisodeTests(unittest.TestCase):
    DAY = "2026-10-08T04:00:00.000Z"  # 12:00 Shanghai

    def marks(self, pattern, start=DAY):
        return yc.build_marks(run(start, pattern), CFG)

    def test_one_isolated_person_frame_is_not_enough(self):
        self.assertEqual(self.marks([[]] * 4 + [[person()]] + [[]] * 40), [])

    def test_two_consecutive_frames_start_an_episode(self):
        (m,) = self.marks([[]] * 4 + [[person()], [person()]] + [[]] * 40)
        self.assertEqual(m.patterns, ("person",))
        self.assertEqual(m.reason, "有人出现")
        self.assertEqual(m.start, yc.iso_from_ms(utc_ms(self.DAY) + 4 * STEP))
        self.assertEqual(m.end, yc.iso_from_ms(utc_ms(self.DAY) + 5 * STEP))

    def test_below_the_person_confidence_never_triggers(self):
        self.assertEqual(self.marks([[person(conf=0.49)]] * 20), [])

    def test_the_instant_is_the_most_confident_frame(self):
        (m,) = self.marks([[person(0.6)], [person(0.95)], [person(0.7)]] + [[]] * 30)
        self.assertEqual(m.instant, yc.iso_from_ms(utc_ms(self.DAY) + STEP))
        self.assertEqual(m.confidence, 0.95)
        self.assertEqual(m.frame_filename, yc.frame_filename(m.instant))
        self.assertEqual(len(m.boxes), 1)

    def test_a_pause_shorter_than_ten_seconds_stays_one_episode(self):
        # 9 s of empty frames (18 at 2 fps) between two bursts
        pattern = [[person()]] * 4 + [[]] * 18 + [[person()]] * 4 + [[]] * 30
        self.assertEqual(len(self.marks(pattern)), 1)

    def test_ten_seconds_without_anyone_ends_the_episode(self):
        # 10.5 s empty (21 frames) -> two separate marks
        pattern = [[person()]] * 4 + [[]] * 21 + [[person()]] * 4 + [[]] * 30
        self.assertEqual(len(self.marks(pattern)), 2)

    def test_a_recording_gap_longer_than_ten_seconds_ends_the_episode(self):
        t0 = utc_ms(self.DAY)
        frames = [Frame(t0 + i * STEP, (person(),)) for i in range(4)]
        frames += [Frame(t0 + 3 * STEP + 12_000 + i * STEP, (person(),)) for i in range(1, 5)]  # no frames at all for 12 s
        self.assertEqual(len(yc.build_marks(frames, CFG)), 2)

    def test_a_short_recording_gap_between_segments_does_not_split(self):
        t0 = utc_ms(self.DAY)
        frames = [Frame(t0 + i * STEP, (person(),)) for i in range(4)]
        frames += [Frame(t0 + 3 * STEP + 2_000 + i * STEP, (person(),)) for i in range(1, 5)]
        self.assertEqual(len(yc.build_marks(frames, CFG)), 1)

    def test_two_person_frames_either_side_of_a_gap_do_not_start_an_episode(self):
        # one person frame, then 5 s of nothing recorded, then one more: never two consecutive
        t0 = utc_ms(self.DAY)
        frames = [Frame(t0, (person(),)), Frame(t0 + 5_000, (person(),)), Frame(t0 + 5_500, ())]
        self.assertEqual(yc.build_marks(frames, CFG), [])

    def test_sixty_seconds_adds_the_linger_pattern_and_minutes_in_the_reason(self):
        (m,) = self.marks([[person()]] * 241 + [[]] * 30)  # 120 s between first and last person frame
        self.assertEqual(m.patterns, ("person", "person_linger"))
        self.assertEqual(m.reason, "有人出现 · 停留约 2 分钟")

    def test_exactly_sixty_seconds_is_linger_and_reads_one_minute(self):
        (m,) = self.marks([[person()]] * 121 + [[]] * 30)
        self.assertEqual(m.patterns, ("person", "person_linger"))
        self.assertEqual(m.reason, "有人出现 · 停留约 1 分钟")

    def test_just_under_sixty_seconds_is_not_linger(self):
        (m,) = self.marks([[person()]] * 119 + [[]] * 30)  # 59 s
        self.assertEqual(m.patterns, ("person",))

    def test_input_order_does_not_matter(self):
        frames = run(self.DAY, [[]] * 3 + [[person()], [person()]] + [[]] * 30)
        self.assertEqual(yc.build_marks(list(reversed(frames)), CFG), yc.build_marks(frames, CFG))


class NightTests(unittest.TestCase):
    def test_overlap_rule_around_the_boundaries(self):
        night = lambda a, b: yc.overlaps_night(utc_ms(a), utc_ms(b), CFG)  # noqa: E731
        # Shanghai = UTC+8: 22:00 SH = 14:00Z, 06:00 SH = 22:00Z (previous day)
        self.assertFalse(night("2026-10-08T04:00:00Z", "2026-10-08T04:30:00Z"))   # 12:00 SH
        self.assertTrue(night("2026-10-07T14:00:00Z", "2026-10-07T14:00:30Z"))    # 22:00 SH
        self.assertFalse(night("2026-10-07T13:59:00Z", "2026-10-07T13:59:30Z"))   # 21:59 SH
        self.assertTrue(night("2026-10-07T21:55:00Z", "2026-10-07T21:58:00Z"))    # 05:55 SH
        self.assertFalse(night("2026-10-07T22:00:00Z", "2026-10-07T22:10:00Z"))   # 06:00 SH exactly
        self.assertTrue(night("2026-10-07T21:59:00Z", "2026-10-07T22:03:00Z"))    # straddles 06:00
        self.assertTrue(night("2026-10-07T15:59:00Z", "2026-10-07T16:01:00Z"))    # across midnight SH

    def test_a_night_episode_is_labelled_and_reasoned(self):
        (m,) = yc.build_marks(run("2026-10-07T21:55:00.000Z", [[person()]] * 10 + [[]] * 30), CFG)
        self.assertEqual(m.patterns, ("person", "person_night"))
        self.assertEqual(m.reason, "夜间有人")

    def test_night_and_linger_combine(self):
        (m,) = yc.build_marks(run("2026-10-07T16:00:00.000Z", [[person()]] * 400 + [[]] * 30), CFG)  # 00:00 SH, ~200 s
        self.assertEqual(m.patterns, ("person", "person_linger", "person_night"))
        self.assertEqual(m.reason, "夜间有人 · 停留约 3 分钟")

    def test_an_episode_that_runs_into_the_morning_counts_as_night(self):
        (m,) = yc.build_marks(run("2026-10-07T21:59:30.000Z", [[person()]] * 8 + [[]] * 30), CFG)  # 05:59:30 -> 06:00:30 SH
        self.assertIn("person_night", m.patterns)


class VehiclesAreIgnoredTests(unittest.TestCase):
    """The parked car and motorcycle are always in the yard: no vehicle is ever a mark."""
    T0 = "2026-10-08T04:00:00.000Z"

    def test_a_vehicle_of_any_class_never_makes_a_mark(self):
        for cls in (1, 2, 3, 5, 7):
            frames = run(self.T0, [[car(cls=cls)]] * 40 + [[]] * 30)
            self.assertEqual(yc.build_marks(frames, CFG), [], cls)

    def test_a_car_driving_in_is_not_a_mark(self):
        self.assertEqual(yc.build_marks(run(self.T0, [[]] * 10 + [[car()]] * 6 + [[]] * 30), CFG), [])

    def test_only_the_person_is_marked_when_both_are_there(self):
        frames = run(self.T0, [[person(), car(), car(cls=3, box=(0.6, 0.5, 0.7, 0.8))]] * 6 + [[]] * 30)
        (m,) = yc.build_marks(frames, CFG)
        self.assertEqual(m.patterns, ("person",))
        self.assertEqual([cls for cls, _ in m.boxes], [yc.PERSON])

    def test_only_person_is_kept_by_the_decoder_class_filter(self):
        self.assertEqual(yc.KEPT_CLASSES, frozenset({yc.PERSON}))


class PeakRuleTests(unittest.TestCase):
    T0 = "2026-10-08T04:00:00.000Z"

    def test_an_episode_whose_best_conf_stays_below_the_peak_is_not_a_mark(self):
        frames = run(self.T0, [[person(conf=0.55)]] * 6 + [[]] * 30)   # starts (>= 0.5, 2 frames) but never reaches 0.6
        self.assertEqual(yc.build_marks(frames, CFG), [])
        self.assertEqual(len(yc.build_marks(frames, MarkConfig(peak_conf=0.0))), 1)  # rule off

    def test_one_frame_at_the_peak_is_enough_when_the_start_rule_is_met(self):
        frames = run(self.T0, [[person(conf=0.52)], [person(conf=0.52)], [person(conf=0.61)], [person(conf=0.52)]] + [[]] * 30)
        (m,) = yc.build_marks(frames, CFG)
        self.assertEqual(m.confidence, 0.61)

    def test_the_peak_alone_never_starts_an_episode(self):
        frames = run(self.T0, [[], [person(conf=0.95)], [], [person(conf=0.95)], []] + [[]] * 30)
        self.assertEqual(yc.build_marks(frames, CFG), [])

    def test_the_peak_boundary_is_inclusive(self):
        frames = run(self.T0, [[person(conf=0.6)]] * 4 + [[]] * 30)
        self.assertEqual(len(yc.build_marks(frames, CFG)), 1)


class DayAttributionTests(unittest.TestCase):
    def test_a_mark_belongs_to_the_shanghai_day_it_starts_in(self):
        # 23:59:50 SH on the 7th = 15:59:50Z; runs 20 s over midnight
        frames = run("2026-10-07T15:59:50.000Z", [[person()]] * 40 + [[]] * 30)
        self.assertEqual(len(yc.marks_for_day(frames, "2026-10-07", CFG)), 1)
        self.assertEqual(yc.marks_for_day(frames, "2026-10-08", CFG), [])

    def test_the_whole_midnight_episode_is_kept_whole(self):
        frames = run("2026-10-07T15:59:50.000Z", [[person()]] * 40 + [[]] * 30)
        (m,) = yc.marks_for_day(frames, "2026-10-07", CFG)
        self.assertEqual(m.end, yc.iso_from_ms(yc.ms_from_iso("2026-10-07T15:59:50.000Z") + 39 * STEP))

    def test_shanghai_day_bounds(self):
        self.assertEqual(yc.shanghai_day_bounds_ms("2026-10-08"), (utc_ms("2026-10-07T16:00:00Z"), utc_ms("2026-10-08T16:00:00Z")))
        self.assertEqual(yc.shanghai_day(utc_ms("2026-10-07T16:00:00Z")), "2026-10-08")


class SignatureTests(unittest.TestCase):
    def test_same_marks_same_signature_regardless_of_order(self):
        frames = run("2026-10-08T04:00:00.000Z", [[person()]] * 6 + [[]] * 30 + [[person()]] * 6 + [[]] * 30)
        marks = yc.build_marks(frames, CFG)
        self.assertEqual(yc.signature(marks), yc.signature(list(reversed(marks))))
        self.assertEqual(yc.signature(marks), yc.signature(yc.build_marks(frames, CFG)))

    def test_changing_a_mark_changes_the_signature(self):
        base = yc.build_marks(run("2026-10-08T04:00:00.000Z", [[person()]] * 6 + [[]] * 30), CFG)
        longer = yc.build_marks(run("2026-10-08T04:00:00.000Z", [[person()]] * 7 + [[]] * 30), CFG)
        self.assertNotEqual(yc.signature(base), yc.signature(longer))
        self.assertNotEqual(yc.signature(base), yc.signature([]))


if __name__ == "__main__":
    unittest.main()
