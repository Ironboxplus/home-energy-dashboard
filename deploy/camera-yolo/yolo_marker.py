"""Camera YOLO marker (docs/plans/PLAN_CAM_YOLO.md §3.2, §4).

Finds finished NVR segments (Agent DVR fileDB.db3, read-only, newest first),
decodes them at 2 fps with NVDEC to 1280x720, runs YOLO11n (736x1280 rect) on the
GPU through DirectML, stores every sampled frame and its person detections in a
local samples.db, turns that into marks with yolo_core.build_marks, saves a 1080P
mark frame per mark and replaces the affected days on the dashboard.

Decisions that are easy to miss:
  * DirectML or nothing: startup exits non-zero unless the session's first
    provider is DmlExecutionProvider. There is no silent CPU fallback.
  * A segment may begin mid-GOP (the first ~1-2 s cannot be decoded and come out
    green with NVDEC / grey on the CPU). The decode starts at the first keyframe.
  * go2rtc's GPU-contention push (forwarded by the narrator to 127.0.0.1:<port>)
    pauses the pipeline after the current frame: ffmpeg is stopped, inference
    stops, and everything waits on an Event until the all-clear. No polling.
  * If the pipeline falls below --min-realtime it switches to --fallback-fps and
    logs it; it switches back once it clearly has the headroom.
  * Marks are always recomputed from samples.db, never accumulated, so a failed
    PUT is simply a day that is still dirty and is retried with backoff.
  * The catch-up of old recordings (the backlog) is paced to --backlog-max-realtime x
    real time so it cannot starve the live stream; segments that closed within
    --head-minutes (the live head) always run at full speed. The pacing wait sits on
    the stop Event and is cut short by discovery, so stop and a new head segment
    both get through at once.
  * A small status heartbeat (state, mode, backlog progress, speed) goes to the
    dashboard on every state change and at least every --status-interval seconds, with
    the same ingest token as the mark PUT.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import signal
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import yolo_core as yc  # noqa: E402

RULES_VERSION = "rules-v1"
DECODE_W, DECODE_H = 1280, 720
CANVAS = (736, 1280)
MARK_W, MARK_H = 1920, 1080
RAW_CONF = 0.30
MARK_COLOUR = (255, 214, 0)
BELOW_NORMAL = 0x00004000 if os.name == "nt" else 0


def log(message: str) -> None:
    print(f"{datetime.now().strftime('%H:%M:%S')} {message}", file=sys.stderr, flush=True)


# --------------------------------------------------------------------------
# Pure helpers
# --------------------------------------------------------------------------

def require_dml(providers) -> None:
    """Exit non-zero (never fall back to the CPU) unless DirectML is the first provider."""
    if not providers or providers[0] != "DmlExecutionProvider":
        print(f"FATAL: DmlExecutionProvider is not the first provider (got {list(providers)}); refusing to run on the CPU", file=sys.stderr)
        raise SystemExit(2)


def decode_command(ffmpeg: str, path: str, mode: str, fps: float, start_s: float, width: int = DECODE_W, height: int = DECODE_H, frames: int = 0) -> list[str]:
    """The ffmpeg command line for raw rgb24 frames at `fps`, `width`x`height`, from `start_s`.

    mode 'cuda': NVDEC decode, scale_cuda on the GPU, only the small frame is downloaded.
    mode 'cpu': software decode and scale (explicit opt-in or the one-shot retry).
    """
    head = [ffmpeg, "-v", "error", "-nostdin"]
    if mode == "cuda":
        head += ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"]
    else:
        head += ["-threads", "2"]
    if start_s > 0:
        head += ["-ss", f"{start_s:.3f}"]
    head += ["-i", path]
    if mode == "cuda":
        graph = f"fps={fps:g},scale_cuda={width}:{height},hwdownload,format=nv12,format=rgb24"
    else:
        graph = f"fps={fps:g},scale={width}:{height}"
    tail = ["-frames:v", str(frames)] if frames else []
    return head + ["-vf", graph] + tail + ["-f", "rawvideo", "-pix_fmt", "rgb24", "-"]


def first_clean_start(ffprobe: str, path: str) -> float:
    """Presentation time (s) of the first keyframe: everything before it lacks its
    reference frames and decodes to garbage. 0.0 when the file opens on a keyframe
    or the probe says nothing."""
    try:
        out = subprocess.run([ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0",
                              "-read_intervals", "%+10", path], capture_output=True, text=True, timeout=60, creationflags=BELOW_NORMAL).stdout
    except (OSError, subprocess.SubprocessError):
        return 0.0
    for line in out.splitlines():
        pts, _, flags = line.partition(",")
        if "K" in flags:
            try:
                value = float(pts)
            except ValueError:
                return 0.0
            return 0.0 if value < 0.05 else value
    return 0.0


def frame_time_ms(segment_start_ms: int, start_s: float, index: int, fps: float) -> int:
    return segment_start_ms + int(round((start_s + index / fps) * 1000))


def days_affected(start_ms: int, end_ms: int, config: yc.MarkConfig) -> list[str]:
    """Shanghai days whose mark window [00:00 - lead, next 00:00 + tail] touches [start, end]."""
    first = datetime.fromtimestamp(start_ms / 1000, tz=yc.SHANGHAI)
    days = []
    for offset in (-1, 0, 1):
        label = (first + timedelta(days=offset)).strftime("%Y-%m-%d")
        day_start, day_end = yc.shanghai_day_bounds_ms(label)
        if end_ms >= day_start - int(config.day_lead_s * 1000) and start_ms < day_end + int(config.day_tail_s * 1000):
            days.append(label)
    return days


def model_version(model_path: str) -> str:
    digest = hashlib.sha256()
    with open(model_path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return f"yolo11n-onnx-{digest.hexdigest()[:8]}+{RULES_VERSION}"


def day_body(day: str, marks, version: str, object_id: int) -> dict:
    day_start, day_end = yc.shanghai_day_bounds_ms(day)
    return {
        "object_id": object_id,
        "day_start": yc.iso_from_ms(day_start),
        "day_end": yc.iso_from_ms(day_end),
        "model_version": version,
        "marks": [
            {"start": m.start, "end": m.end, "instant": m.instant, "patterns": list(m.patterns), "reason": m.reason,
             "confidence": m.confidence, "frame_filename": m.frame_filename}
            for m in marks
        ],
    }


def day_complete(open_segments: int, last_discover_ms: int | None, newest_start_ms: int | None, day_end_ms: int,
                 config: yc.MarkConfig) -> bool:
    """Whether a day's marks will not change any more (what the narrator's roll-up waits for).

    The marks of a day read the samples of [00:00 - day_lead_s, next 00:00 + day_tail_s). They are final when
    (1) every segment that could touch that window is in the store, and (2) none of those is still `pending`
    (to sample) or `waiting` (being written). `failed` segments (three attempts used) are a permanent gap and
    do not hold the day back.
    (1) is known in either of two ways. A discovery began after the window closed (`last_discover_ms`, kept by
    this marker). Or a segment that starts after the window is in the store (`newest_start_ms`): discovery
    reads recording ids in increasing order, so every segment created before it was seen already. The second
    needs nothing from the running marker, which is how a backfill can judge past days."""
    if open_segments:
        return False
    window_end = day_end_ms + int(config.day_tail_s * 1000)
    return (last_discover_ms is not None and last_discover_ms >= window_end) or         (newest_start_ms is not None and newest_start_ms >= window_end)


def marks_file_body(day: str, signature: str, marks, complete: bool, failed_segments: int, empty_segments: int = 0) -> dict:
    """The local file the narrator reads: field names as in camera_detection_mark (patterns a JSON string),
    so daily_facts.person_marks_from_export takes `marks` as they are."""
    return {
        "day": day, "signature": signature, "complete": complete, "failed_segments": failed_segments,
        "empty_segments": empty_segments,
        "marks": [{"start": m.start, "end": m.end, "instant": m.instant, "patterns": json.dumps(list(m.patterns)),
                   "reason": m.reason, "confidence": m.confidence, "frame_filename": m.frame_filename} for m in marks],
    }


def write_marks_file(marks_dir: str, body: dict) -> bool:
    """Atomic (.tmp, then os.replace); an identical file is left alone. Whether it wrote."""
    os.makedirs(marks_dir, exist_ok=True)
    path = os.path.join(marks_dir, f"marks-{body['day']}.json")
    text = json.dumps(body, ensure_ascii=False, sort_keys=True)
    try:
        with open(path, encoding="utf-8") as handle:
            if handle.read() == text:
                return False
    except FileNotFoundError:
        pass
    temporary = path + ".tmp"
    with open(temporary, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
    os.replace(temporary, path)
    return True


class Governor:
    """Drops to a lower fps when the pipeline cannot keep `min_realtime` x real time, and
    goes back once the headroom is clearly there. Pure bookkeeping, no clocks."""

    def __init__(self, fps: float, fallback_fps: float, min_realtime: float, window: int = 3, recover_after: int = 10, recover_margin: float = 1.5):
        self.base_fps = fps
        self.fallback_fps = fallback_fps
        self.min_realtime = min_realtime
        self.window = window
        self.recover_after = recover_after
        self.recover_margin = recover_margin
        self.fps = fps
        self._ratios: list[float] = []
        self._good = 0

    @property
    def degraded(self) -> bool:
        return self.fps != self.base_fps

    def record(self, video_s: float, wall_s: float) -> str | None:
        """Feed one finished segment; returns a log line when the fps changed."""
        if wall_s <= 0 or video_s <= 0 or self.fallback_fps <= 0 or self.fallback_fps >= self.base_fps:
            return None
        ratio = video_s / wall_s
        if not self.degraded:
            self._ratios = (self._ratios + [ratio])[-self.window:]
            if len(self._ratios) == self.window and sum(self._ratios) / self.window < self.min_realtime:
                self.fps = self.fallback_fps
                self._ratios, self._good = [], 0
                return f"throughput {ratio:.2f}x < {self.min_realtime:g}x real time: sampling falls back to {self.fallback_fps:g} fps"
            return None
        # degraded: estimate what the base fps would do (cost is per frame)
        projected = ratio * self.fallback_fps / self.base_fps
        self._good = self._good + 1 if projected >= self.min_realtime * self.recover_margin else 0
        if self._good >= self.recover_after:
            self.fps = self.base_fps
            self._ratios, self._good = [], 0
            return f"throughput recovered ({projected:.2f}x projected at {self.base_fps:g} fps): sampling back to {self.base_fps:g} fps"
        return None


def pace_wait_s(video_s: float, wall_s: float, max_realtime: float) -> float:
    """Seconds still to wait after a segment of `video_s` took `wall_s` of work so the
    rate does not exceed `max_realtime` x real time (0 = pacing off)."""
    if max_realtime <= 0 or video_s <= 0:
        return 0.0
    return max(0.0, video_s / max_realtime - max(0.0, wall_s))


class Pacer:
    """Pure bookkeeping for the backlog throttle; the waiting itself is done by the caller
    on an Event. A segment is `head` when it closed at most `head_minutes` ago; only
    backlog segments are ever held back."""

    def __init__(self, max_realtime: float, head_minutes: float):
        self.max_realtime = max_realtime
        self.head_minutes = head_minutes
        self.not_before = 0.0          # time.monotonic() value before which the next backlog segment must not start

    def is_head(self, end_ms: int, now_ms: int) -> bool:
        return now_ms - end_ms <= self.head_minutes * 60_000

    def finished(self, end_ms: int, video_s: float, wall_s: float, now_ms: int, now_mono: float) -> float:
        """Record a finished segment; returns the pause now owed (0 for head segments)."""
        if self.is_head(end_ms, now_ms):
            return 0.0
        owed = pace_wait_s(video_s, wall_s, self.max_realtime)
        self.not_before = now_mono + owed
        return owed

    def remaining_s(self, end_ms: int, now_ms: int, now_mono: float) -> float:
        """How long the next segment must still wait: 0 for the head, when pacing is off, or when the debt is paid."""
        if self.max_realtime <= 0 or self.is_head(end_ms, now_ms):
            return 0.0
        return max(0.0, self.not_before - now_mono)

    @staticmethod
    def slice_s(remaining: float, since_discover: float, poll_seconds: float) -> float:
        """One wait slice: never past the debt, never past the next discovery (a new head segment
        can only appear there), never a busy spin."""
        return max(0.05, min(remaining, poll_seconds - since_discover))


def mean_realtime(samples: list[float]) -> float | None:
    return round(sum(samples) / len(samples), 2) if samples else None


PAUSED_REASON = "直播优先"


def build_status(object_id: int, now_ms: int, contended: bool, busy: bool, mode: str, oldest_ms: int | None, remaining: int, fps: float, speeds: list[float]) -> dict:
    """The heartbeat body (dashboard contract cameraDetectionStatusSchema). Small by construction:
    no paths, no tokens, no host names."""
    return {
        "object_id": object_id,
        "updated_at": yc.iso_from_ms(now_ms),
        "state": "paused" if contended else "running" if busy else "idle",
        "paused_reason": PAUSED_REASON if contended else None,
        "mode": mode,
        "backlog": {"oldest_instant": yc.iso_from_ms(oldest_ms) if oldest_ms is not None else None, "remaining": int(remaining)},
        "fps": fps,
        "realtime_x": mean_realtime(speeds),
    }


def post_status(opener, base_url: str, token: str, snapshot: dict) -> bool:
    request = urllib.request.Request(
        base_url.rstrip("/") + "/api/v1/camera/detections/status", data=json.dumps(snapshot).encode("utf-8"), method="PUT",
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}", "User-Agent": "HomeEnergyCameraYolo/1.0"})
    try:
        with opener.open(request, timeout=10) as response:
            return 200 <= response.status < 300
    except (urllib.error.HTTPError, urllib.error.URLError, OSError):
        return False


# --------------------------------------------------------------------------
# samples.db
# --------------------------------------------------------------------------

class Store:
    def __init__(self, path: str):
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self.lock = threading.RLock()
        self.db = sqlite3.connect(path, timeout=10, check_same_thread=False)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=NORMAL")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS segments (
                source_id INTEGER PRIMARY KEY, event_start TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
                filename TEXT NOT NULL, size_bytes INTEGER NOT NULL, status TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0, retry_at_ms INTEGER NOT NULL DEFAULT 0, fps REAL, frames INTEGER);
            CREATE INDEX IF NOT EXISTS segments_pending ON segments(status, start_ms DESC);
            CREATE INDEX IF NOT EXISTS segments_time ON segments(start_ms);
            CREATE TABLE IF NOT EXISTS frames (t_ms INTEGER PRIMARY KEY, source_id INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS frames_source ON frames(source_id);
            CREATE TABLE IF NOT EXISTS dets (t_ms INTEGER NOT NULL, cls INTEGER NOT NULL, conf REAL NOT NULL, x1 REAL, y1 REAL, x2 REAL, y2 REAL);
            CREATE INDEX IF NOT EXISTS dets_time ON dets(t_ms);
            CREATE TABLE IF NOT EXISTS days (
                day TEXT PRIMARY KEY, dirty INTEGER NOT NULL DEFAULT 0, signature TEXT, last_put_ms INTEGER NOT NULL DEFAULT 0,
                fail_count INTEGER NOT NULL DEFAULT 0, next_try_ms INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        """)

    def meta(self, key, default=None):
        with self.lock:
            row = self.db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
            return row[0] if row else default

    def set_meta(self, key, value):
        with self.lock, self.db:
            self.db.execute("INSERT OR REPLACE INTO meta VALUES (?,?)", (key, str(value)))

    def waiting_ids(self) -> list[int]:
        with self.lock:
            return [r[0] for r in self.db.execute("SELECT source_id FROM segments WHERE status='waiting'")]

    def upsert_segments(self, rows: list[dict]) -> None:
        with self.lock, self.db:
            for row in rows:
                start_ms = yc.ms_from_iso(row["event_start"])
                end_ms = yc.ms_from_iso(row["event_end"])
                size = row.get("size_bytes") or 0
                wanted = "pending" if size > 0 else "waiting"
                self.db.execute(
                    """INSERT INTO segments(source_id,event_start,start_ms,end_ms,filename,size_bytes,status) VALUES (?,?,?,?,?,?,?)
                       ON CONFLICT(source_id) DO UPDATE SET event_start=excluded.event_start,start_ms=excluded.start_ms,end_ms=excluded.end_ms,
                         filename=excluded.filename,size_bytes=excluded.size_bytes,
                         status=CASE WHEN segments.status='waiting' AND excluded.status='pending' THEN 'pending' ELSE segments.status END""",
                    (row["source_id"], row["event_start"], start_ms, end_ms, row["filename"], size, wanted))

    def next_pending(self, now_ms: int) -> dict | None:
        with self.lock:
            row = self.db.execute("SELECT source_id,event_start,start_ms,end_ms,filename,attempts FROM segments WHERE status='pending' AND retry_at_ms<=? "
                                  "ORDER BY start_ms DESC LIMIT 1", (now_ms,)).fetchone()
        if not row:
            return None
        return dict(zip(("source_id", "event_start", "start_ms", "end_ms", "filename", "attempts"), row))

    def next_retry_ms(self) -> int | None:
        with self.lock:
            row = self.db.execute("SELECT min(retry_at_ms) FROM segments WHERE status='pending' AND retry_at_ms>0").fetchone()
        return row[0] if row and row[0] else None

    def oldest_done_ms(self) -> int | None:
        """The catch-up frontier: the oldest segment start processed so far (it works newest first)."""
        with self.lock:
            row = self.db.execute("SELECT min(start_ms) FROM segments WHERE status='done'").fetchone()
        return row[0] if row and row[0] is not None else None

    def counts(self) -> dict:
        with self.lock:
            return dict(self.db.execute("SELECT status, count(*) FROM segments GROUP BY status").fetchall())

    def finish_segment(self, source_id: int, frames: list[tuple[int, list]], fps: float) -> None:
        """Replace this segment's samples atomically. `frames`: [(t_ms, [(cls, conf, (x1,y1,x2,y2)), ...]), ...]"""
        with self.lock, self.db:
            self.db.execute("DELETE FROM dets WHERE t_ms IN (SELECT t_ms FROM frames WHERE source_id=?)", (source_id,))
            self.db.execute("DELETE FROM frames WHERE source_id=?", (source_id,))
            for t_ms, dets in frames:
                self.db.execute("INSERT OR REPLACE INTO frames VALUES (?,?)", (t_ms, source_id))
                self.db.execute("DELETE FROM dets WHERE t_ms=?", (t_ms,))
                for cls, conf, box in dets:
                    self.db.execute("INSERT INTO dets VALUES (?,?,?,?,?,?,?)", (t_ms, cls, conf, *box))
            self.db.execute("UPDATE segments SET status='done',fps=?,frames=? WHERE source_id=?", (fps, len(frames), source_id))

    def fail_segment(self, source_id: int, now_ms: int, max_attempts: int = 3) -> str:
        with self.lock, self.db:
            attempts = self.db.execute("SELECT attempts FROM segments WHERE source_id=?", (source_id,)).fetchone()[0] + 1
            status = "failed" if attempts >= max_attempts else "pending"
            self.db.execute("UPDATE segments SET attempts=?,status=?,retry_at_ms=? WHERE source_id=?",
                            (attempts, status, now_ms + 60_000 * attempts, source_id))
        return status

    def segment_at(self, t_ms: int) -> dict | None:
        with self.lock:
            row = self.db.execute("SELECT source_id,start_ms,end_ms,filename FROM segments WHERE start_ms<=? AND end_ms+2000>=? ORDER BY start_ms DESC LIMIT 1", (t_ms, t_ms)).fetchone()
        return dict(zip(("source_id", "start_ms", "end_ms", "filename"), row)) if row else None

    def frames_between(self, start_ms: int, end_ms: int) -> list[yc.Frame]:
        with self.lock:
            frame_rows = self.db.execute("SELECT t_ms FROM frames WHERE t_ms>=? AND t_ms<? ORDER BY t_ms", (start_ms, end_ms)).fetchall()
            det_rows = self.db.execute("SELECT t_ms,cls,conf,x1,y1,x2,y2 FROM dets WHERE t_ms>=? AND t_ms<? ORDER BY t_ms", (start_ms, end_ms)).fetchall()
        by_time: dict[int, list] = {}
        for t_ms, cls, conf, x1, y1, x2, y2 in det_rows:
            by_time.setdefault(t_ms, []).append(yc.Detection(cls, conf, (x1, y1, x2, y2)))
        return [yc.Frame(t, tuple(by_time.get(t, ()))) for (t,) in frame_rows]

    def day_segments(self, start_ms: int, end_ms: int) -> dict:
        """Segments touching [start_ms, end_ms): how many are still to be sampled or being written ("open"), how
        many failed for good, and how many are empty. One camera writes one file at a time, so a `waiting`
        segment (size 0 at the last look) is being written only while no newer segment exists; with one, it
        is closed and stays empty (the store holds such rows from 09-28 on), and does not hold a day back."""
        newest = self.newest_segment_start_ms()
        with self.lock:
            rows = self.db.execute("SELECT status, start_ms >= ?, count(*) FROM segments WHERE start_ms<? AND end_ms>=? GROUP BY status, start_ms >= ?",
                                   (newest if newest is not None else 0, end_ms, start_ms, newest if newest is not None else 0)).fetchall()
        counts = {}
        for status, is_newest, count in rows:
            key = "waiting_open" if status == "waiting" and is_newest else "waiting_empty" if status == "waiting" else status
            counts[key] = counts.get(key, 0) + count
        return {"open": counts.get("pending", 0) + counts.get("waiting_open", 0), "failed": counts.get("failed", 0),
                "empty": counts.get("waiting_empty", 0)}

    def newest_segment_start_ms(self) -> int | None:
        with self.lock:
            row = self.db.execute("SELECT max(start_ms) FROM segments").fetchone()
        return row[0] if row and row[0] is not None else None

    def all_days(self) -> list[str]:
        with self.lock:
            return [r[0] for r in self.db.execute("SELECT day FROM days ORDER BY day")]

    def mark_days_dirty(self, days: list[str]) -> None:
        with self.lock, self.db:
            for day in days:
                self.db.execute("INSERT INTO days(day,dirty) VALUES (?,1) ON CONFLICT(day) DO UPDATE SET dirty=1", (day,))

    def dirty_days(self) -> list[dict]:
        with self.lock:
            rows = self.db.execute("SELECT day,signature,last_put_ms,fail_count,next_try_ms FROM days WHERE dirty=1 ORDER BY day DESC").fetchall()
        return [dict(zip(("day", "signature", "last_put_ms", "fail_count", "next_try_ms"), r)) for r in rows]

    def day_sent(self, day: str, signature: str, now_ms: int) -> None:
        with self.lock, self.db:
            self.db.execute("UPDATE days SET dirty=0,signature=?,last_put_ms=?,fail_count=0,next_try_ms=0 WHERE day=?", (signature, now_ms, day))

    def day_unchanged(self, day: str) -> None:
        with self.lock, self.db:
            self.db.execute("UPDATE days SET dirty=0 WHERE day=?", (day,))

    def day_failed(self, day: str, now_ms: int) -> int:
        with self.lock, self.db:
            fails = self.db.execute("SELECT fail_count FROM days WHERE day=?", (day,)).fetchone()[0] + 1
            self.db.execute("UPDATE days SET fail_count=?,next_try_ms=? WHERE day=?", (fails, now_ms + min(600, 30 * 2 ** (fails - 1)) * 1000, day))
        return fails


