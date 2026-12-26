"""Pure pieces of the camera YOLO marker (docs/plans/PLAN_CAM_YOLO.md §4).

Nothing in here touches a file, a process, the network or a clock: frames come
in as arrays, detections as plain tuples, and `build_marks` turns a time-ordered
list of sampled frames into marks. That is what makes every rule testable with
constructed inputs, and what lets the thresholds be changed later by recomputing
from stored samples instead of re-running the model.

Only numpy is required; Pillow is imported lazily by `letterbox` when a frame
has to be resized (the pipeline already scales frames to 640 wide with ffmpeg,
so in production the letterbox only pads).

Privacy rule (plan §1.2): COCO classes only. Nothing here recognises a face or
an identity, and nothing keeps a crop of anyone.
"""
from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone
from typing import Iterable, Sequence

import numpy as np

INPUT_SIZE = 640
PAD_VALUE = 114

# COCO class id kept. Vehicles are out of scope (the parked car and motorcycle
# are always in the yard), so a car or motorcycle is never a mark.
PERSON = 0
KEPT_CLASSES = frozenset({PERSON})

Box = tuple[float, float, float, float]  # x1, y1, x2, y2, normalised to 0..1 of the frame


# --------------------------------------------------------------------------
# Pre- and post-processing of the model (numpy equivalents of ultralytics')
# --------------------------------------------------------------------------

@dataclass(frozen=True)
class LetterboxInfo:
    ratio: float
    pad_left: int
    pad_top: int
    width: int   # original frame size
    height: int


def letterbox(frame_rgb: np.ndarray, size: int = INPUT_SIZE, canvas: tuple[int, int] | None = None) -> tuple[np.ndarray, LetterboxInfo]:
    """HxWx3 uint8 RGB -> (1,3,H,W) float32 in 0..1 plus how to undo it.

    Same geometry as ultralytics' LetterBox(auto=False, center=True): scale to
    fit, centre, pad with 114. The canvas is `size` x `size`, or an explicit
    (height, width) for a model exported with a rectangular input (384x640 wastes
    far less on a 16:9 frame). A frame already as wide as the canvas (the
    pipeline's 640x360) is only padded, not resampled.
    """
    if frame_rgb.ndim != 3 or frame_rgb.shape[2] != 3:
        raise ValueError("expected an HxWx3 RGB frame")
    canvas_h, canvas_w = canvas if canvas is not None else (size, size)
    height, width = frame_rgb.shape[:2]
    ratio = min(canvas_h / height, canvas_w / width)
    new_w, new_h = round(width * ratio), round(height * ratio)
    pad_w, pad_h = (canvas_w - new_w) / 2, (canvas_h - new_h) / 2
    if (new_w, new_h) != (width, height):
        from PIL import Image  # lazy: production frames arrive already scaled

        frame_rgb = np.asarray(Image.fromarray(frame_rgb).resize((new_w, new_h), Image.BILINEAR))
    top, left = round(pad_h - 0.1), round(pad_w - 0.1)
    canvas_pixels = np.full((canvas_h, canvas_w, 3), PAD_VALUE, dtype=np.uint8)
    canvas_pixels[top:top + new_h, left:left + new_w] = frame_rgb
    tensor = np.ascontiguousarray(canvas_pixels.transpose(2, 0, 1)[None]).astype(np.float32) / 255.0
    return tensor, LetterboxInfo(ratio=ratio, pad_left=left, pad_top=top, width=width, height=height)


def iou(a: Box, b: Box) -> float:
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


def nms(boxes: np.ndarray, scores: np.ndarray, iou_threshold: float) -> list[int]:
    """Greedy NMS over (n,4) xyxy boxes; returns kept indices, best score first."""
    order = np.argsort(-scores, kind="stable")
    keep: list[int] = []
    while order.size:
        i = int(order[0])
        keep.append(i)
        if order.size == 1:
            break
        rest = order[1:]
        x1 = np.maximum(boxes[i, 0], boxes[rest, 0])
        y1 = np.maximum(boxes[i, 1], boxes[rest, 1])
        x2 = np.minimum(boxes[i, 2], boxes[rest, 2])
        y2 = np.minimum(boxes[i, 3], boxes[rest, 3])
        inter = np.clip(x2 - x1, 0, None) * np.clip(y2 - y1, 0, None)
        area_i = (boxes[i, 2] - boxes[i, 0]) * (boxes[i, 3] - boxes[i, 1])
        area_r = (boxes[rest, 2] - boxes[rest, 0]) * (boxes[rest, 3] - boxes[rest, 1])
        overlap = inter / np.maximum(area_i + area_r - inter, 1e-9)
        order = rest[overlap <= iou_threshold]
    return keep


@dataclass(frozen=True)
class Detection:
    cls: int
    conf: float
    box: Box  # normalised xyxy