# --------------------------------------------------------------------------
# GPU contention (event driven)
# --------------------------------------------------------------------------

class ContentionGate:
    """`contended` is set by the narrator's forwarded push; the worker waits on `cleared`.
    The listener thread also kills the running ffmpeg so a blocked read returns at once."""

    def __init__(self):
        self.contended = threading.Event()
        self.cleared = threading.Event()
        self.cleared.set()
        self._lock = threading.Lock()
        self._proc: subprocess.Popen | None = None
        self.events: list[dict] = []
        self.on_change = None   # optional callable, run after every set()

    def attach(self, proc) -> None:
        with self._lock:
            self._proc = proc

    def detach(self) -> None:
        with self._lock:
            self._proc = None

    def note(self, **fields) -> None:
        fields["t"] = round(time.time(), 3)
        self.events.append(fields)

    def set(self, contended: bool, reason: str = "") -> None:
        if contended:
            self.cleared.clear()
            self.contended.set()
            with self._lock:
                proc = self._proc
            if proc is not None:
                try:
                    proc.kill()
                except OSError:
                    pass
        else:
            self.contended.clear()
            self.cleared.set()
        self.note(ev="contention", contended=contended, reason=reason[:80])
        log(f"gpu contention: {'ON' if contended else 'cleared'} ({reason[:80]})")
        if self.on_change is not None:
            self.on_change()


def serve_contention(port: int, gate: ContentionGate):
    """127.0.0.1-only POST /gpu-contention {"contended": bool, "reason": str}; returns the server."""
    import http.server

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != "/gpu-contention":
                self.send_response(404)
                self.end_headers()
                return
            try:
                report = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode("utf-8"))
                contended = bool(report["contended"])
            except (ValueError, KeyError, TypeError):
                self.send_response(400)
                self.end_headers()
                return
            gate.set(contended, str(report.get("reason", "")))
            self.send_response(204)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


# --------------------------------------------------------------------------
# Media files
# --------------------------------------------------------------------------

class MediaIndex:
    """filename -> path under the NVR media root. Rebuilt (at most every 60 s) when a name is missing."""

    def __init__(self, root: str):
        self.root = root
        self._index: dict[str, str] = {}
        self._built = 0.0

    def find(self, filename: str) -> str | None:
        base = os.path.basename(filename.replace("\\", "/"))
        direct = os.path.join(self.root, filename)
        if os.path.isfile(direct):
            return direct
        if base not in self._index and time.monotonic() - self._built > 60:
            self._index = {}
            for folder, _dirs, files in os.walk(self.root):
                for name in files:
                    self._index[name] = os.path.join(folder, name)
            self._built = time.monotonic()
        return self._index.get(base)