def decode_output(
    output: np.ndarray,
    info: LetterboxInfo,
    conf_threshold: float = 0.30,
    iou_threshold: float = 0.70,
    classes: Iterable[int] | None = None,
    max_det: int = 300,
) -> list[Detection]:
    """YOLO11 raw output (1, 4+nc, 8400) -> detections in normalised frame coordinates.

    Rows 0-3 are centre-x, centre-y, width, height in letterboxed pixels; the
    rest are per-class scores (no objectness). Each candidate takes its best
    class (ultralytics' single-label default), then NMS runs per class.
    `classes=None` keeps every class.
    """
    predictions = np.asarray(output)
    if predictions.ndim == 3:
        predictions = predictions[0]
    predictions = predictions.T  # (anchors, 4+nc)
    scores_all = predictions[:, 4:]
    best_class = scores_all.argmax(axis=1)
    best_score = scores_all[np.arange(scores_all.shape[0]), best_class]
    keep = best_score >= conf_threshold
    if classes is not None:
        wanted = np.zeros(scores_all.shape[1], dtype=bool)
        for cls in classes:
            wanted[cls] = True
        keep &= wanted[best_class]
    if not keep.any():
        return []
    candidates = predictions[keep]
    cls_ids = best_class[keep]
    confs = best_score[keep]
    cx, cy, w, h = candidates[:, 0], candidates[:, 1], candidates[:, 2], candidates[:, 3]
    xyxy = np.stack([cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2], axis=1)

    # Per-class NMS: offset each class far apart so one NMS pass cannot merge classes.
    offset = cls_ids[:, None].astype(np.float32) * 10_000.0
    kept = nms(xyxy + offset, confs, iou_threshold)[:max_det]

    detections: list[Detection] = []
    for index in kept:
        x1, y1, x2, y2 = xyxy[index]
        x1 = (x1 - info.pad_left) / info.ratio
        x2 = (x2 - info.pad_left) / info.ratio
        y1 = (y1 - info.pad_top) / info.ratio
        y2 = (y2 - info.pad_top) / info.ratio
        box = (
            float(np.clip(x1 / info.width, 0.0, 1.0)),
            float(np.clip(y1 / info.height, 0.0, 1.0)),
            float(np.clip(x2 / info.width, 0.0, 1.0)),
            float(np.clip(y2 / info.height, 0.0, 1.0)),
        )
        detections.append(Detection(cls=int(cls_ids[index]), conf=float(confs[index]), box=box))
    return detections


# --------------------------------------------------------------------------
# Marks (plan §4.3)
# --------------------------------------------------------------------------

@dataclass(frozen=True)
class MarkConfig:
    person_conf: float = 0.5
    peak_conf: float = 0.6            # an episode becomes a mark only if its best person conf reaches this (0 = off); Phase 0b: loses no true-person clip, removes the black-cat false mark at 640
    start_frames: int = 2             # consecutive person frames that start an episode
    pair_max_gap_s: float = 3.0       # two frames further apart than this are not "consecutive"
    end_gap_s: float = 10.0           # no person for this long (or no recording) ends an episode
    linger_s: float = 60.0
    night_start_hour: int = 22        # Shanghai local time, [22:00, 06:00)
    night_end_hour: int = 6
    day_lead_s: float = 600.0         # extra samples read before a day (plan §4.3.5)
    day_tail_s: float = 3600.0


@dataclass(frozen=True)
class Frame:
    t_ms: int                         # UTC epoch milliseconds
    detections: tuple[Detection, ...] = ()


@dataclass(frozen=True)
class Mark:
    start: str                        # ISO-8601 UTC, millisecond precision, 'Z'
    end: str
    instant: str
    patterns: tuple[str, ...]
    reason: str
    confidence: float
    frame_filename: str
    boxes: tuple[tuple[int, Box], ...] = field(default=())  # (class, box) at `instant`, for drawing


SHANGHAI = timezone(timedelta(hours=8))


def iso_from_ms(t_ms: int) -> str:
    return datetime.fromtimestamp(t_ms / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def ms_from_iso(iso: str) -> int:
    return int(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000)


def frame_filename(iso_instant: str, object_id: int = 2) -> str:
    """`yolo_<object>_<iso with ':' and '.' -> '-'>.jpg`, the rule of lib/thumbnail-filename.ps1 plus the yolo_ prefix."""
    return "yolo_" + f"{object_id}_" + iso_instant.replace(":", "-").replace(".", "-") + ".jpg"


def shanghai_day(t_ms: int) -> str:
    return datetime.fromtimestamp(t_ms / 1000, tz=SHANGHAI).strftime("%Y-%m-%d")


def shanghai_day_bounds_ms(day: str) -> tuple[int, int]:
    start = datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=SHANGHAI)
    return int(start.timestamp() * 1000), int((start + timedelta(days=1)).timestamp() * 1000)


def overlaps_night(start_ms: int, end_ms: int, config: MarkConfig) -> bool:
    """Whether [start, end] touches Shanghai [night_start_hour, night_end_hour), across midnight."""
    first_day = datetime.fromtimestamp(start_ms / 1000, tz=SHANGHAI).replace(hour=0, minute=0, second=0, microsecond=0)
    last_day = datetime.fromtimestamp(end_ms / 1000, tz=SHANGHAI).replace(hour=0, minute=0, second=0, microsecond=0)
    day = first_day - timedelta(days=1)
    while day <= last_day:
        # the night that begins on `day` at night_start_hour and ends the next morning
        night_from = day.replace(hour=config.night_start_hour)
        night_to = (day + timedelta(days=1)).replace(hour=config.night_end_hour)
        if start_ms < night_to.timestamp() * 1000 and end_ms >= night_from.timestamp() * 1000:
            return True
        day += timedelta(days=1)
    return False


def _episodes(times: Sequence[int], pair_ok: Sequence[bool], config: MarkConfig) -> list[tuple[int, int]]:
    """Index ranges [first, last] into the `times` of trigger frames.

    `pair_ok[i]` says trigger frame i directly follows frame i-1 of the full
    sample sequence (no frame without a trigger and no recording gap between).
    An episode starts on `start_frames` such consecutive trigger frames; later
    trigger frames extend it while they come within `end_gap_s` of the last one.
    """
    episodes: list[tuple[int, int]] = []
    open_first: int | None = None
    last = -1
    run_start = 0
    for i, t in enumerate(times):
        if open_first is not None and t - times[last] > config.end_gap_s * 1000:
            episodes.append((open_first, last))
            open_first = None
        if i == 0 or not pair_ok[i]:
            run_start = i
        if open_first is None and i - run_start + 1 >= config.start_frames:
            open_first = run_start
        last = i
    if open_first is not None:
        episodes.append((open_first, last))
    return episodes


def _marks_for(
    frames: Sequence[Frame],
    triggers: Sequence[tuple[int, Detection]],   # per frame index: best triggering detection
    config: MarkConfig,
) -> list[Mark]:
    if not triggers:
        return []
    indices = [i for i, _ in triggers]
    times = [frames[i].t_ms for i in indices]
    pair_ok = [k > 0 and indices[k] == indices[k - 1] + 1 and times[k] - times[k - 1] <= config.pair_max_gap_s * 1000 for k in range(len(indices))]
    marks: list[Mark] = []
    for first, last in _episodes(times, pair_ok, config):
        span = triggers[first:last + 1]
        start_ms, end_ms = times[first], times[last]
        best_index, best = max(span, key=lambda item: item[1].conf)
        if best.conf < config.peak_conf:
            continue
        instant = iso_from_ms(frames[best_index].t_ms)
        duration_s = (end_ms - start_ms) / 1000
        patterns = ["person"]
        night = overlaps_night(start_ms, end_ms, config)
        if duration_s >= config.linger_s:
            patterns.append("person_linger")
        if night:
            patterns.append("person_night")
        reason = "夜间有人" if night else "有人出现"
        if "person_linger" in patterns:
            reason += f" · 停留约 {max(1, round(duration_s / 60))} 分钟"
        boxes = tuple((d.cls, d.box) for d in frames[best_index].detections if d.cls == PERSON and d.conf >= config.person_conf)
        marks.append(Mark(
            start=iso_from_ms(start_ms),
            end=iso_from_ms(end_ms),
            instant=instant,
            patterns=tuple(patterns),
            reason=reason,
            confidence=round(best.conf, 4),
            frame_filename=frame_filename(instant),
            boxes=boxes,
        ))
    return marks


def build_marks(frames: Sequence[Frame], config: MarkConfig = MarkConfig()) -> list[Mark]:
    """Time-ordered sampled frames -> marks, sorted by start.

    One mark per person episode (labels person / person_linger / person_night).
    Frames with no detection must still be present: an empty frame is how
    "nobody there" differs from "no recording".
    """
    ordered = sorted(frames, key=lambda frame: frame.t_ms)
    person_triggers: list[tuple[int, Detection]] = []
    for index, frame in enumerate(ordered):
        people = [d for d in frame.detections if d.cls == PERSON and d.conf >= config.person_conf]
        if people:
            person_triggers.append((index, max(people, key=lambda d: d.conf)))

    marks = _marks_for(ordered, person_triggers, config)
    return sorted(marks, key=lambda mark: (mark.start, mark.patterns))


def marks_for_day(frames: Sequence[Frame], day: str, config: MarkConfig = MarkConfig()) -> list[Mark]:
    """The marks that belong to Shanghai day `day` (plan §4.3.5): computed from
    [day 00:00 - lead, day+1 00:00 + tail] so a midnight-crossing episode is
    whole, then only those starting inside the day are kept."""
    start_ms, end_ms = shanghai_day_bounds_ms(day)
    window = [f for f in frames if start_ms - int(config.day_lead_s * 1000) <= f.t_ms < end_ms + int(config.day_tail_s * 1000)]
    return [m for m in build_marks(window, config) if start_ms <= ms_from_iso(m.start) < end_ms]


def signature(marks: Sequence[Mark]) -> str:
    """Stable content hash of a day's marks, so an unchanged day is not re-sent."""
    import hashlib
    import json

    payload = [
        [m.start, m.end, m.instant, list(m.patterns), m.reason, m.confidence, m.frame_filename]
        for m in sorted(marks, key=lambda mark: (mark.start, mark.patterns))
    ]
    return hashlib.sha256(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()