class StatusReporter:
    """Sends `marker.status_snapshot()` to the dashboard when (state, paused_reason, mode) changes
    and at least every `interval` seconds. Sends are at least `min_gap` apart so a flapping gate
    cannot flood the route. Progress inside an unchanged state rides on the periodic heartbeat."""

    def __init__(self, snapshot, send, interval: float = 30.0, min_gap: float = 2.0):
        self.snapshot = snapshot       # () -> dict
        self.send = send               # (dict) -> bool
        self.interval = interval
        self.min_gap = min_gap
        self._event = threading.Event()
        self._closing = threading.Event()
        self._thread: threading.Thread | None = None
        self.last_key = None
        self.last_sent = float("-inf")  # time.monotonic() of the last attempt
        self.sent: list[dict] = []     # every snapshot the dashboard accepted (tests and status lines)
        self._failing = False

    @staticmethod
    def key_of(snapshot: dict) -> tuple:
        return (snapshot["state"], snapshot["paused_reason"], snapshot["mode"])

    def notify(self) -> None:
        self._event.set()

    def start(self) -> None:
        self._thread = threading.Thread(target=self._loop, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._closing.set()
        self._event.set()
        if self._thread is not None:
            self._thread.join(timeout=5)

    def step(self, now: float) -> None:
        """One decision: send now if the key changed or the heartbeat is due. Public for the tests."""
        snapshot = self.snapshot()
        key = self.key_of(snapshot)
        if key == self.last_key and now - self.last_sent < self.interval:
            return
        self.last_key, self.last_sent = key, now
        ok = self.send(snapshot)
        if ok:
            self.sent.append(snapshot)
        if not ok and not self._failing:
            log("WARN: status heartbeat failed (will keep trying every interval)")
        self._failing = not ok

    def _loop(self) -> None:
        while not self._closing.is_set():
            due_in = max(0.0, self.interval - (time.monotonic() - self.last_sent))
            self._event.wait(due_in)
            self._event.clear()
            gap = self.min_gap - (time.monotonic() - self.last_sent)
            if gap > 0 and self._closing.wait(gap):   # interruptible: close() wakes it
                return
            if self._closing.is_set():
                return
            self.step(time.monotonic())


# --------------------------------------------------------------------------
# The worker
# --------------------------------------------------------------------------

def lower_priority() -> None:
    if os.name == "nt":
        import ctypes
        kernel = ctypes.windll.kernel32
        kernel.SetPriorityClass(kernel.GetCurrentProcess(), BELOW_NORMAL)


def read_ingest_token(path: str) -> str:
    with open(path, "r", encoding="utf-8") as handle:
        return handle.read().strip()


def build_day_marks(store: Store, config: yc.MarkConfig, day: str):
    """(marks, signature, complete, (failed_segments, empty_segments)) of one Shanghai day from the stored samples."""
    day_start, day_end = yc.shanghai_day_bounds_ms(day)
    lead, tail = int(config.day_lead_s * 1000), int(config.day_tail_s * 1000)
    frames = store.frames_between(day_start - lead, day_end + tail)
    marks = yc.marks_for_day(frames, day, config)
    state = store.day_segments(day_start - lead, day_end + tail)
    last = store.meta("last_discover_ms")
    complete = day_complete(state["open"], int(last) if last is not None else None, store.newest_segment_start_ms(), day_end, config)
    return marks, yc.signature(marks), complete, (state["failed"], state["empty"])


def export_marks_file(store: Store, config: yc.MarkConfig, marks_dir: str, day: str, built=None) -> bool:
    """Write marks-<day>.json (and remember whether it was complete). Whether the file changed."""
    marks, signature, complete, (failed, empty) = built or build_day_marks(store, config, day)
    changed = write_marks_file(marks_dir, marks_file_body(day, signature, marks, complete, failed, empty))
    store.set_meta(f"marks_complete:{day}", "1" if complete else "0")
    return changed


def export_marks_since(store: Store, config: yc.MarkConfig, marks_dir: str, since_day: str, last_day: str) -> int:
    """The one-off backfill: a file for every day from since_day to last_day (both included). How many files changed."""
    changed = 0
    day = datetime.strptime(since_day, "%Y-%m-%d")
    stop = datetime.strptime(last_day, "%Y-%m-%d")
    while day <= stop:
        changed += export_marks_file(store, config, marks_dir, day.strftime("%Y-%m-%d"))
        day += timedelta(days=1)
    return changed


class Marker:
    def __init__(self, args, session, store: Store, gate: ContentionGate, stop: threading.Event):
        self.args = args
        self.session = session
        self.input_name = session.get_inputs()[0].name
        self.store = store
        self.gate = gate
        self.stop = stop
        self.media = MediaIndex(args.media_root)
        self.config = yc.MarkConfig()
        self.governor = Governor(args.fps, args.fallback_fps, args.min_realtime)
        self.version = model_version(args.model)
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self.token = read_ingest_token(args.ingest_token_file) if args.dashboard_base_url else ""
        self.decode_mode = args.decode
        self.last_discover = 0.0
        self.puts: list[dict] = []   # (day, marks) of every successful PUT, for tests and status lines
        self.last_stderr = ""
        self.progress = 0            # frames inferred so far (a counter the tests and status lines can watch)
        self.pacer = Pacer(args.backlog_max_realtime, args.head_minutes)
        self.paced_s = 0.0           # seconds spent in pacing waits (tests and status lines)
        self.last_timing: tuple[float, float] | None = None   # (video_s, work wall_s) of the last finished segment
        self.speeds: list[float] = []                         # x real time of the last three finished segments
        self.busy = False            # a segment is being processed or waited for
        self.mode = "head"
        self.reporter: StatusReporter | None = None
        self.status_ok = 0
        gate.on_change = self.touch

    # ---- status heartbeat --------------------------------------------------
    def touch(self) -> None:
        if self.reporter is not None:
            self.reporter.notify()

    def status_snapshot(self) -> dict:
        return build_status(self.args.object_id, int(time.time() * 1000), self.gate.contended.is_set(), self.busy, self.mode,
                            self.store.oldest_done_ms(), self.store.counts().get("pending", 0), self.governor.fps, self.speeds)

    def send_status(self, snapshot: dict) -> bool:
        return post_status(self.opener, self.args.dashboard_base_url, self.token, snapshot)

    # ---- discovery -------------------------------------------------------
    def discover(self) -> None:
        sys.path.insert(0, self.args.vlm_dir)
        from query_events import discover_queue_segments  # noqa: E402
        began_ms = int(time.time() * 1000)
        after_id = int(self.store.meta("last_id", 0))
        rows, newest = discover_queue_segments(self.args.file_db, self.args.object_id, self.args.since, after_id, self.store.waiting_ids())
        if rows:
            self.store.upsert_segments(rows)
        self.store.set_meta("last_id", newest)
        self.store.set_meta("last_discover_ms", began_ms)   # every segment closed before this moment is in the store now
        self.last_discover = time.monotonic()

    # ---- one segment -----------------------------------------------------
    def decode_frames(self, path: str, mode: str, fps: float, start_s: float, first_index: int = 0):
        """Yield (index, rgb frame) from ffmpeg until it ends, or until contention kills it."""
        import queue

        proc = subprocess.Popen(decode_command(self.args.ffmpeg, path, mode, fps, start_s + first_index / fps), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                creationflags=BELOW_NORMAL, bufsize=0)
        self.gate.attach(proc)
        frame_bytes = DECODE_W * DECODE_H * 3
        out: queue.Queue = queue.Queue(maxsize=3)

        def reader():
            try:
                while True:
                    buf = bytearray(frame_bytes)
                    view, got = memoryview(buf), 0
                    while got < frame_bytes:
                        n = proc.stdout.readinto(view[got:])
                        if not n:
                            out.put(None)
                            return
                        got += n
                    out.put(buf)
            except Exception:  # noqa: BLE001
                out.put(None)

        threading.Thread(target=reader, daemon=True).start()
        index = first_index
        try:
            while True:
                buf = out.get()
                if buf is None:
                    break
                yield index, np.frombuffer(buf, dtype=np.uint8).reshape(DECODE_H, DECODE_W, 3)
                index += 1
        finally:
            self.gate.detach()
            try:
                proc.kill()
            except OSError:
                pass
            proc.wait()
            self.last_stderr = proc.stderr.read().decode("utf-8", "replace")[-300:]
            proc.stdout.close()
            proc.stderr.close()

    def process_segment(self, segment: dict) -> bool:
        path = self.media.find(segment["filename"])
        if path is None:
            log(f"segment {segment['source_id']}: file {os.path.basename(segment['filename'])} not found")
            return False
        start_s = first_clean_start(self.args.ffprobe, path)
        fps = self.governor.fps
        mode = self.decode_mode
        frames: list[tuple[int, list]] = []
        paused_s = 0.0
        t_pre = t_inf = 0.0
        began = time.perf_counter()
        next_index = 0
        retried_cpu = False
        while not self.stop.is_set():
            self.gate.cleared.wait()          # event driven: nothing runs while contended
            if self.stop.is_set():
                break
            got_any = False
            stream = self.decode_frames(path, mode, fps, start_s, next_index)
            for index, rgb in stream:
                got_any = True
                a = time.perf_counter()
                tensor, info = yc.letterbox(rgb, canvas=CANVAS)
                b = time.perf_counter()
                output = self.session.run(None, {self.input_name: tensor})[0]
                c = time.perf_counter()
                dets = yc.decode_output(output, info, conf_threshold=RAW_CONF, classes=yc.KEPT_CLASSES)
                t_pre += b - a
                t_inf += c - b
                frames.append((frame_time_ms(segment["start_ms"], start_s, index, fps), [(d.cls, round(d.conf, 4), tuple(round(v, 5) for v in d.box)) for d in dets]))
                next_index = index + 1
                self.progress += 1
                if self.gate.contended.is_set() or self.stop.is_set():
                    break                      # the current frame is finished; ffmpeg is stopped by the listener / finally
            stream.close()
            if self.gate.contended.is_set() and not self.stop.is_set():
                self.gate.note(ev="paused", source_id=segment["source_id"], frames_done=len(frames))
                log(f"paused after {len(frames)} frames of segment {segment['source_id']}")
                t0 = time.perf_counter()
                self.gate.cleared.wait()
                paused_s += time.perf_counter() - t0
                self.gate.note(ev="resumed", source_id=segment["source_id"], paused_s=round(paused_s, 2))
                continue
            if not got_any and not frames and mode == "cuda" and not retried_cpu:
                log(f"segment {segment['source_id']}: NVDEC decode produced nothing ({self.last_stderr.strip()[:120]}); retrying once on the CPU")
                mode, retried_cpu = "cpu", True
                continue
            break
        if self.stop.is_set():
            return False
        if not frames:
            return False
        wall = time.perf_counter() - began - paused_s
        self.store.finish_segment(segment["source_id"], frames, fps)
        self.store.mark_days_dirty(days_affected(segment["start_ms"], segment["end_ms"], self.config))
        video_s = max(0.0, (segment["end_ms"] - segment["start_ms"]) / 1000 - start_s)
        self.last_timing = (video_s, wall)
        if wall > 0 and video_s > 0:
            self.speeds = (self.speeds + [video_s / wall])[-3:]
        note = self.governor.record(video_s, wall)
        if note:
            log(note)
        people = sum(1 for _, dets in frames if any(d[1] >= self.config.person_conf for d in dets))
        log(f"segment {segment['source_id']} {segment['event_start']}: {len(frames)} frames @ {fps:g} fps, {people} with people, "
            f"{video_s / max(wall, 1e-6):.1f}x real time (pre {1000 * t_pre / len(frames):.0f} ms, infer {1000 * t_inf / len(frames):.0f} ms per frame)"
            f"{', first clean frame at %.2f s' % start_s if start_s else ''}")
        return True

    # ---- marks -> frames -> dashboard -------------------------------------
    def render_mark_frame(self, mark: yc.Mark) -> bool:
        target = os.path.join(self.args.thumbnail_dir, mark.frame_filename)
        if os.path.exists(target):
            return True
        instant_ms = yc.ms_from_iso(mark.instant)
        segment = self.store.segment_at(instant_ms)
        path = self.media.find(segment["filename"]) if segment else None
        if path is None:
            log(f"mark frame {mark.frame_filename}: no recording file for {mark.instant}")
            return False
        self.gate.cleared.wait()
        offset = max(0.0, (instant_ms - segment["start_ms"]) / 1000)
        mode = self.decode_mode
        raw = b""
        for attempt_mode in ([mode] if mode == "cpu" else [mode, "cpu"]):
            command = decode_command(self.args.ffmpeg, path, attempt_mode, 1000.0, offset, MARK_W, MARK_H, frames=1)
            try:
                proc = subprocess.run(command, capture_output=True, timeout=120, creationflags=BELOW_NORMAL)
            except (OSError, subprocess.SubprocessError):
                continue
            raw = proc.stdout
            if len(raw) >= MARK_W * MARK_H * 3:
                break
        if len(raw) < MARK_W * MARK_H * 3:
            log(f"mark frame {mark.frame_filename}: decoding the 1080P frame failed")
            return False
        from PIL import Image, ImageDraw

        image = Image.frombuffer("RGB", (MARK_W, MARK_H), raw[: MARK_W * MARK_H * 3], "raw", "RGB", 0, 1)
        draw = ImageDraw.Draw(image)
        for _cls, (x1, y1, x2, y2) in mark.boxes:
            draw.rectangle([x1 * MARK_W, y1 * MARK_H, x2 * MARK_W, y2 * MARK_H], outline=MARK_COLOUR, width=3)
        os.makedirs(self.args.thumbnail_dir, exist_ok=True)
        temporary = target + ".tmp"
        image.save(temporary, format="JPEG", quality=80)
        os.replace(temporary, target)
        return True

    def put_day(self, body: dict) -> bool:
        request = urllib.request.Request(
            self.args.dashboard_base_url.rstrip("/") + "/api/v1/camera/detections", data=json.dumps(body).encode("utf-8"), method="PUT",
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {self.token}", "User-Agent": "HomeEnergyCameraYolo/1.0"})
        try:
            with self.opener.open(request, timeout=30) as response:
                return 200 <= response.status < 300
        except (urllib.error.HTTPError, urllib.error.URLError, OSError) as error:
            log(f"WARN: PUT detections failed: {getattr(error, 'code', type(error).__name__)}")
            return False

    def export_complete_days(self) -> None:
        """A day whose last segment was sampled long before its window closed is not dirty again, so the file
        written while it was still open (complete false) is rewritten here once the day can no longer change."""
        for day in self.store.all_days():
            if self.stop.is_set() or self.store.meta(f"marks_complete:{day}") == "1" or not self.args.marks_dir:
                continue
            day_start, day_end = yc.shanghai_day_bounds_ms(day)
            lead, tail = int(self.config.day_lead_s * 1000), int(self.config.day_tail_s * 1000)
            state = self.store.day_segments(day_start - lead, day_end + tail)
            last = self.store.meta("last_discover_ms")
            if day_complete(state["open"], int(last) if last is not None else None, self.store.newest_segment_start_ms(), day_end, self.config):
                if export_marks_file(self.store, self.config, self.args.marks_dir, day):
                    log(f"marks file {day}: complete")

    def publish(self, force: bool = False) -> None:
        now_ms = int(time.time() * 1000)
        self.export_complete_days()
        for entry in self.store.dirty_days():
            if self.stop.is_set():
                return
            if not force and (now_ms < entry["next_try_ms"] or now_ms - entry["last_put_ms"] < self.args.min_put_interval * 1000):
                continue
            day = entry["day"]
            marks, signature, complete, gaps = build_day_marks(self.store, self.config, day)
            if self.args.marks_dir:
                export_marks_file(self.store, self.config, self.args.marks_dir, day, (marks, signature, complete, gaps))
            if signature == entry["signature"] or (entry["signature"] is None and not marks):
                self.store.day_unchanged(day)
                continue
            for mark in marks:
                self.render_mark_frame(mark)
            if not self.args.dashboard_base_url:
                self.store.day_unchanged(day)
                continue
            if self.put_day(day_body(day, marks, self.version, self.args.object_id)):
                self.store.day_sent(day, signature, int(time.time() * 1000))
                self.puts.append({"day": day, "marks": len(marks)})
                log(f"PUT {day}: {len(marks)} marks")
            else:
                fails = self.store.day_failed(day, int(time.time() * 1000))
                log(f"day {day}: PUT failed ({fails}x), will retry")

    # ---- main loop --------------------------------------------------------
    def run(self) -> int:
        if self.args.dashboard_base_url and self.args.status_interval > 0:
            self.reporter = StatusReporter(self.status_snapshot, self.send_status, self.args.status_interval)
            self.reporter.start()
        try:
            return self.loop()
        finally:
            if self.reporter is not None:
                self.reporter.close()
                self.reporter.step(time.monotonic())   # the last word: whatever state the loop ended in (idle on a clean drain)

    def loop(self) -> int:
        while not self.stop.is_set():
            if time.monotonic() - self.last_discover >= self.args.poll_seconds or self.last_discover == 0.0:
                try:
                    self.discover()
                except Exception as error:  # noqa: BLE001 - a bad poll must not end the loop
                    log(f"WARN: discovery failed: {type(error).__name__}: {error}")
                    self.last_discover = time.monotonic()
            now_ms = int(time.time() * 1000)
            segment = self.store.next_pending(now_ms)
            if segment is not None:
                head = self.pacer.is_head(segment["end_ms"], now_ms)
                self.mode = "head" if head else "backlog"
                if not self.busy:
                    self.busy = True
                self.touch()
                owed = self.pacer.remaining_s(segment["end_ms"], now_ms, time.monotonic())
                if owed > 0:
                    # Interruptible: stop wakes it at once, and the slice ends at the next discovery,
                    # after which the newest pending segment (a new head one, if any) is picked again.
                    slice_s = self.pacer.slice_s(owed, time.monotonic() - self.last_discover, self.args.poll_seconds)
                    t0 = time.monotonic()
                    self.stop.wait(slice_s)
                    self.paced_s += time.monotonic() - t0
                    continue
                ok = False
                try:
                    ok = self.process_segment(segment)
                except Exception as error:  # noqa: BLE001
                    log(f"WARN: segment {segment['source_id']} failed: {type(error).__name__}: {error}")
                if ok and self.last_timing is not None:
                    owed = self.pacer.finished(segment["end_ms"], *self.last_timing, int(time.time() * 1000), time.monotonic())
                    if owed > 0:
                        log(f"backlog paced to {self.pacer.max_realtime:g}x: next backlog segment in {owed:.1f} s")
                if not ok and not self.stop.is_set():
                    status = self.store.fail_segment(segment["source_id"], int(time.time() * 1000))
                    log(f"segment {segment['source_id']} -> {status}")
                self.publish()
                if self.args.max_segments and sum(self.store.counts().get(s, 0) for s in ("done",)) >= self.args.max_segments:
                    break
                continue
            self.publish()
            self.busy, self.mode = False, "head"
            self.touch()
            if self.args.once:
                break
            self.stop.wait(self.args.poll_seconds)
        if self.args.once or self.args.max_segments:
            self.publish(force=True)
        return 0


def build_session(args):
    import onnxruntime as ort

    options = ort.SessionOptions()
    if args.provider == "dml":
        options.enable_mem_pattern = False
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        providers = ["DmlExecutionProvider", "CPUExecutionProvider"]
    else:
        options.intra_op_num_threads = 2
        providers = ["CPUExecutionProvider"]
    session = ort.InferenceSession(args.model, options, providers=providers)
    if args.provider == "dml":
        require_dml(session.get_providers())
    warm, _ = yc.letterbox(np.zeros((DECODE_H, DECODE_W, 3), dtype=np.uint8), canvas=CANVAS)
    session.run(None, {session.get_inputs()[0].name: warm})
    return session


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--model", help="yolo11n_736x1280.onnx (required unless --export-marks-since)")
    parser.add_argument("--provider", choices=("dml", "cpu"), default="dml", help="cpu is an explicit dev opt-in; dml refuses to run on anything else")
    parser.add_argument("--file-db", default=r"D:\cctv\AgentDVR\Media\XML\fileDB.db3")
    parser.add_argument("--media-root", default=r"D:\cctv\AgentDVR\Media\WebServerRoot\Media\video")
    parser.add_argument("--vlm-dir", default=r"D:\tools\camera-vlm", help="directory holding query_events.py (reused, not copied)")
    parser.add_argument("--object-id", type=int, default=2)
    parser.add_argument("--since", default="2026-09-11T00:00:00Z")
    parser.add_argument("--db", default=r"D:\tools\camera-yolo\samples.db")
    parser.add_argument("--thumbnail-dir", help="where yolo_<object>_<iso>.jpg mark frames go (required unless --export-marks-since)")
    parser.add_argument("--dashboard-base-url", default="", help="empty: compute and render, never PUT")
    parser.add_argument("--ingest-token-file", default=r"C:\tools\camera-vlm\ingest-token.txt")
    parser.add_argument("--ffmpeg", default=r"D:\uD\ffmpeg.exe")
    parser.add_argument("--ffprobe", default=r"D:\uD\ffprobe.exe")
    parser.add_argument("--decode", choices=("cuda", "cpu"), default="cuda")
    parser.add_argument("--fps", type=float, default=2.0)
    parser.add_argument("--fallback-fps", type=float, default=1.0, help="0 disables the automatic fallback")
    parser.add_argument("--min-realtime", type=float, default=2.0, help="below this x real time (3-segment mean) fall back to --fallback-fps")
    parser.add_argument("--poll-seconds", type=float, default=10.0)
    parser.add_argument("--backlog-max-realtime", type=float, default=3.0, help="old (backlog) segments are processed at most this x real time; 0 = no pacing")
    parser.add_argument("--head-minutes", type=float, default=10.0, help="a segment that closed within this many minutes is the live head: never paced")
    parser.add_argument("--status-interval", type=float, default=30.0, help="seconds between status heartbeats to the dashboard (also sent on every state change); 0 = off")
    parser.add_argument("--min-put-interval", type=float, default=60.0, help="seconds between two PUTs of the same day")
    parser.add_argument("--listen-port", type=int, default=8738, help="127.0.0.1 port for the narrator's forwarded gpu-contention push; 0 = off")
    parser.add_argument("--marks-dir", default=r"D:\tools\camera-yolo\marks", help="where marks-<day>.json (the day's marks and whether they are final) is written for the narrator; empty = off")
    parser.add_argument("--export-marks-since", metavar="DAY", help="one-off: write marks-<day>.json for every day from DAY to yesterday (Shanghai) and exit; needs no model")
    parser.add_argument("--once", action="store_true", help="drain the queue, publish everything, exit")
    parser.add_argument("--max-segments", type=int, default=0, help="stop after this many processed segments (tests)")
    return parser.parse_args(argv)


def main(argv=None) -> int:
    args = parse_args(argv)
    if args.export_marks_since:
        yesterday = (datetime.now(yc.SHANGHAI) - timedelta(days=1)).strftime("%Y-%m-%d")
        changed = export_marks_since(Store(args.db), yc.MarkConfig(), args.marks_dir, args.export_marks_since, yesterday)
        log(f"marks files {args.export_marks_since}..{yesterday}: {changed} written")
        return 0
    if not args.model or not args.thumbnail_dir:
        print("FATAL: --model and --thumbnail-dir are required", file=sys.stderr)
        return 2
    lower_priority()
    session = build_session(args)
    store = Store(args.db)
    gate = ContentionGate()
    stop = threading.Event()

    def on_signal(_signum, _frame):
        stop.set()
        gate.cleared.set()

    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)
    if hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, on_signal)
    server = serve_contention(args.listen_port, gate) if args.listen_port else None
    log(f"camera-yolo marker up: provider {session.get_providers()[0]}, decode {args.decode}, {args.fps:g} fps, model {model_version(args.model)}")
    try:
        return Marker(args, session, store, gate, stop).run()
    finally:
        if server:
            server.shutdown()


if __name__ == "__main__":
    raise SystemExit(main())
