#!/usr/bin/env python3
"""Describes camera recordings AS THEY FINISH, instead of once a night.

PLAN_LIVE_NARRATION.md §1/§2. Runs resident on `.11` under the
`CameraVlmLive` scheduled task (install-live-task.ps1), polling fileDB.db3
every `--poll-seconds` for segments Agent DVR has closed (`SizeBytes > 0`)
that this process has not described yet, sending each straight to
llama-server's native-video endpoint (no frame extraction -- see §0.1's
"纠正": llama.cpp build 10842 DOES support video over HTTP, the earlier
PLAN_CAM_VISIT.md note that it didn't was a wrong request shape, not a real
limitation), merging the resulting sentences into one per VISIT using the
SAME grouping rule `narrate_visits.py` uses for the nightly batch, and
pushing both the described visits and a live-status heartbeat to the
dashboard.

Two things this file explicitly does NOT reimplement, on purpose:
  - visit grouping: imported from narrate_visits.group_into_visits. The
    browser and `.11` must agree on visit boundaries case for case (a
    sentence is looked up by its visit's event_start), and that agreement is
    only real if both narration paths on `.11` -- nightly and live -- call
    the identical function rather than two copies that could drift apart.
  - the AgentFile query: imported from query_events.list_segments(...,
    include_size=True), the same .NET-ticks decoding query_events.py's CLI
    already uses.

Layered the same way as narrate_visits.py/query_events.py: pure functions
first (state-file shape, queue ordering, chunk planning, resource gates,
request-body builders, visit/status assembly -- all covered by
tests/test_live_narrator.py with no mocks), then a thin main() loop that
does the actual file/process/network I/O.

Usage (installed as a Scheduled Task, not run interactively -- see
install-live-task.ps1):
    python live_narrator.py --dashboard-base-url https://home.example.com \
        --since 2026-09-27T00:00:00+08:00
"""
import argparse
import base64
import collections
import concurrent.futures
import ctypes
import hashlib
import heapq
import itertools
import json
import math
import os
import queue
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from narrate_visits import (  # noqa: E402
    VISIT_TOLERANCE_MS, build_daily_summary_body, group_into_visits, index_media_files,
)
import daily_facts  # noqa: E402
from query_events import list_segments, discover_queue_segments  # noqa: E402
from segment_queue import SegmentQueue  # noqa: E402

if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

# China Standard Time has no DST (verified on the real machine, see
# lib/shanghai-date.ps1's header) -- a fixed +8 offset is correct here and
# does not need zoneinfo, which is not usable stdlib-only on Windows without
# the `tzdata` package `.11` does not have installed.
SHANGHAI_TZ = timezone(timedelta(hours=8))

# --- §0.1: the verified llama-server invocation. Every flag here cost a real
# incident when omitted (see PLAN_LIVE_NARRATION.md §0.1's own comments), so
# this stays one literal list, not assembled from optional pieces. ---
LIVE_LLAMA_PORT_DEFAULT = 8736

SEGMENT_PROMPT = (
    "这是一段监控录像。用一句简短的中文说清这段时间里出现了什么、发生了什么变化，"
    "包括只在其中一部分时间里出现的东西。不要猜测任何人的身份。"
)
VISIT_MERGE_PROMPT = (
    "下面是同一次来访中按时间先后记录的几段监控描述。用一到两句简短的中文把这次"
    "来访连贯地说清楚，保留先后顺序，不要补充没有提到的事情，不要猜测任何人的身份。"
)

# SiliconFlow serves the same Qwen3.5-4B unquantized; it is tried first and
# the local llama-server is the fallback. Its chat API documents images only
# (video_url works but is downsampled to ~74 tokens a frame, and described a
# synthetic clip wrongly in 2 of 3 runs, measured 2026-10-07), so a clip goes
# up as 1 fps JPEG frames. Under the TPM budget the frame size IS the speed:
# 1280x720 is 884 tokens a frame, ~1.45x real time on 80k TPM, the user's
# choice (2026-10-07) between 1080p (2,042 a frame, ~0.65x) and 1024x576
# (578 a frame, ~2.2x, rejected as too small); cloud_chunk_plan shortens
# chunks whenever one request's frames would not fit the budget on their own.
CLOUD_URL_DEFAULT = "https://api.siliconflow.cn/v1/chat/completions"
CLOUD_MODEL_DEFAULT = "Qwen/Qwen3.5-4B"
CLOUD_FRAME_WIDTH = 1280
# The account's L0 tier is a hard 1,000 RPM / 80,000 TPM. Requests run
# concurrently right up against all of it (TokenBucket): a request is charged
# its estimate (never below its real usage) until that usage comes back, and
# a 429 from the account's own limiter is waited out instead of falling back
# to the GPU. At 95% our own budget was the only limit ever hit (no 429 in
# the measured run), so the last 5% was simply left unused.
# The TPM counts the PROMPT -- the frames -- not just the output (measured
# 2026-10-07): budgeted on output tokens only, 16 workers sent ~200-277k
# tokens a minute and got "TPM limit reached" 429s while producing 15-43
# output tokens a request, six in a row failed requests over to the GPU, and
# the 5 min after that described 0.15x real time. Rolled back. (Text-only
# prompts did NOT trip it: 3 x 62,200 back to back answered 200, so a
# text-only probe is no evidence about image requests.) On this budget the
# 6.3 h run before held 77.7k a minute with no 429 at all.
CLOUD_TPM_DEFAULT = 80_000
CLOUD_RPM_DEFAULT = 1_000
CLOUD_BUDGET_FRACTION = 1.0
# The TPM, not this, sets the speed: past ~4 the extra workers only stand in
# the budget's queue, newest recording first. Kept wide on the user's
# request ("并发拉满") so a request is always ready the moment budget frees.
CLOUD_CONCURRENCY_DEFAULT = 16
CLOUD_RATE_LIMITED_RETRIES = 6
# One slow or failed request is not an outage: it is retried in the cloud
# after these pauses, and only a request that fails every time sends work to
# the GPU (2026-10-07: a single read timeout used to hand the whole queue to
# llama-server while four cloud workers sat idle).
CLOUD_TRANSIENT_RETRY_SECONDS = (2, 5)
# Every cloud request -- segment, merge, daily -- gets the same deadline, not
# one by its size: this long to the first piece of the answer, then only a
# stall counts (no new piece for CLOUD_IDLE_SECONDS; a segment answer is ~40
# tokens, a merge ~60, so the stream seldom lasts more than a few seconds).
# The clock starts once the rate budget lets the request go.
#
# 2026-10-31, and the user's decision ("先改成10分钟吧"): the free
# Qwen/Qwen3.5-4B queues requests on SiliconFlow's side. Tiny requests
# (max_tokens 8) took 88.5/83.2/88.4/51.4/59.3/50.1 s to a first token the
# same evening Qwen/Qwen3-8B answered in 0.5-0.9 s, and every one of them was
# answered in the end: a queue, not a loss. By day, the segments that fell
# back to the GPU went from 0.1% (10-21) to 55% (10-26) and 45% (10-31) with
# no change on our side. Size-based deadlines (45 s + 0.6 s per 1k tokens)
# cut those waits off, resent them and queued them again. So the wait is long
# and the same for all; a request that has waited this long without a first
# piece is NOT sent again in the cloud (another wait of the same length would
# follow): see FirstTokenTimeout.
CLOUD_FIRST_TOKEN_SECONDS = 600.0
CLOUD_IDLE_SECONDS = 30.0
# One request may be bigger than the whole TPM (probed 2026-10-07 on real
# visit frames, 1280x720): 84 frames / 74,134 prompt tokens answered in 17 s
# and a small request right after went through; 150 frames / 132,346 tokens
# answered in 31 s, but then the account held every request for ~60 s
# (no 429 -- the next one just hung; one sent 64.6 s after it finished
# answered in 1.3 s); 290 frames / ~256k tokens never answered in 5 min.
# So a request is capped at what was seen to answer. How the budget treats
# the big ones: see TokenBucket.
CLOUD_MAX_REQUEST_TOKENS = 135_000
# Qwen3.5-4B's context, prompt and answer together (256K). The 290-frame
# probe above sat right at it and never answered. No request -- frames or
# text -- is ever sent estimated above CLOUD_MAX_REQUEST_TOKENS, about half
# of this; _chat refuses one that would be.
CLOUD_MODEL_CONTEXT_TOKENS = 262_144
# A recording up to this long (at 1 fps, plus the 8 s copy margin: 150
# frames) goes to the cloud as one request, so it is described as a whole.
CLOUD_CHUNK_SECONDS_DEFAULT = 142
# Merges and the day's roll-up run on their own threads (TextJobs), apart
# from the segment pool: a segment holds its thread for as long as the first
# token takes (up to CLOUD_FIRST_TOKEN_SECONDS), and a text request must never
# wait for one of those to end.
TEXT_WORKERS_DEFAULT = 8
# A visit whose merge found no model to ask waits this long before the next try.
MERGE_RETRY_SECONDS = 30.0


class FirstTokenTimeout(TimeoutError):
    """No piece of the answer began within the first-token deadline. Unlike a
    503, a dropped connection or a stall mid-answer, it is not retried in the
    cloud: the request already waited its whole allowance."""


# Segment requests leave this much of the window to visit merges, which must
# not queue behind a full window of segments.
CLOUD_MERGE_RESERVE_TOKENS = 4_000
# How often the live Qwen panel's feed is pushed while requests change.
FEED_PUSH_SECONDS = 0.5
# The badge's speed: video seconds described per second spent, over this window.
SPEED_WINDOW_SECONDS = 15 * 60

STATE_MAX_AGE_DAYS = 3
LIVE_STATUS_MAX_QUEUED = 50
BACKLOG_WARN_THRESHOLD = 60
MAX_ATTEMPTS = 3

# 2026-09-28 acceptance-review fixes (team-lead), all cross-referenced by
# their defect number in the review as each function below is introduced.

# Defect #2: discovery must not look back further than this, no matter how
# old --since is -- state["segments"] entries are pruned after
# STATE_MAX_AGE_DAYS, and an unbounded "since forever" discovery window would
# then see an already-described-but-pruned segment as never described and
# redescribe it. 26h matches PLAN_LIVE_NARRATION.md §2.5's own visit-grouping
# lookback, extended here to gate discovery itself too.
DISCOVERY_LOOKBACK_MS = 26 * 3600 * 1000

# Defect #4: a resource gate blocked by memory/vram (never by "encoding",
# which can legitimately last as long as someone is watching live) for more
# than this many seconds abandons the segment for THIS loop iteration only --
# without consuming an attempt -- rather than waiting forever.
GATE_MAX_WAIT_SECONDS = 30 * 60

# Defect #5: the heartbeat thread's own two cadences. Active (something is
# current, queued, or the gate is paused) matches --status-seconds (10s
# default); idle backs off to this, still comfortably under the dashboard's
# 45s online window.
LIVE_STATUS_IDLE_SECONDS = 30


# =====================================================================
# Pure helpers -- time / naming
# =====================================================================

def iso_to_ms(iso: str) -> int:
    return int(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000)


def iso_from_ms(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") \
        + f"{ms % 1000:03d}Z"


def shanghai_time_label(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, tz=SHANGHAI_TZ).strftime("%H:%M:%S")


def filename_hash(filename: str) -> str:
    """sha1(Filename)[:12] -- a segment's record identifies it by this,
    never by the filename itself (PLAN_LIVE_NARRATION.md §2.3: "不存文件名
    原文，只存哈希")."""
    return hashlib.sha1(filename.encode("utf-8")).hexdigest()[:12]


def event_thumbnail_filename(object_id: int, event_start_iso: str) -> str:
    """Must agree with lib/thumbnail-filename.ps1's Get-EventThumbnailFilename
    byte for byte -- both sides compute the same (object_id, event_start) key
    into the same name independently, on different machines conceptually (in
    practice this process and the nightly batch run on the same machine, but
    the naming rule is shared code in neither language, so it is pinned by
    test in both)."""
    safe = event_start_iso.replace(":", "-").replace(".", "-")
    return f"{object_id}_{safe}.jpg"


# =====================================================================
# Pure helpers -- in-memory state (§2.3)
# =====================================================================
#
# The durable record is the SQLite queue (segment_queue.py); `state` is only
# this process's cache of it, rebuilt from the queue every loop.

def default_state(since_iso: str) -> dict:
    # "posted" (defect #1) and "thumbnails" (§2.5.4) are both keyed by visit
    # start ISO; seeded empty here so every reader can assume the key exists
    # rather than each call site repeating its own .setdefault/.get fallback.
    return {"since": since_iso, "segments": {}, "posted": {}, "thumbnails": {}}


def _prune_iso_keyed(mapping: dict, cutoff_ms: int) -> dict:
    """Shared by prune_old_segments and prune_old_state below: drops entries
    whose key (an event_start or visit_start ISO string) is older than
    `cutoff_ms`. An unparsable key is kept rather than guessed to be old."""
    kept = {}
    for iso_key, value in mapping.items():
        try:
            start_ms = iso_to_ms(iso_key)
        except ValueError:
            kept[iso_key] = value
            continue
        if start_ms >= cutoff_ms:
            kept[iso_key] = value
    return kept


def prune_old_segments(state: dict, now_ms: int, max_age_days: int = STATE_MAX_AGE_DAYS) -> dict:
    """Drops segment entries (keyed by event_start ISO) older than
    `max_age_days`. Pure: returns a new dict, does not mutate `state`."""
    cutoff_ms = now_ms - max_age_days * 86_400_000
    return {**state, "segments": _prune_iso_keyed(state.get("segments", {}), cutoff_ms)}


def prune_old_state(state: dict, now_ms: int, max_age_days: int = STATE_MAX_AGE_DAYS) -> dict:
    """Defect #1 (review): the same age-based prune as prune_old_segments,
    also applied to `posted` (the per-visit de-duplication signature cache)
    and `thumbnails` -- both are otherwise unbounded for as long as this
    process runs, and neither is useful once its own key is stale. All three
    dicts share one cutoff and one pass, so they can never drift out of sync
    with each other."""
    cutoff_ms = now_ms - max_age_days * 86_400_000
    return {
        **state,
        "segments": _prune_iso_keyed(state.get("segments", {}), cutoff_ms),
        "posted": _prune_iso_keyed(state.get("posted", {}), cutoff_ms),
        "thumbnails": _prune_iso_keyed(state.get("thumbnails", {}), cutoff_ms),
    }


# =====================================================================
# Pure helpers -- discovery / queue (§2.3)
# =====================================================================

def compute_discovery_window(since_iso: str, now_ms: int) -> tuple:
    """Recent presentation window only. Durable work discovery has no age cutoff.
    Completed identities remain in SegmentQueue even after the JSON cache prunes.
    """
    since_ms = iso_to_ms(since_iso)
    start_ms = max(since_ms, now_ms - DISCOVERY_LOOKBACK_MS)
    return iso_from_ms(start_ms), iso_from_ms(now_ms)


def select_pending_segments(discovered_segments, state_segments) -> list:
    """Which of `discovered_segments` (query_events.list_segments(...,
    include_size=True) rows for the whole lookback window) are still owed a
    description, newest first.

    Excludes: still-writing files (`size_bytes <= 0`), segments already
    `status: "done"`, and segments that have failed `MAX_ATTEMPTS` times.
    Nothing is ever dropped for being *old* here -- a deep backlog just means
    the newest-first order takes longer to reach the tail; only done/failed
    segments leave the queue.
    """
    pending = []
    for segment in discovered_segments:
        if segment.get("size_bytes", 0) <= 0:
            continue
        record = state_segments.get(segment["event_start"])
        if record is not None:
            if record.get("status") == "done":
                continue
            if record.get("attempts", 0) >= MAX_ATTEMPTS:
                continue
        pending.append(segment)
    # ISO strings of the same format sort lexically in chronological order,
    # so a plain string sort is exact, not an approximation.
    pending.sort(key=lambda segment: segment["event_start"], reverse=True)
    return pending


# =====================================================================
# Pure helpers -- chunk planning (§2.4.2)
# =====================================================================

def select_evenly_spaced(count: int, limit: int) -> list:
    """`limit` 0-based indices spread evenly across `range(count)`, always
    including index 0 and `count - 1` when `count > limit`. Mirrors
    narrate_visits.sample_events's spacing rule -- kept as its own function
    rather than imported, since it selects among ffmpeg-produced chunk
    indices for ONE recording, a different pipeline stage from sampling a
    visit's recorded segments."""
    if count <= limit:
        return list(range(count))
    if limit <= 1:
        return [0]
    step = (count - 1) / (limit - 1)
    return [round(index * step) for index in range(limit)]


def plan_segment_staging(duration_seconds: float, chunk_seconds: int, max_chunks: int, boundary_margin: int = 8) -> dict:
    """How one recording gets staged for a request (§2.4.2).

    `duration_seconds <= chunk_seconds + boundary_margin` -> copied whole.
    Otherwise split by ffmpeg's `-f segment -segment_time chunk_seconds`
    into `ceil(duration_seconds / chunk_seconds)` parts; if that is more than
    `max_chunks`, only `max_chunks` evenly spaced parts (by 0-based index)
    are kept -- the rest are cut on disk by ffmpeg but never sent.
    """
    if duration_seconds <= chunk_seconds + boundary_margin:
        return {"mode": "copy"}
    total_parts = math.ceil(duration_seconds / chunk_seconds)
    selected_indices = select_evenly_spaced(total_parts, max_chunks)
    return {
        "mode": "split",
        "segment_time": chunk_seconds,
        "total_parts": total_parts,
        "selected_indices": selected_indices,
    }


def chunk_duration_seconds(plan: dict, index: int, total_duration_seconds: float, chunk_seconds: int) -> float:
    """Defect #3/#4 (review): the length of ONE staged chunk's own clip --
    needed per-chunk now that every selected chunk gets its own request, not
    just chunk 0. "copy" mode has exactly one chunk covering the whole
    recording; "split" mode's chunks are `chunk_seconds` each except
    possibly the last, which is whatever remains."""
    if plan["mode"] == "copy":
        return total_duration_seconds
    return max(0.0, min(chunk_seconds, total_duration_seconds - index * chunk_seconds))


def combine_chunk_sentences(chunk_sentences) -> list:
    """`chunk_sentences`: `[(chunk_start_ms, sentence), ...]` for every staged
    chunk that produced a sentence, in whatever order the requests happened
    to complete. Returns just the sentences, sorted into time order --
    defect #3 (review): a segment split into several chunks must store every
    chunk's sentence, not only the first one, and in the order the chunks
    actually occurred within the recording."""
    return [sentence for _, sentence in sorted(chunk_sentences, key=lambda entry: entry[0])]


def frame_count_for_request(request_duration_seconds: float, chunk_seconds: int, boundary_margin: int = 8) -> int:
    """Defect #4 (review): the resource gate's memory requirement must be
    sized to the ONE clip this specific request is about to send -- 1 fps, so
    frame count ~= seconds -- never to the whole original recording's
    duration. A 900s segment split into 50s chunks sends at most ~58 frames
    per request, not 900; capped at `chunk_seconds + boundary_margin` as a
    safety ceiling matching plan_segment_staging's own "copy whole" threshold
    (the largest a single staged clip is ever allowed to be)."""
    return max(1, round(min(request_duration_seconds, chunk_seconds + boundary_margin)))


# =====================================================================
# Pure helpers -- resource gate (§2.4.1)
# =====================================================================

def resource_gate_ok(encoder_sessions: int, available_phys_mib: float, free_vram_mib: float,
                      frame_count: int, pause_while_encoding: bool = True) -> tuple:
    """Decides whether it is safe to send the NEXT request, given metrics the
    caller already read. Returns (ok, reason_if_blocked). Never sleeps or
    reads anything itself -- the 15-second re-check wait lives in the caller
    (§2.4.1: "不满足就等 15 秒再查，不消耗失败次数"), so this stays a plain
    comparison, testable with fabricated numbers.
    """
    if pause_while_encoding and encoder_sessions > 0:
        return False, "encoding"
    required_phys_mib = 600 + 32 * frame_count
    if available_phys_mib < required_phys_mib:
        return False, "memory"
    if free_vram_mib < 300:
        return False, "vram"
    return True, None


def should_abandon_gate_wait(reason: str | None, waited_seconds: float, max_wait_seconds: float = GATE_MAX_WAIT_SECONDS) -> bool:
    """Defect #4 (review): the gate-wait loop used to have no upper bound at
    all, so a 900s segment needing ~29 GiB under the OLD (whole-segment)
    frame count deadlocked forever. Even with frame_count_for_request fixing
    the deadlock's cause, a genuine long-term memory/vram shortage should not
    block this segment indefinitely -- but an "encoding" pause legitimately
    can run as long as someone is watching a live stream, so it alone is
    never abandoned."""
    return reason != "encoding" and waited_seconds >= max_wait_seconds


# =====================================================================
# Pure helpers -- request bodies (§2.4.3, §2.5.2)
# =====================================================================

def build_segment_request_body(relative_filename: str) -> dict:
    """One native-video chat-completions request for one staged clip.
    `relative_filename` is relative to llama-server's own --media-path
    (§0.1's file:// url), never an absolute `.11` path."""
    return {
        "messages": [{
            "role": "user",
            "content": [
                {"type": "input_video", "input_video": {"url": f"file://{relative_filename}"}},
                {"type": "text", "text": SEGMENT_PROMPT},
            ],
        }],
        "temperature": 0.2,
        "max_tokens": 160,
        "chat_template_kwargs": {"enable_thinking": False},
    }


def segment_request_timeout_seconds(duration_seconds: float) -> float:
    return 60 + 4 * duration_seconds


def build_merge_prompt_lines(sentence_entries) -> list:
    """`sentence_entries`: time-ordered [(start_ms, sentence), ...]."""
    return [f"{shanghai_time_label(start_ms)} {sentence}" for start_ms, sentence in sentence_entries]


def build_merge_request_body(sentence_entries) -> dict:
    lines = build_merge_prompt_lines(sentence_entries)
    text = VISIT_MERGE_PROMPT + "\n\n" + "\n".join(lines)
    return {
        "messages": [{"role": "user", "content": text}],
        "temperature": 0.2,
        "max_tokens": 160,
        "chat_template_kwargs": {"enable_thinking": False},
    }


def qwen_image_tokens(width: int, height: int) -> int:
    """Prompt tokens Qwen3.5 spends on one image: one per 32x32 block after
    its resize to multiples of 32, plus the vision start/end markers."""
    return round(width / 32) * round(height / 32) + 2


def build_cloud_segment_body(model: str, jpeg_frames) -> dict:
    """The cloud counterpart of build_segment_request_body: the same prompt
    over the clip's 1 fps frames, in time order, instead of the video file."""
    content = [
        {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(frame).decode("ascii"),
                                            "detail": "high"}}
        for frame in jpeg_frames
    ]
    content.append({"type": "text", "text": SEGMENT_PROMPT})
    return {
        "model": model,
        "messages": [{"role": "user", "content": content}],
        "temperature": 0.2,
        "max_tokens": 160,
        "enable_thinking": False,
    }


def build_cloud_merge_body(model: str, sentence_entries) -> dict:
    body = build_merge_request_body(sentence_entries)
    del body["chat_template_kwargs"]
    return {"model": model, **body, "enable_thinking": False}


def cloud_segment_token_estimate(frame_count: int, width: int, height: int) -> int:
    """What a segment request is charged against the TPM budget before its
    real usage is known: frames, prompt text, and the whole output allowance."""
    return frame_count * qwen_image_tokens(width, height) + 100 + 160


def text_request_token_estimate(texts) -> int:
    """A merge or day roll-up: the prompt and answer allowance, and two tokens a
    character -- Qwen spends about one on a Chinese character, so this errs high."""
    return 400 + sum(len(text) for text in texts) * 2


def fit_text_rows(rows, text_of, limit: int = CLOUD_MAX_REQUEST_TOKENS) -> list:
    """`rows` (in time order) thinned evenly, first and last kept, until a
    text request over them is estimated within `limit` -- a day of thousands
    of visits must not become a request past the model's context."""
    rows = list(rows)
    keep = len(rows)
    while keep > 1:
        picked = [rows[i] for i in select_evenly_spaced(len(rows), keep)]
        if text_request_token_estimate(text_of(row) for row in picked) <= limit:
            return picked
        keep = keep * 9 // 10
    return rows[:1]


def cloud_max_frames(tokens_per_minute_budget: int, width: int, height: int) -> int:
    """Most frames one cloud request may carry and still fit the per-minute
    token budget on its own; one frame of slack for fps=1 rounding."""
    return max(1, (tokens_per_minute_budget - cloud_segment_token_estimate(0, width, height))
               // qwen_image_tokens(width, height) - 1)


def cloud_chunk_plan(chunk_seconds: int, max_chunks: int, max_frames: int, boundary_margin: int = 8) -> tuple:
    """(chunk_seconds, max_chunks) for staging when the cloud describes: no
    staged clip -- up to chunk_seconds + boundary_margin long in "copy" mode,
    at 1 fps -- may exceed `max_frames`, and the chunk count grows to cover
    the same stretch of a long recording as the configured plan does."""
    cloud_seconds = max(1, min(chunk_seconds, max_frames - boundary_margin))
    return cloud_seconds, max(max_chunks, math.ceil(max_chunks * chunk_seconds / cloud_seconds))


def split_jpeg_stream(data: bytes) -> list:
    """ffmpeg's `-f image2pipe -c:v mjpeg` output is the JPEGs back to back;
    each starts with FFD8 and ends with FFD9, and a baseline JPEG never holds
    an EOI marker immediately followed by an SOI marker inside one image."""
    frames = []
    start = data.find(b"\xff\xd8")
    while start != -1:
        end = data.find(b"\xff\xd9\xff\xd8", start)
        if end == -1:
            last = data.rfind(b"\xff\xd9")
            if last > start:
                frames.append(data[start:last + 2])
            break
        frames.append(data[start:end + 2])
        start = end + 2
    return frames


class TokenBucket:
    """The account's per-minute request/token budget as a bucket that drains
    continuously (GCRA): a request goes as soon as enough has drained to hold
    it. The sliding 60 s window this replaced only freed budget a whole
    request at a time, so with ~13k-token segments it held five of them --
    65k of the 72k it allowed -- and that gap repeated every minute.
    Every request is charged its estimate up front and settled to its real
    usage once known, so the account's hard TPM is never what stops one.

    This is the only place that decides whether a cloud request may go --
    segment, merge or daily, from whichever thread. There is no other pacing,
    counting or waiting anywhere.

    A request bigger than the whole budget (it cannot "fit" however long it
    waits) goes once the bucket is empty, and is charged like any other. That
    is also all that is needed to cover the 2026-10-07 probe, where after one
    150-frame / 132,346-token request the account held every request for
    about 60 s: charged 132,346 against 80,000 a minute (1,333 a second), the
    bucket owes 52,346 more than it holds, and a 25,000-token request fits
    only once that has drained to 55,000 -- (132,346 - 55,000) / 1,333 = 58 s
    later, a 500-token one after 40 s. The same order as the probe's ~60 s,
    from the one calculation every request goes through, with no special case
    for the big one (an earlier version froze everything while it ran and for
    65 s after; with a first token allowed 600 s that could freeze the whole
    cloud for ten minutes)."""

    def __init__(self, tokens_per_minute: int, requests_per_minute: int, window_seconds: float = 60.0):
        self.tokens_per_minute = tokens_per_minute
        self.requests_per_minute = requests_per_minute
        self.window_seconds = window_seconds
        self.tokens = 0.0  # charged and not yet drained
        self.requests = 0.0
        self.updated = None
        self.charged = 0  # requests charged so far
        self.settled_tokens = 0  # real usage reported so far
        self.lock = threading.Lock()
        self.changed = threading.Condition(self.lock)
        self.waiting = []  # heap of (-priority, arrival)
        self.arrivals = itertools.count()

    def acquire(self, tokens: int, reserve: int = 0, priority: float = 0.0, clock=time.monotonic) -> list:
        """Blocks until `tokens` fit, then charges them; safe from any number
        of request threads at once. `reserve` tokens of the bucket are left
        free by this request, for callers that pass a smaller reserve.
        Waiters go strictly highest `priority` first (then first come): with
        every worker queued on the budget, a fresh recording must not wait
        behind all of them."""
        with self.changed:
            ticket = (-priority, next(self.arrivals))
            heapq.heappush(self.waiting, ticket)
            try:
                while True:
                    wait = None
                    if self.waiting[0] == ticket:
                        now = clock()
                        wait = self.wait_seconds(tokens + reserve, now)
                        if wait <= 0:
                            return self.charge(tokens, now)
                    self.changed.wait(wait)
            finally:
                self.waiting.remove(ticket)
                heapq.heapify(self.waiting)
                self.changed.notify_all()

    def _drain(self, now: float) -> None:
        if self.updated is not None:
            elapsed = max(0.0, now - self.updated)
            self.tokens = max(0.0, self.tokens - elapsed * self.tokens_per_minute / self.window_seconds)
            self.requests = max(0.0, self.requests - elapsed * self.requests_per_minute / self.window_seconds)
        self.updated = max(now, self.updated or now)

    def wait_seconds(self, tokens: int, now: float) -> float:
        """0 when a request of `tokens` fits now, else how long until it does."""
        self._drain(now)
        # More than the whole bucket fits only an empty one.
        excess = self.tokens if tokens > self.tokens_per_minute else self.tokens + tokens - self.tokens_per_minute
        token_wait = excess * self.window_seconds / self.tokens_per_minute
        request_wait = (self.requests + 1 - self.requests_per_minute) * self.window_seconds / self.requests_per_minute
        return max(0.0, token_wait, request_wait)

    def charge(self, tokens: int, now: float) -> list:
        """[charged at, tokens]."""
        self._drain(now)
        self.tokens += tokens
        self.requests += 1
        self.charged += 1
        return [now, tokens]

    def settle(self, entry: list, actual_tokens: int) -> None:
        with self.changed:
            self.tokens = max(0.0, self.tokens - (entry[1] - actual_tokens))
            self.settled_tokens += actual_tokens
            entry[1] = actual_tokens
            self.changed.notify_all()


class SpeedMeter:
    """How fast description keeps up with recording: video seconds described
    per wall-clock second during which at least one description was running,
    over the last SPEED_WINDOW_SECONDS, for whichever backend described the
    latest chunk. Concurrent requests overlap, so their spans are merged
    rather than added; idle time (nothing left to describe) is not counted."""

    def __init__(self, window_seconds: float = SPEED_WINDOW_SECONDS):
        self.window_seconds = window_seconds
        self.samples = []  # (started_at, finished_at, video_seconds, backend)
        self.lock = threading.Lock()

    def record(self, started: float, finished: float, video_seconds: float, backend: str) -> None:
        with self.lock:
            self.samples.append((started, finished, video_seconds, backend))

    def snapshot(self, now: float):
        with self.lock:
            self.samples = [s for s in self.samples if now - s[1] <= self.window_seconds]
            if not self.samples:
                return None
            backend = max(self.samples, key=lambda s: s[1])[3]
            same = sorted((s for s in self.samples if s[3] == backend), key=lambda s: s[0])
        busy, span_start, span_end = 0.0, None, None
        for started, finished, _, _ in same:
            if span_end is None or started > span_end:
                if span_end is not None:
                    busy += span_end - span_start
                span_start, span_end = started, finished
            else:
                span_end = max(span_end, finished)
        busy += span_end - span_start
        if busy <= 0:
            return None
        return {"backend": backend, "realtime_x": round(sum(s[2] for s in same) / busy, 1)}


def visit_model_version(backends, local_version: str, cloud_version: str) -> str:
    """Which pipeline produced a visit's sentences; a visit whose chunks went
    to both says so rather than naming just one."""
    names = []
    if "cloud" in backends:
        names.append(cloud_version)
    if "local" in backends or not backends:
        names.append(local_version)
    return "|".join(names)


def fallback_join(sentences) -> str:
    return "；".join(sentences)


def resolve_visit_summary(sentence_entries, merge_fn) -> str:
    """The one-sentence-vs-merge decision (§2.5.2), with the actual HTTP call
    injected as `merge_fn(sentence_entries) -> str | None` so this stays pure
    and testable with a fake. `sentence_entries` must be non-empty,
    time-ordered [(start_ms, sentence), ...].

    1 sentence -> used verbatim, no merge call at all.
    >= 2 sentences -> merge_fn is asked; a falsy result falls back to joining
    every sentence with "；", in order.
    """
    sentences = [sentence for _, sentence in sentence_entries]
    if len(sentences) == 1:
        return sentences[0]
    merged = merge_fn(sentence_entries)
    return merged if merged else fallback_join(sentences)


def plan_visit_post(previous: dict, signature: str, sentences_signature: str,
                    complete: bool, sentence_count: int) -> str:
    """What ingest_visits does with a described visit this loop:
      "skip"  -- nothing to post;
      "merge" -- resolve_visit_summary (the merge model for >= 2 sentences);
      "reuse" -- post the previous summary again (only the visit's end moved);
      "join"  -- post fallback_join, an interim until the visit is complete.
    A visit still being worked off is merged once when its last segment
    settles, not after every segment: each merge re-sends every sentence so
    far, and on the cloud that came to 7% of the per-minute token budget."""
    interim = previous.get("interim", False)
    if previous.get("signature") == signature and not (interim and complete):
        return "skip"
    if complete or sentence_count < 2:
        return "merge"
    if previous.get("sentences") == sentences_signature and previous.get("summary") is not None:
        return "reuse"
    return "join"


# =====================================================================
# Pure helpers -- visits and the null-row rule (§2.5.1, §2.5.5)
# =====================================================================

def build_visits(closed_segment_events) -> list:
    """Thin, deliberately trivial wrapper around the imported grouping rule
    -- kept as its own function only so call sites read as "the live
    narrator's own visit boundaries" while staying, byte for byte, whatever
    narrate_visits.group_into_visits decides. `closed_segment_events`:
    [{"filename", "start_ms", "end_ms", "alert"}, ...]."""
    return group_into_visits(closed_segment_events)


# The longest recording file a neighbour search has to reach back over: Agent
# DVR cuts at 15 minutes, with margin. A segment ending within the visit
# tolerance of a visit's start began at most this much earlier.
SEGMENT_REACH_MS = 20 * 60_000


def catalog_whole_visit(catalog_fn, center_ms: int) -> tuple:
    """(rows, start_ms, end_ms): the cataloged recordings of the WHOLE visit
    containing the recording at `center_ms`, however long it is.

    `catalog_fn(start_iso, end_iso) -> rows` is SegmentQueue.catalog. A run of
    recorder-cut files (narrate_visits.VISIT_CUT_SEGMENT_MS) is exempt from the
    20-minute span cap, so a visit can be hours long and a fixed window around
    a recording cannot hold it: an old backlog's recording would be grouped
    from the wrong first recording, and its sentence posted under a key (the
    visit's start) no other loop ever produces. The window
    therefore grows until the visit it yields is surrounded by more than
    the visit tolerance (plus a recording's own length) of looked-at time on
    both sides -- at which point no further recording can belong to it."""
    reach = VISIT_TOLERANCE_MS + SEGMENT_REACH_MS
    start_ms, end_ms = center_ms - reach, center_ms + reach
    while True:
        rows = catalog_fn(iso_from_ms(start_ms), iso_from_ms(end_ms))
        events = [{"filename": row["filename"], "start_ms": iso_to_ms(row["event_start"]),
                   "end_ms": iso_to_ms(row["event_end"]), "alert": False}
                  for row in rows if row.get("size_bytes", 0) > 0]
        visit = find_visit_for_segment(group_into_visits(events), center_ms)
        if visit is None:
            return rows, start_ms, end_ms
        wanted_start, wanted_end = visit["start_ms"] - reach, visit["end_ms"] + reach
        if wanted_start >= start_ms and wanted_end <= end_ms:
            return rows, start_ms, end_ms
        start_ms, end_ms = min(start_ms, wanted_start), max(end_ms, wanted_end)


def visit_key_iso(visit: dict) -> str:
    """The ISO instant a visit is keyed by everywhere it is written or
    reported -- the ingest POST's `event_start`, and live-status's
    `visit_start` for the SAME visit, must be this exact string on both
    paths (§2.8: "这样看板上的来访键和最终写入的 event_start 一致")."""
    return iso_from_ms(visit["start_ms"])


def should_write_null_visit(segment_statuses) -> bool:
    """`segment_statuses`: the tracked status ("done" | "failed" | "pending"
    | "processing") of every segment belonging to one visit, in any order.

    True only when EVERY segment has been tried and failed -- §2.5.5's rule
    that a null row means "we tried and got nothing", never "still working
    on it". Empty input (a visit with no tracked segments yet) is also
    False: there is nothing to report failure about yet.
    """
    if not segment_statuses:
        return False
    if any(status in ("pending", "processing") for status in segment_statuses):
        return False
    return all(status == "failed" for status in segment_statuses)


def compute_visit_signature(visit_end_iso: str, sentence_entries, is_null: bool) -> str:
    """Defect #1 (review): what would actually be POSTed for this visit right
    now, reduced to one short string. `ingest_visits` only calls the merge
    model and POSTs when this changes from what it cached last time --
    otherwise both cost nothing, every single loop, for every visit that has
    not changed since it was last posted (which, once a visit is fully
    described, is forever).

    `sentence_entries`: time-ordered [(start_ms, sentence), ...] of every
    DONE segment's sentence(s) -- ignored (pass `[]`) when `is_null` is True,
    since a null row carries no sentences at all. Growing this list (a new
    segment finishing) or the visit's own end moving (a new segment joining
    it) both change the signature, which is exactly what should trigger a
    re-merge and re-post; anything else must not.
    """
    payload = {
        "visit_end": visit_end_iso,
        "sentences": [sentence for _, sentence in sentence_entries],
        "null": is_null,
    }
    canonical = json.dumps(payload, sort_keys=True, ensure_ascii=False)
    return hashlib.sha1(canonical.encode("utf-8")).hexdigest()


# =====================================================================
# Pure helpers -- live-status heartbeat (§2.8)
# =====================================================================

def make_media_index_getter(media_root: str, index_fn=index_media_files):
    """Defect #7 (review): returns a zero-argument getter that calls
    `index_fn` (index_media_files by default) AT MOST ONCE, memoizing the
    result for every subsequent call within this getter's lifetime --
    index_media_files walks ~11k files on exFAT and used to run every
    ~20s regardless of whether that loop iteration actually needed it at
    all (true almost every loop, since `visits` is non-empty as soon as any
    segment exists this session). Pulled out of main() as its own function
    so the memoization itself -- not just main()'s overall behavior -- is
    directly testable with a fake, counting `index_fn`.
    """
    cache: dict = {}

    def get() -> dict:
        if "value" not in cache:
            cache["value"] = index_fn(media_root)
        return cache["value"]

    return get


def find_visit_for_segment(visits, segment_start_ms: int) -> dict | None:
    """Which of `visits` a segment (by its own event_start, in ms) belongs
    to, or None if it belongs to none of them -- should not happen for a
    segment that came from the same `closed_events` build_visits(visits) was
    given, but this stays a plain lookup rather than assuming that."""
    for visit in visits:
        if any(event["start_ms"] == segment_start_ms for event in visit["events"]):
            return visit
    return None


def derive_live_status_visits(pending, visits, current_visit_start_ms=None) -> list:
    """Every visit with at least one segment still in `pending`, EXCEPT the
    one named by `current_visit_start_ms` (the visit main() is actively
    describing right now, tracked separately -- see LiveStatusState). Order
    follows `visits`' own order; dedupe_and_cap_visits handles the cap when
    this becomes part of a POST body."""
    pending_starts_ms = {iso_to_ms(segment["event_start"]) for segment in pending}
    queued = []
    for visit in visits:
        visit_segment_starts_ms = {event["start_ms"] for event in visit["events"]}
        if not (visit_segment_starts_ms & pending_starts_ms):
            continue
        if current_visit_start_ms is not None and visit["start_ms"] == current_visit_start_ms:
            continue
        queued.append(visit)
    return queued


def dedupe_and_cap_visits(visits, limit: int = LIVE_STATUS_MAX_QUEUED) -> list:
    """De-duplicates by `start_ms` (a visit's own identity) and caps at
    `limit`, preserving input order."""
    seen = set()
    result = []
    for visit in visits:
        if visit["start_ms"] in seen:
            continue
        seen.add(visit["start_ms"])
        result.append(visit)
        if len(result) >= limit:
            break
    return result


def build_live_status_body(object_id: int, updated_at_iso: str, server_state: str, paused,
                            current_visit, queued_visits, backlog: int, speed=None) -> dict:
    """The exact shape POSTed to /api/v1/camera/narrative/live-status
    (§2.8). Never carries a filename or any description text -- only visit
    boundaries and counters. `speed` (SpeedMeter.snapshot) is left out until
    there is one.
    """
    queued = dedupe_and_cap_visits(queued_visits)
    body = {
        "object_id": object_id,
        "updated_at": updated_at_iso,
        "server": server_state,
        "paused": paused,
        "current": (
            {
                "visit_start": visit_key_iso(current_visit),
                "visit_end": iso_from_ms(current_visit["end_ms"]),
                "started_at": current_visit["started_at"],
            }
            if current_visit else None
        ),
        "queued": [
            {"visit_start": visit_key_iso(visit), "visit_end": iso_from_ms(visit["end_ms"])}
            for visit in queued
        ],
        "backlog": backlog,
    }
    if speed is not None:
        body["speed"] = speed
    return body


# =====================================================================
# Pure helpers -- llama-server supervision (§2.2)
# =====================================================================

def build_llama_server_args(llama_exe: str, model: str, mmproj: str, port: int,
                             media_path: str, video_ffmpeg_dir: str) -> list:
    """The exact, verified argv from PLAN_LIVE_NARRATION.md §0.1. Every flag
    here was measured load-bearing; this stays one literal list rather than
    assembled from optional pieces, so a future edit that drops one is a
    visible diff, not a silently-missing default."""
    return [
        llama_exe,
        "-m", model,
        "--mmproj", mmproj,
        "--host", "127.0.0.1",
        "--port", str(port),
        "-ngl", "999",
        "--ctx-size", "32768",
        "-np", "1",
        "-fa", "on",
        "-ctk", "q8_0",
        "-ctv", "q8_0",
        "--media-path", media_path,
        "--video-ffmpeg-dir", video_ffmpeg_dir,
        "--video-fps", "1",
        "--image-max-tokens", "900",
        "--cache-ram", "0",
        "--ctx-checkpoints", "0",
        "-lm", "none",
        "--no-repack",
    ]


def backoff_delay_seconds(consecutive_failures: int) -> int:
    """30s, 60s, 120s, ... doubling, capped at 600s (10 minutes) -- §2.2's
    restart backoff. `consecutive_failures` is 0-based (0 -> 30s)."""
    return min(30 * (2 ** consecutive_failures), 600)


def find_llama_server_pid(port: int) -> int | None:
    """Impure: asks Win32_Process (via a PowerShell subprocess, since this
    process has no WMI binding of its own without third-party packages) for
    a llama-server.exe instance whose own command line names THIS port.

    Deliberately not a kill-by-name lookup: `.11` also runs llama-server on
    8734 (nightly batch) and 8735 (manual testing, §0.1) and this must never
    touch either -- "不许按进程名杀" is exactly this distinction.
    """
    try:
        completed = subprocess.run(
            ["powershell", "-NoProfile", "-Command",
             "Get-CimInstance Win32_Process -Filter \"Name='llama-server.exe'\" | "
             "Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"],
            capture_output=True, text=True, timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if completed.returncode != 0 or not completed.stdout.strip():
        return None
    try:
        parsed = json.loads(completed.stdout)
    except json.JSONDecodeError:
        return None
    entries = parsed if isinstance(parsed, list) else [parsed]
    port_marker = f"--port {port}"
    for entry in entries:
        command_line = entry.get("CommandLine") or ""
        if port_marker in command_line:
            return entry.get("ProcessId")
    return None


def stop_process(pid: int) -> None:
    subprocess.run(
        ["powershell", "-NoProfile", "-Command", f"Stop-Process -Id {pid} -Force -ErrorAction SilentlyContinue"],
        timeout=15,
    )


def llama_server_healthy(port: int, timeout: float = 2.0) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=timeout) as response:
            return response.status == 200
    except (urllib.error.URLError, OSError):
        return False


class LlamaServerSupervisor:
    """Owns the llama-server.exe child process this run started (if any).
    Never assumes it owns a pre-existing one -- see ensure_stopped_for_port,
    which is used at startup precisely because a leftover process from a
    previous run must be identified and stopped before a new one is started
    on the same port (§2.2)."""

    def __init__(self, args) -> None:
        self.args = args
        self.process: subprocess.Popen | None = None
        self.consecutive_failures = 0

    def ensure_stopped_for_port(self, port: int) -> None:
        pid = find_llama_server_pid(port)
        if pid is not None:
            print(f"llama-server: stopping pre-existing pid {pid} on port {port}", file=sys.stderr)
            stop_process(pid)

    def start(self) -> None:
        argv = build_llama_server_args(
            self.args.llama_exe, self.args.model, self.args.mmproj, self.args.port,
            self.args.work_dir_clips, self.args.ffmpeg_dir,
        )
        out_log = os.path.join(self.args.work_dir, "llama-server.out.log")
        err_log = os.path.join(self.args.work_dir, "llama-server.err.log")
        rotate_log_if_large(out_log)
        rotate_log_if_large(err_log)
        self.process = subprocess.Popen(
            argv,
            stdout=open(out_log, "ab"),
            stderr=open(err_log, "ab"),
            creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0),
        )

    def wait_until_ready(self, timeout_seconds: float = 300.0) -> bool:
        deadline = time.monotonic() + timeout_seconds
        while time.monotonic() < deadline:
            if self.process is not None and self.process.poll() is not None:
                return False
            if llama_server_healthy(self.args.port):
                return True
            time.sleep(1.0)
        return False

    def stop(self) -> None:
        if self.process is None:
            return
        try:
            self.process.send_signal(getattr(signal, "CTRL_BREAK_EVENT", signal.SIGTERM))
            self.process.wait(timeout=10)
        except Exception:
            try:
                self.process.terminate()
                self.process.wait(timeout=10)
            except Exception:
                self.process.kill()
        self.process = None


class LocalBackend:
    """The local llama-server as the cloud's fallback: started on first need,
    restarted on the §2.2 backoff when it dies or stops answering, and
    stopped the moment the cloud is tried again: the model is only ever on
    the GPU the live encoder shares while the narrator is in fallback (user,
    2026-10-07: "本机的GPU只有在fallback模式才可以加载推理模型，你别常驻")."""

    def __init__(self, supervisor: LlamaServerSupervisor, port: int):
        self.supervisor = supervisor
        self.port = port
        self.last_used = 0.0
        self.next_start_at = 0.0
        self.start_failures = 0

    def running(self) -> bool:
        return self.supervisor.process is not None and self.supervisor.process.poll() is None

    def ensure_ready(self) -> bool:
        self.last_used = time.monotonic()
        if self.running() and llama_server_healthy(self.port):
            return True
        if time.monotonic() < self.next_start_at:
            return False
        print("llama-server: starting (cloud unavailable)", file=sys.stderr)
        self.supervisor.stop()
        self.supervisor.ensure_stopped_for_port(self.port)
        self.supervisor.start()
        ready = self.supervisor.wait_until_ready(300.0)
        print(f"llama-server ready={ready}", file=sys.stderr)
        self.start_failures = 0 if ready else self.start_failures + 1
        self.next_start_at = 0.0 if ready else time.monotonic() + backoff_delay_seconds(self.start_failures - 1)
        self.last_used = time.monotonic()
        return ready

    def kill(self) -> None:
        """Live video needs the GPU now: end the server mid-request. It is
        started again, without backoff, the next time the cloud cannot help."""
        process = self.supervisor.process
        if process is not None and process.poll() is None:
            try:
                process.kill()
                print("llama-server: killed to give the GPU back to live video", file=sys.stderr)
            except OSError:
                pass

    def stop_outside_fallback(self) -> None:
        """Called on the main loop, which is also the only caller of the local
        path, so nothing is mid-request here."""
        if self.running():
            print("llama-server: stopping, the cloud is back", file=sys.stderr)
            self.supervisor.stop()


def rotate_log_if_large(path: str, max_bytes: int = 20 * 1024 * 1024) -> None:
    try:
        if os.path.exists(path) and os.path.getsize(path) > max_bytes:
            rotated = path + ".1"
            if os.path.exists(rotated):
                os.remove(rotated)
            os.rename(path, rotated)
    except OSError:
        pass


# =====================================================================
# Impure helpers -- resource metrics (§2.4.1)
# =====================================================================

def read_nvenc_session_count() -> int:
    try:
        completed = subprocess.run(
            ["nvidia-smi", "--query-gpu=encoder.stats.sessionCount", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=10,
        )
    except (OSError, subprocess.TimeoutExpired):
        # Unreadable is treated as "someone might be encoding" -- fails
        # towards pausing description, never towards silently loading the
        # GPU when this signal cannot be trusted.
        return 1
    if completed.returncode != 0 or not completed.stdout.strip():
        return 1
    try:
        return int(completed.stdout.strip().splitlines()[0].strip())
    except ValueError:
        return 1


def read_free_vram_mib() -> float:
    try:
        completed = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=10,
        )
    except (OSError, subprocess.TimeoutExpired):
        return 0.0
    if completed.returncode != 0 or not completed.stdout.strip():
        return 0.0
    try:
        return float(completed.stdout.strip().splitlines()[0].strip())
    except ValueError:
        return 0.0


class _MEMORYSTATUSEX(ctypes.Structure):
    _fields_ = [
        ("dwLength", ctypes.c_ulong),
        ("dwMemoryLoad", ctypes.c_ulong),
        ("ullTotalPhys", ctypes.c_ulonglong),
        ("ullAvailPhys", ctypes.c_ulonglong),
        ("ullTotalPageFile", ctypes.c_ulonglong),
        ("ullAvailPageFile", ctypes.c_ulonglong),
        ("ullTotalVirtual", ctypes.c_ulonglong),
        ("ullAvailVirtual", ctypes.c_ulonglong),
        ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
    ]


def read_available_phys_mib() -> float:
    if not sys.platform.startswith("win"):
        return 0.0
    stat = _MEMORYSTATUSEX()
    stat.dwLength = ctypes.sizeof(_MEMORYSTATUSEX)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):  # type: ignore[attr-defined]
        return 0.0
    return stat.ullAvailPhys / (1024 * 1024)


# =====================================================================
# Impure helpers -- dashboard HTTP (§0.3, §2.5.3, §2.8)
# =====================================================================

def read_ingest_token(token_file: str) -> str:
    with open(token_file, "r", encoding="utf-8") as handle:
        return handle.read().strip()


def build_dashboard_opener() -> urllib.request.OpenerDirector:
    """§0.3: `.11` must call the dashboard WITHOUT the system proxy, or the
    request's observed source address stops being home's real public
    egress. `ProxyHandler({})` is the stdlib way to force "no proxy" for
    just this opener, leaving every other urllib caller in this process
    unaffected."""
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def post_json(opener: urllib.request.OpenerDirector, url: str, token: str, body: dict, timeout: float = 30.0) -> bool:
    """Returns True on a 2xx response, False on any failure. Never raises --
    callers queue a failed POST for retry rather than crash the poll loop.
    The token and the body's own text fields are never included in any log
    line this function prints."""
    data = json.dumps(body).encode("utf-8")
    request = urllib.request.Request(
        url, data=data, method="POST",
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}", "User-Agent": "HomeEnergyCameraVLM/1.0"},
    )
    try:
        with opener.open(request, timeout=timeout) as response:
            return 200 <= response.status < 300
    except (urllib.error.HTTPError, urllib.error.URLError, OSError) as error:
        print(f"WARN: POST {url.rsplit('/', 1)[-1]} failed: {error}", file=sys.stderr)
        return False


class GpuContention:
    """go2rtc's push that an encoded live tier is being held back by the GPU
    (apps/go2rtc/internal/nvenc/contention.go). Description yields only then,
    never merely because someone is watching: the request in flight is
    dropped at once and no new one starts until go2rtc sends the all-clear.

    Dropping is closing the request's socket from the thread that received
    the push. On `.11` that wakes the blocked recv() immediately (measured
    2026-10-07; shutdown() alone does not). Closing alone does NOT free the
    GPU: llama-server only notices the disconnect before multimodal prefill
    starts; once it is encoding the frames it finishes the whole prompt
    (a real 21 s clip kept the GPU 43-45 s after the drop, measured
    2026-10-07). So `on_drop` -- LocalBackend.kill -- ends the process.
    """

    DROPPED = object()

    def __init__(self, on_drop=None):
        self._lock = threading.Lock()
        self._drop_lock = threading.Lock()
        self._sock = None
        self.on_drop = on_drop
        self.contended = False
        self.cleared = threading.Event()
        self.cleared.set()

    def attach(self, sock) -> bool:
        """False (and nothing attached) if the GPU is already contended."""
        with self._lock:
            if self.contended:
                return False
            self._sock = sock
            return True

    def detach(self) -> None:
        with self._lock:
            self._sock = None

    def set(self, contended: bool) -> bool:
        """Returns whether a request in flight was dropped.

        When contended is True, on_drop() is always called even if no HTTP
        request socket is currently attached (e.g. llama-server is starting up
        and loading weights into VRAM, or sitting idle between clips), so the
        GPU is released immediately for the live encoder.
        """
        with self._lock:
            self.contended = contended
            sock, self._sock = (self._sock, None) if contended else (None, self._sock)
            (self.cleared.clear if contended else self.cleared.set)()
        if not contended:
            return False
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass
        if self.on_drop is not None:
            with self._drop_lock:
                with self._lock:
                    still_contended = self.contended
                if still_contended:
                    self.on_drop()
        return sock is not None


class ContentionForwarder:
    """Passes each contention push on, unchanged, to a second listener (the
    YOLO marker: go2rtc's gpu_contention_url takes only one address and it is
    this process's). One daemon thread sends them in arrival order, so a
    "cleared" can never overtake the "contended" before it. Best effort: a short
    timeout, a bounded queue, every failure swallowed -- the narrator never
    waits on, or is affected by, the other side. No URL: nothing is started.
    """

    TIMEOUT_SECONDS = 2.0

    def __init__(self, url):
        self.url = url
        self.failures = 0
        self._queue = queue.Queue(maxsize=32)
        if url:
            threading.Thread(target=self._run, daemon=True).start()

    def forward(self, body: bytes) -> None:
        if not self.url:
            return
        try:
            self._queue.put_nowait(body)
        except queue.Full:
            self.failures += 1

    def _run(self) -> None:
        while True:
            body = self._queue.get()
            try:
                request = urllib.request.Request(self.url, data=body, headers={"Content-Type": "application/json"}, method="POST")
                with urllib.request.urlopen(request, timeout=self.TIMEOUT_SECONDS) as response:
                    response.read()
            except Exception as error:  # best effort by design; nothing here may reach the narrator
                self.failures += 1
                if self.failures == 1:
                    print(f"WARN: forwarding gpu contention failed: {error}", file=sys.stderr)


def serve_gpu_contention(port: int, contention: GpuContention, forward_url=None) -> ContentionForwarder:
    """127.0.0.1-only endpoint go2rtc posts {"contended": bool, "reason": str}
    to. Runs on its own daemon thread for the life of the process. With
    `forward_url` every valid push is also passed on to it (ContentionForwarder)."""
    import http.server

    forwarder = ContentionForwarder(forward_url)

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != "/gpu-contention":
                self.send_response(404)
                self.end_headers()
                return
            try:
                length = int(self.headers.get("Content-Length") or 0)
                raw_body = self.rfile.read(length)
                report = json.loads(raw_body.decode("utf-8"))
                contended = bool(report["contended"])
            except (ValueError, KeyError, TypeError):
                self.send_response(400)
                self.end_headers()
                return
            forwarder.forward(raw_body)
            was = contention.contended
            dropped = contention.set(contended)
            if contended != was or dropped:
                print(f"gpu contention: {'on' if contended else 'cleared'} ({str(report.get('reason', ''))[:80]})"
                      f"{'; description request dropped' if dropped else ''}", file=sys.stderr)
            self.send_response(204)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return forwarder


def parse_http_response(raw: bytes) -> tuple:
    """(status, body) of a complete HTTP/1.1 response read until the server
    closed the connection; de-chunks a chunked body."""
    head, _, body = raw.partition(b"\r\n\r\n")
    lines = head.split(b"\r\n")
    status = int(lines[0].split(b" ", 2)[1])
    if any(line.lower().startswith(b"transfer-encoding:") and b"chunked" in line.lower() for line in lines[1:]):
        decoded, rest = b"", body
        while rest:
            size_line, _, rest = rest.partition(b"\r\n")
            size = int(size_line.split(b";", 1)[0] or b"0", 16)
            if size == 0:
                break
            decoded, rest = decoded + rest[:size], rest[size + 2:]
        body = decoded
    return status, body


def describe_clip(port: int, relative_filename: str, clip_duration_seconds: float, contention: GpuContention):
    """One request, one staged clip -- defect #3 (review): a long segment now
    calls this once PER SELECTED CHUNK (not just the first), so `timeout` and
    §2.4.3's frame-count budget are both sized to `clip_duration_seconds`,
    the chunk actually being sent, never the original recording's full
    length.

    Returns the sentence, None on failure, or GpuContention.DROPPED when a
    GPU-contention push cut it. A raw socket rather than urllib/http.client:
    their reads go through makefile(), whose reference keeps close() from
    another thread from taking effect until the read returns by itself."""
    if contention.contended:
        return GpuContention.DROPPED
    body = json.dumps(build_segment_request_body(relative_filename)).encode("utf-8")
    deadline = time.monotonic() + segment_request_timeout_seconds(clip_duration_seconds)
    try:
        sock = socket.create_connection(("127.0.0.1", port), timeout=10)
    except OSError as error:
        print(f"WARN: segment description request failed: {error}", file=sys.stderr)
        return None
    if not contention.attach(sock):
        sock.close()
        return GpuContention.DROPPED
    try:
        sock.sendall((f"POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
                      f"Content-Type: application/json\r\nContent-Length: {len(body)}\r\n"
                      "Connection: close\r\n\r\n").encode("ascii") + body)
        received = []
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("no complete response within the request timeout")
            sock.settimeout(remaining)
            chunk = sock.recv(65536)
            if not chunk:
                break
            received.append(chunk)
        status, raw = parse_http_response(b"".join(received))
        if status != 200:
            print(f"WARN: segment description request failed: HTTP {status}", file=sys.stderr)
            return None
        content = (json.loads(raw.decode("utf-8"))["choices"][0]["message"]["content"] or "").strip()
        return content or None
    except (KeyError, IndexError, ValueError, OSError) as error:
        if contention.contended:
            return GpuContention.DROPPED
        print(f"WARN: segment description request failed: {error}", file=sys.stderr)
        return None
    finally:
        contention.detach()
        sock.close()


def read_chat_stream(lines, on_delta, first_token_seconds: float | None = None,
                     idle_seconds: float | None = None, on_streaming=None, clock=time.monotonic) -> tuple:
    """Folds an OpenAI-style chat-completions SSE stream (`lines`: the raw
    response, line by line) into (answer text, usage), calling
    `on_delta(text, usage)` as each piece arrives. SiliconFlow puts the
    cumulative usage on every chunk (measured 2026-10-07), so the last one
    seen is the request's total.

    Two clocks, never a total: `first_token_seconds` bounds the wait for the
    first piece, `idle_seconds` the gap between pieces after it (a slow
    answer that keeps coming is not cut). `on_streaming()` is called once,
    when the first piece arrives, so the caller can switch the socket's own
    read timeout from the first to the second. Lines that carry no piece
    (keep-alives) do not count as progress. Raises FirstTokenTimeout before
    the first piece, TimeoutError for a stall after it."""
    parts, usage = [], {}
    started = last_piece = clock()
    streaming = False
    for raw in lines:
        now = clock()
        if not streaming and first_token_seconds is not None and now - started > first_token_seconds:
            raise FirstTokenTimeout(f"no first token in {first_token_seconds:g}s")
        if streaming and idle_seconds is not None and now - last_piece > idle_seconds:
            raise TimeoutError("the answer stalled")
        line = (raw.decode("utf-8") if isinstance(raw, bytes) else raw).strip()
        if not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if data == "[DONE]":
            break
        chunk = json.loads(data)
        if isinstance(chunk.get("usage"), dict):
            usage = chunk["usage"]
        for choice in chunk.get("choices") or []:
            delta = (choice.get("delta") or {}).get("content")
            if delta:
                if not streaming:
                    streaming = True
                    if on_streaming is not None:
                        on_streaming()
                last_piece = clock()
                parts.append(delta)
                on_delta(delta, usage)
    return "".join(parts), usage


def set_response_read_timeout(response, seconds: float) -> None:
    """Changes the read timeout of an open urllib response's socket."""
    response.fp.raw._sock.settimeout(seconds)


class RequestFeed:
    """Every cloud request's progress -- waiting for budget, sent, streaming
    its answer, done or failed -- for the dashboard's live Qwen panel. The
    request threads write it; `drain` hands the pusher only what changed
    since the last push, the answer as the slice appended since then, so
    each word crosses the public link once. Finished requests are kept
    (the newest `keep_finished`) so the panel can show what just happened."""

    FIELDS = ("id", "kind", "subject_start", "frames", "state", "opened_at", "sent_at", "first_token_at",
              "updated_at", "prompt_tokens", "completion_tokens")

    def __init__(self, keep_finished: int = 24):
        self.lock = threading.Lock()
        self.requests = {}
        self.changed = set()
        self.finished = []
        self.keep_finished = keep_finished
        self.ids = itertools.count(1)

    def open(self, kind: str, subject_ms: int | None, frames: int) -> int:
        now = int(time.time() * 1000)
        with self.lock:
            request_id = next(self.ids)
            self.requests[request_id] = {
                "id": request_id, "kind": kind, "subject_start": iso_from_ms(subject_ms) if subject_ms else None,
                "frames": frames, "state": "waiting", "opened_at": now, "sent_at": None, "first_token_at": None,
                "updated_at": now, "prompt_tokens": None, "completion_tokens": None, "text": "", "pushed": 0,
            }
            self.changed.add(request_id)
        return request_id

    def update(self, request_id: int, **fields) -> None:
        with self.lock:
            record = self.requests.get(request_id)
            if record is None:
                return
            if fields.get("text") == "":
                record["pushed"] = 0  # a retry starts its answer over
            record.update(fields, updated_at=int(time.time() * 1000))
            self.changed.add(request_id)
            if fields.get("state") in ("done", "failed"):
                self.finished.append(request_id)
                while len(self.finished) > self.keep_finished:
                    self.requests.pop(self.finished.pop(0), None)

    def append(self, request_id: int, delta: str, usage: dict) -> None:
        with self.lock:
            record = self.requests.get(request_id)
            if record is None:
                return
            now = int(time.time() * 1000)
            record["text"] += delta
            record["state"] = "streaming"
            record["first_token_at"] = record["first_token_at"] or now
            record["prompt_tokens"] = usage.get("prompt_tokens", record["prompt_tokens"])
            record["completion_tokens"] = usage.get("completion_tokens", record["completion_tokens"])
            record["updated_at"] = now
            self.changed.add(request_id)

    def drain(self) -> list:
        with self.lock:
            events = []
            for request_id in sorted(self.changed):
                record = self.requests.get(request_id)
                if record is None:
                    continue
                event = {field: record[field] for field in self.FIELDS}
                event["text_offset"] = record["pushed"]
                event["text"] = record["text"][record["pushed"]:]
                record["pushed"] = len(record["text"])
                events.append(event)
            self.changed.clear()
            return events

    def resend(self, request_ids) -> None:
        """A push failed: these go again next time, answer from the start."""
        with self.lock:
            for request_id in request_ids:
                if request_id in self.requests:
                    self.requests[request_id]["pushed"] = 0
                    self.changed.add(request_id)


class CloudBackend:
    """SiliconFlow's OpenAI-style chat endpoint. Any failure -- network, HTTP
    error, empty answer -- returns None and backs the cloud off on the §2.2
    schedule, during which every request goes to the local server instead.
    The key is read once and only ever placed in the Authorization header."""

    def __init__(self, url: str, model: str, key: str, frame_width: int,
                 tokens_per_minute: int, requests_per_minute: int,
                 first_token_seconds: float = CLOUD_FIRST_TOKEN_SECONDS,
                 idle_seconds: float = CLOUD_IDLE_SECONDS,
                 retry_pauses=CLOUD_TRANSIENT_RETRY_SECONDS):
        self.url = url
        self.retry_pauses = tuple(retry_pauses)
        self.first_token_seconds = first_token_seconds
        self.idle_seconds = idle_seconds
        self.model = model
        self.key = key
        self.frame_width = frame_width
        self.frame_height = round(frame_width * 9 / 16)
        self.budget = TokenBucket(int(tokens_per_minute * CLOUD_BUDGET_FRACTION),
                                  int(requests_per_minute * CLOUD_BUDGET_FRACTION))
        self.max_frames = cloud_max_frames(CLOUD_MAX_REQUEST_TOKENS, self.frame_width, self.frame_height)
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self.failures = 0
        self.retried = 0  # transient failures retried in the cloud (each charged again)
        self.feed = None  # a RequestFeed once main() pushes to the dashboard
        self.retry_at = 0.0
        self.max_chunks_note = None

    def available(self) -> bool:
        return time.monotonic() >= self.retry_at

    def _send(self, data: bytes, estimate: int, reserve: int, priority: float,
              feed_id: int | None, timing: dict) -> tuple:
        """One streamed request through the rate budget, a 429 waited out in
        place. Returns (answer, usage, budget entry); `timing["waited"]`
        accumulates the seconds spent waiting for the budget, even when the
        request fails. Raises FirstTokenTimeout when no piece of the answer
        came within self.first_token_seconds of the request being sent."""
        first_token_seconds, idle_seconds = self.first_token_seconds, self.idle_seconds
        for attempt in range(CLOUD_RATE_LIMITED_RETRIES + 1):
            asked = time.monotonic()
            entry = self.budget.acquire(estimate, reserve, priority)
            timing["waited"] += time.monotonic() - asked
            if feed_id is not None:
                self.feed.update(feed_id, state="sent", sent_at=int(time.time() * 1000))
            request = urllib.request.Request(self.url, data=data, method="POST", headers={
                "Content-Type": "application/json", "Authorization": f"Bearer {self.key}"})
            streaming = []  # filled when the first piece arrives
            try:
                # The clocks start here, after the budget let it go.
                with self.opener.open(request, timeout=first_token_seconds) as response:
                    on_delta = (lambda delta, usage: self.feed.append(feed_id, delta, usage)) if feed_id is not None \
                        else (lambda delta, usage: None)

                    def on_streaming():
                        streaming.append(True)
                        set_response_read_timeout(response, idle_seconds)

                    answer, usage = read_chat_stream(response, on_delta, first_token_seconds, idle_seconds, on_streaming)
                    return answer, usage, entry
            except urllib.error.HTTPError as error:
                # The account's own limiter counts differently from ours;
                # its 429 means "wait", not "the cloud is down". The rejected
                # request stays charged: our bucket was ahead of theirs, and
                # the extra charge is what slows it back down. Its body names
                # the limit (RPM/TPM/...), the only way to know which.
                if error.code != 429 or attempt == CLOUD_RATE_LIMITED_RETRIES:
                    raise
                try:
                    reason = error.read()[:200].decode("utf-8", "replace")
                except OSError:
                    reason = ""
                print(f"cloud: 429 ({reason}), waiting for the rate budget", file=sys.stderr)
                time.sleep(10)
            except (TimeoutError, urllib.error.URLError) as error:
                # A socket timeout before any piece came is what
                # read_chat_stream reports too: the first token never arrived.
                timed_out = isinstance(error, TimeoutError) or isinstance(error.reason, TimeoutError)
                if timed_out and not streaming and not isinstance(error, FirstTokenTimeout):
                    raise FirstTokenTimeout(f"no first token in {first_token_seconds:g}s") from error
                raise

    def _chat(self, kind: str, body: dict, estimate: int, reserve: int = 0,
              priority: float = 0.0, subject_ms: int | None = None) -> str | None:
        """`subject_ms`: the recording (or visit) this request is about, for
        the live panel."""
        if estimate > CLOUD_MAX_REQUEST_TOKENS:
            # Callers fit their input first; this is the last line, never the plan.
            print(f"WARN: cloud {kind} request not sent: ~{estimate} tokens is over the "
                  f"{CLOUD_MAX_REQUEST_TOKENS} cap (model context {CLOUD_MODEL_CONTEXT_TOKENS})", file=sys.stderr)
            return None
        data = json.dumps({**body, "stream": True}).encode("utf-8")
        frames = sum(1 for part in body["messages"][0]["content"] if isinstance(part, dict)
                     and part.get("type") == "image_url") if isinstance(body["messages"][0]["content"], list) else 0
        feed_id = self.feed.open(kind, subject_ms, frames) if self.feed is not None else None
        pauses = list(self.retry_pauses)
        while True:
            started = time.monotonic()
            timing = {"waited": 0.0}
            try:
                answer, usage, entry = self._send(data, estimate, reserve, priority, feed_id, timing)
                if isinstance(usage.get("total_tokens"), int):
                    self.budget.settle(entry, usage["total_tokens"])
                content = answer.strip()
                if not content:
                    raise ValueError("empty answer")
            except (urllib.error.HTTPError, urllib.error.URLError, KeyError, IndexError, ValueError, OSError) as error:
                detail = f"HTTP {error.code}" if isinstance(error, urllib.error.HTTPError) else str(error)
                # A rejected request (bad key, bad body) will not get better by
                # waiting, nor will one that already waited its whole allowance
                # for a first token; anything else is retried here before
                # giving up. The time shown leaves out the wait for the budget.
                rejected = isinstance(error, urllib.error.HTTPError) and 400 <= error.code < 500
                took = (f"waited {timing['waited']:.1f}s, "
                        f"failed after {time.monotonic() - started - timing['waited']:.1f}s")
                if pauses and not rejected and not isinstance(error, FirstTokenTimeout):
                    pause = pauses.pop(0)
                    self.retried += 1
                    print(f"cloud: {kind} {frames}f {took} "
                          f"({detail[:120]}); retrying in {pause}s", file=sys.stderr)
                    if feed_id is not None:
                        self.feed.update(feed_id, state="waiting", text="", first_token_at=None)
                    time.sleep(pause)
                    continue
                self.retry_at = time.monotonic() + backoff_delay_seconds(self.failures)
                self.failures += 1
                print(f"cloud: {kind} {frames}f {took} ({detail[:120]})", file=sys.stderr)
                print(f"WARN: cloud request failed ({detail[:120]}); local fallback, cloud retried in "
                      f"{self.retry_at - time.monotonic():.0f}s", file=sys.stderr)
                if feed_id is not None:
                    self.feed.update(feed_id, state="failed")
                return None
            self.failures = 0
            print(f"cloud: {kind} {frames}f waited {timing['waited']:.1f}s, answered in "
                  f"{time.monotonic() - started - timing['waited']:.1f}s, "
                  f"{usage.get('total_tokens')} tokens ({usage.get('completion_tokens')} out)", file=sys.stderr)
            if feed_id is not None:
                self.feed.update(feed_id, state="done", prompt_tokens=usage.get("prompt_tokens"),
                                 completion_tokens=usage.get("completion_tokens"))
            return content

    def describe_frames(self, jpeg_frames, clip_duration_seconds: float, priority: float = 0.0) -> str | None:
        """`priority`: the recording's start (ms) -- newest goes first."""
        jpeg_frames = [jpeg_frames[i] for i in select_evenly_spaced(len(jpeg_frames), self.max_frames)]
        body = build_cloud_segment_body(self.model, jpeg_frames)
        estimate = cloud_segment_token_estimate(len(jpeg_frames), self.frame_width, self.frame_height)
        return self._chat("segment", body, estimate,
                          reserve=CLOUD_MERGE_RESERVE_TOKENS, priority=priority,
                          subject_ms=int(priority) if priority else None)

    def summarize_day(self, described) -> str | None:
        """The day's roll-up, text only, over its visits' summaries; ahead of every segment."""
        described = fit_text_rows(described, lambda row: row["summary"])
        body = {"model": self.model, **build_daily_summary_body(described), "enable_thinking": False}
        estimate = text_request_token_estimate(row["summary"] for row in described)
        return self._chat("daily", body, estimate, priority=math.inf,
                          subject_ms=described[0]["start_ms"] if described else None)

    def describe_block(self, text: str, subject_ms: int | None = None) -> str | None:
        """One time block of the day's activity summary (daily_facts.ACTIVITY_BLOCK_PROMPT over the block's
        visit sentences), text only, ahead of every segment. None when the request itself failed."""
        body = daily_facts.build_request_body(self.model, daily_facts.ACTIVITY_BLOCK_PROMPT, text, daily_facts.TASK_MAX_TOKENS)
        estimate = text_request_token_estimate([daily_facts.ACTIVITY_BLOCK_PROMPT, text])
        return self._chat("daily", body, estimate, priority=math.inf, subject_ms=subject_ms)

    def merge(self, sentence_entries) -> str | None:
        """Ahead of every segment; runs on a TextJobs thread."""
        sentence_entries = fit_text_rows(sentence_entries, lambda entry: entry[1])
        body = build_cloud_merge_body(self.model, sentence_entries)
        estimate = text_request_token_estimate(sentence for _, sentence in sentence_entries)
        return self._chat("merge", body, estimate, priority=math.inf,
                          subject_ms=sentence_entries[0][0] if sentence_entries else None)


def extract_frames(ffmpeg: str, clip_path: str, width: int) -> list:
    """The clip's frames at 1 fps (llama-server's own --video-fps 1), scaled
    to `width`, as JPEG bytes in time order; [] if ffmpeg fails."""
    try:
        completed = subprocess.run(
            [ffmpeg, "-hide_banner", "-loglevel", "error", "-i", clip_path,
             "-vf", f"fps=1,scale={width}:-2", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "pipe:1"],
            capture_output=True, timeout=120,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        print(f"WARN: frame extraction failed: {error}", file=sys.stderr)
        return []
    if completed.returncode != 0:
        print(f"WARN: frame extraction failed: {completed.stderr.decode('utf-8', 'replace')[-200:]}", file=sys.stderr)
        return []
    return split_jpeg_stream(completed.stdout)


def describe_segment_in_cloud(cloud, ffmpeg: str, clips_dir: str, source_path: str, plan: dict,
                              chunk_seconds: int, duration_seconds: float, done_indices, frame_width: int,
                              wake: threading.Event, priority: float = 0.0) -> dict:
    """One recording on a cloud worker thread: stage it, describe every chunk
    not already done. Touches no shared state but the cloud's own rate
    budget; the main loop applies the result. `wake` tells it a result is in;
    `priority` (the recording's start, ms) orders it in the budget's queue.

    Returns {"staged": [index, ...], "sentences": {"index": sentence},
    "spans": [(started, finished, video_seconds)], "cloud_failed": bool,
    "unreadable": bool} -- cloud_failed keeps what is done without spending
    an attempt (the GPU takes over); unreadable (ffmpeg produced no frames)
    spends one, as a broken recording would locally."""
    out = {"staged": [], "sentences": {}, "spans": [], "cloud_failed": False, "unreadable": False}
    staged = []
    try:
        staged = stage_segment(ffmpeg, source_path, clips_dir, plan)
        out["staged"] = [chunk["index"] for chunk in staged]
        for chunk in staged:
            if str(chunk["index"]) in done_indices or _shutdown_requested:
                continue
            clip_duration = chunk_duration_seconds(plan, chunk["index"], duration_seconds, chunk_seconds)
            started = time.monotonic()
            frames = extract_frames(ffmpeg, os.path.join(clips_dir, chunk["filename"]), frame_width)
            if not frames:
                out["unreadable"] = True
                break
            sentence = cloud.describe_frames(frames, clip_duration, priority)
            if sentence is None:
                out["cloud_failed"] = True
                break
            out["sentences"][str(chunk["index"])] = sentence
            out["spans"].append((started, time.monotonic(), clip_duration))
    finally:
        cleanup_staged_files(clips_dir, staged)
        wake.set()
    return out


def apply_cloud_result(record: dict, result: dict, segment_start_ms: int, chunk_seconds: int) -> bool:
    """Folds describe_segment_in_cloud's result into the segment's record.
    Returns whether the attempt is only a checkpoint (no attempt spent)."""
    completed = record.setdefault("completed_chunks", {})
    completed.update(result["sentences"])
    if result["sentences"] and "cloud" not in record.setdefault("backends", []):
        record["backends"].append("cloud")
    if result["cloud_failed"] or (_shutdown_requested and not result["unreadable"]):
        return True
    staged = [str(index) for index in result["staged"]]
    if staged and not result["unreadable"] and all(index in completed for index in staged):
        record["sentences"] = combine_chunk_sentences(
            [(segment_start_ms + int(index) * chunk_seconds * 1000, sentence) for index, sentence in completed.items()])
        record["status"] = "done"
    else:
        record["attempts"] = record.get("attempts", 0) + 1
        record["status"] = "failed" if record["attempts"] >= MAX_ATTEMPTS else "pending"
    return False


def record_missing_recording(queue, key: str, record: dict, now_ms: int) -> bool:
    """A recording that could not be read (absent from the media index, or no
    frames out of it) is retried, and after MAX_ATTEMPTS of these in a row is
    'gone' -- finished, not failed (see SegmentQueue.finish_missing). Returns
    whether it is gone."""
    record["updated_at"] = iso_from_ms(now_ms)
    record["status"] = "pending"
    gone = queue.finish_missing(key, record, int(time.time() * 1000), MAX_ATTEMPTS)
    if gone:
        print(f"queue: {key} is gone (no readable recording {MAX_ATTEMPTS} attempts in a row); not retried",
              file=sys.stderr)
    return gone


def merge_visit_sentences(args, sentence_entries) -> str | None:
    """Cloud first; the local server only if it is already up -- a merge is
    never worth starting it for, since fallback_join covers a miss."""
    cloud = getattr(args, "cloud", None)
    if cloud is not None and cloud.available():
        merged = cloud.merge(sentence_entries)
        if merged:
            return merged
    local = getattr(args, "local", None)
    if local is not None and local.running():
        return merge_visit_sentences_over_http(args.port, sentence_entries)
    return None


def merge_visit_sentences_over_http(port: int, sentence_entries) -> str | None:
    body = build_merge_request_body(sentence_entries)
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/v1/chat/completions",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            payload = json.loads(response.read().decode("utf-8"))
        content = (payload["choices"][0]["message"]["content"] or "").strip()
        return content or None
    except (urllib.error.HTTPError, urllib.error.URLError, KeyError, json.JSONDecodeError, OSError) as error:
        print(f"WARN: visit merge request failed: {error}", file=sys.stderr)
        return None


# =====================================================================
# Impure helpers -- staging / thumbnails (ffmpeg)
# =====================================================================

def stage_segment(ffmpeg: str, source_path: str, clips_dir: str, plan: dict) -> list:
    """Copies or splits `source_path` into `clips_dir` per `plan`
    (plan_segment_staging's output). Returns, in time order, one
    `{"index": int, "filename": str}` per chunk actually meant to be sent --
    `filename` a basename relative to `clips_dir` (llama-server's own
    --media-path). `index` is the chunk's 0-based position within the WHOLE
    original recording (always 0 for "copy" mode, since that chunk IS the
    whole recording) -- defect #3 (review): every caller needs this to
    compute that chunk's own start time (segment start + index*chunk_seconds)
    now that every selected chunk gets its own request, not just the first.
    """
    token = uuid.uuid4().hex[:12]
    if plan["mode"] == "copy":
        name = f"{token}.mkv"
        shutil.copyfile(source_path, os.path.join(clips_dir, name))
        return [{"index": 0, "filename": name}]

    pattern = os.path.join(clips_dir, f"{token}_%03d.mkv")
    subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-i", source_path,
         "-c", "copy", "-map", "0:v:0", "-f", "segment",
         "-segment_time", str(plan["segment_time"]), "-reset_timestamps", "1", pattern],
        capture_output=True, timeout=120,
    )
    selected = []
    for index in plan["selected_indices"]:
        name = f"{token}_{index:03d}.mkv"
        if os.path.exists(os.path.join(clips_dir, name)):
            selected.append({"index": index, "filename": name})
    return selected


def cleanup_staged_files(clips_dir: str, staged) -> None:
    """Removes every staged clip after a segment's requests are done,
    success or failure alike. `staged`: stage_segment's own return shape (a
    list of `{"index", "filename"}` dicts), or a plain list of filenames --
    either is accepted so a caller holding just the names it actually sent
    does not need to reconstruct the dict shape."""
    for entry in staged:
        name = entry["filename"] if isinstance(entry, dict) else entry
        try:
            os.remove(os.path.join(clips_dir, name))
        except OSError:
            pass


def extract_visit_thumbnail(ffmpeg: str, source_path: str, target_path: str, timeout: float = 30) -> bool:
    """The visit's first segment, 1 second in -- same extraction narrate_visits.py
    uses for its own per-visit thumbnail, kept as a separate call (not
    imported) because that function also base64-encodes for a chat request,
    which this does not need."""
    try:
        result = subprocess.run(
            [ffmpeg, "-hide_banner", "-loglevel", "error", "-ss", "1", "-i", source_path,
             "-frames:v", "1", "-vf", "scale=896:-2", "-y", target_path],
            capture_output=True, timeout=timeout,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return result.returncode == 0 and os.path.exists(target_path) and os.path.getsize(target_path) > 0


# =====================================================================
# main()
# =====================================================================

def parse_args(argv=None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--file-db", default=r"D:\cctv\AgentDVR\Media\XML\fileDB.db3")
    parser.add_argument("--media-root", default=r"D:\cctv\AgentDVR\Media\WebServerRoot\Media\video")
    parser.add_argument("--object-id", type=int, default=2)
    parser.add_argument("--llama-exe", default=r"D:\tools\camera-vlm\llama.cpp\bin\llama-server.exe")
    parser.add_argument("--model", default=r"D:\tools\camera-vlm\models\Qwen3.5-4B-Q4_K_M.gguf")
    parser.add_argument("--mmproj", default=r"D:\tools\camera-vlm\models\mmproj-Qwen3.5-4B-F16.gguf")
    parser.add_argument("--port", type=int, default=LIVE_LLAMA_PORT_DEFAULT)
    parser.add_argument("--ffmpeg", default=r"D:\uD\ffmpeg.exe")
    parser.add_argument("--ffmpeg-dir", default=r"D:\uD")
    parser.add_argument("--work-dir", default=r"D:\tools\camera-vlm\live")
    parser.add_argument("--thumbnail-dir", default=r"D:\tools\camera-vlm\thumbnails")
    parser.add_argument("--dashboard-base-url", required=True)
    parser.add_argument("--ingest-token-file", default=r"C:\tools\camera-vlm\ingest-token.txt")
    parser.add_argument("--since", required=True, help="ISO instant; the switch-over moment, see PLAN_LIVE_NARRATION.md §2.7")
    parser.add_argument("--queue-db", default=r"C:\tools\camera-vlm\segment-queue.db3")
    parser.add_argument("--poll-seconds", type=int, default=20)
    parser.add_argument("--status-seconds", type=int, default=10)
    parser.add_argument("--chunk-seconds", type=int, default=50)
    parser.add_argument("--cloud-chunk-seconds", type=int, default=CLOUD_CHUNK_SECONDS_DEFAULT)
    parser.add_argument("--max-chunks", type=int, default=12)
    parser.add_argument("--gpu-contention-port", type=int, default=8739,
                        help="127.0.0.1 port go2rtc's nvenc gpu_contention_url posts to")
    parser.add_argument("--forward-contention-url", default=None,
                        help="optional: also POST every gpu-contention push, unchanged, to this URL (best effort, background thread)")
    parser.add_argument("--pause-while-encoding", dest="pause_while_encoding", action="store_true", default=True)
    parser.add_argument("--no-pause-while-encoding", dest="pause_while_encoding", action="store_false")
    parser.add_argument("--model-version", default="qwen3.5-4b-q4_k_m+mmproj-f16+video-1fps-900")
    parser.add_argument("--cloud-key-file", default=r"C:\tools\camera-vlm\siliconflow-key.txt",
                        help="SiliconFlow API key; missing or empty file: local server only")
    parser.add_argument("--cloud-url", default=CLOUD_URL_DEFAULT)
    parser.add_argument("--cloud-model", default=CLOUD_MODEL_DEFAULT)
    parser.add_argument("--cloud-frame-width", type=int, default=CLOUD_FRAME_WIDTH)
    parser.add_argument("--cloud-tpm", type=int, default=CLOUD_TPM_DEFAULT)
    parser.add_argument("--cloud-rpm", type=int, default=CLOUD_RPM_DEFAULT)
    parser.add_argument("--marks-dir", default=r"D:\tools\camera-yolo\marks",
                        help="yolo_marker's marks-<day>.json: the day summaries from DAILY_H2_SINCE on wait for a complete one")
    parser.add_argument("--daily-dry-run", nargs=2, metavar=("FROM", "TO"),
                        help="write the H2 day summaries of these days (YYYY-MM-DD) to --daily-dry-run-output with the real "
                             "cloud and the real queue, post nothing, change nothing, then exit")
    parser.add_argument("--daily-dry-run-output", default=None, help="default: <work-dir>/daily-dry-run.json")
    parser.add_argument("--cloud-concurrency", type=int, default=CLOUD_CONCURRENCY_DEFAULT,
                        help="recordings described in the cloud at once; the shared TPM/RPM window paces them")
    args = parser.parse_args(argv)
    args.work_dir_clips = os.path.join(args.work_dir, "clips")
    args.cloud_model_version = f"siliconflow:{args.cloud_model}+jpeg{args.cloud_frame_width}-1fps"
    return args


def read_cloud_key(path: str) -> str:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return handle.read().strip()
    except OSError:
        return ""


class TimestampedStream:
    """Wraps a text stream so every line written to it starts with the UTC
    time (2026-10-31: the log had none, so when a failure happened could not
    be told). The one place that is done: main() puts it on sys.stderr, and
    every print(..., file=sys.stderr) in the program goes through it."""

    def __init__(self, stream, clock=lambda: datetime.now(timezone.utc)):
        self.stream = stream
        self.clock = clock
        self.at_line_start = True
        self.lock = threading.Lock()

    def write(self, text: str) -> int:
        with self.lock:
            out = []
            for piece in text.splitlines(keepends=True):
                if self.at_line_start:
                    out.append(self.clock().strftime("%Y-%m-%dT%H:%M:%SZ "))
                out.append(piece)
                self.at_line_start = piece.endswith("\n")
            self.stream.write("".join(out))
        return len(text)

    def flush(self) -> None:
        self.stream.flush()

    def __getattr__(self, name):
        return getattr(self.stream, name)


_shutdown_requested = False


def _handle_shutdown_signal(signum, frame) -> None:
    global _shutdown_requested
    _shutdown_requested = True


def run_daily_dry_run(args) -> int:
    """--daily-dry-run: the whole production path of the H2 roll-up (marks files, the usual, blocks, one request
    per block, the check) for each day, the result in a file. No journal, no batch, no post, no llama-server,
    nothing written to the queue. A day whose requests fail is asked again, as the live loop would, until a
    block would fall back."""
    cloud_key = read_cloud_key(args.cloud_key_file)
    if not cloud_key:
        print("FATAL: no cloud key", file=sys.stderr)
        return 2
    cloud = CloudBackend(args.cloud_url, args.cloud_model, cloud_key, args.cloud_frame_width, args.cloud_tpm, args.cloud_rpm)
    queue = SegmentQueue(args.queue_db)
    output = args.daily_dry_run_output or os.path.join(args.work_dir, "daily-dry-run.json")
    first, last = args.daily_dry_run
    report = {}
    day = first
    while day <= last:
        inputs = activity_inputs(args.marks_dir, queue, day,
                                 lambda d: queue.unsettled_between(*shanghai_day_window(d), MAX_ATTEMPTS) > 0)
        entry = {"skipped": "marks file missing or not complete"} if inputs is None else None
        if entry is None and not inputs["rows"]:
            entry = {"skipped": "no described visits"}
        attempts = 0
        while entry is None:
            attempts += 1
            result = activity_summary(cloud, day, inputs)
            if result is not None:
                entry = {"attempts": attempts, "summary": result["summary"], "blocks": result["blocks"],
                         "counts": result["counts"], "differences": result["differences"],
                         "marks_signature": inputs["marks_signature"], "baseline_days": sorted(inputs["previous"])}
        report[day] = entry
        with open(output, "w", encoding="utf-8") as handle:
            json.dump(report, handle, ensure_ascii=False, indent=1)
        print(f"dry run {day}: {'skipped (' + entry['skipped'] + ')' if 'skipped' in entry else str(entry['counts'])}",
              file=sys.stderr)
        day = next_day(day)
    print(f"dry run done: {len(report)} day(s) in {output}", file=sys.stderr)
    return 0


def main(argv=None) -> int:
    args = parse_args(argv)
    if not isinstance(sys.stderr, TimestampedStream):
        sys.stderr = TimestampedStream(sys.stderr)
    if args.daily_dry_run:
        return run_daily_dry_run(args)
    os.makedirs(args.work_dir, exist_ok=True)
    os.makedirs(args.work_dir_clips, exist_ok=True)
    os.makedirs(args.thumbnail_dir, exist_ok=True)

    signal.signal(signal.SIGTERM, _handle_shutdown_signal)
    signal.signal(signal.SIGINT, _handle_shutdown_signal)
    if hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, _handle_shutdown_signal)

    # Viewing alone never pauses description; only go2rtc reporting that the
    # GPU is making an encoded tier stutter does (GpuContention).
    contention = GpuContention()
    if args.pause_while_encoding:
        serve_gpu_contention(args.gpu_contention_port, contention, args.forward_contention_url)

    queue = SegmentQueue(args.queue_db)
    migrate_state_file(args.work_dir, queue)
    state = default_state(args.since)

    opener = build_dashboard_opener()
    token = read_ingest_token(args.ingest_token_file)

    supervisor = LlamaServerSupervisor(args)
    supervisor.ensure_stopped_for_port(args.port)
    local = LocalBackend(supervisor, args.port)
    contention.on_drop = local.kill
    cloud_key = read_cloud_key(args.cloud_key_file)
    cloud = CloudBackend(args.cloud_url, args.cloud_model, cloud_key, args.cloud_frame_width,
                         args.cloud_tpm, args.cloud_rpm) if cloud_key else None
    args.cloud, args.local = cloud, local
    print(f"description backend: {'cloud ' + args.cloud_model + ', local fallback' if cloud else 'local only'}",
          file=sys.stderr)
    if cloud is None:
        local.ensure_ready()
    speed = SpeedMeter()

    def backends_ready() -> bool:
        return (cloud is not None and cloud.available()) or local.running()

    # Defect #5 (review): the heartbeat POST moves to its own daemon thread,
    # reading this lock-protected snapshot rather than being driven by (and
    # therefore silenced by) the main loop's own request/gate-wait timing.
    live_status = LiveStatusState()
    live_status.update(server_state="ready" if backends_ready() else "starting")
    heartbeat_stop = threading.Event()
    heartbeat_thread = threading.Thread(
        target=heartbeat_loop, args=(opener, args, token, live_status, heartbeat_stop), daemon=True,
    )
    heartbeat_thread.start()
    if cloud is not None:
        cloud.feed = RequestFeed()
        threading.Thread(target=push_feed_loop, args=(opener, args, token, cloud.feed, uuid.uuid4().hex,
                                                      heartbeat_stop), daemon=True).start()
    discovery_stop = threading.Event()
    discovery_wake = threading.Event()
    discovery_ready = threading.Event()

    def discover_forever():
        while not discovery_stop.is_set():
            try:
                rows, last_id = discover_queue_segments(args.file_db, args.object_id, args.since,
                                                       int(queue.meta("last_id", "0")), queue.waiting_ids())
                queue.enqueue(rows)
                queue.set_meta("last_id", last_id)
                counts = queue.counts()
                live_status.update(backlog=counts.get("pending", 0) + counts.get("retry", 0))
                if rows:
                    discovery_wake.set()
                discovery_ready.set()
            except Exception as error:
                print(f"WARN: queue discovery failed: {error}", file=sys.stderr)
            discovery_stop.wait(args.poll_seconds)

    discovery_thread = threading.Thread(target=discover_forever, daemon=True)
    discovery_thread.start()
    discovery_ready.wait(30)

    # Cloud requests run concurrently (the shared rate window paces them);
    # results are folded into state and the queue only on this thread.
    executor = concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.cloud_concurrency),
                                                     thread_name_prefix="cloud")
    in_flight: dict = {}  # event_start -> (future, context)
    # Merges and the day's roll-up: their own threads, collected by the loop.
    text_jobs = TextJobs(wake=discovery_wake)

    try:
        while not _shutdown_requested:
            loop_start = time.monotonic()
            now_ms = int(time.time() * 1000)

            # §2.2's restart-on-failure now happens on demand, inside
            # LocalBackend.ensure_ready, with the same backoff; out of
            # fallback, the local server is stopped to free the GPU.
            if cloud is not None and cloud.available():
                local.stop_outside_fallback()

            touched_ms = []  # recordings whose visits need this loop's catalog
            for key in [k for k, (future, _) in in_flight.items() if future.done()]:
                future, context = in_flight.pop(key)
                record = context["record"]
                try:
                    result = future.result()
                except Exception as error:  # a bug on the worker must not lose the task
                    print(f"WARN: cloud worker failed: {error!r}", file=sys.stderr)
                    result = {"staged": [], "sentences": {}, "spans": [], "cloud_failed": True, "unreadable": False}
                for started, finished, seconds in result["spans"]:
                    speed.record(started, finished, seconds, "cloud")
                checkpoint = apply_cloud_result(record, result, context["start_ms"], context["chunk_seconds"])
                record["updated_at"] = iso_from_ms(int(time.time() * 1000))
                state["segments"][key] = record
                if result["unreadable"] and not checkpoint:
                    record_missing_recording(queue, key, record, int(time.time() * 1000))
                else:
                    queue.finish_attempt(key, record, int(time.time() * 1000), checkpoint=checkpoint)
                touched_ms.append(context["start_ms"])
            live_status.update(server_state="ready" if backends_ready() else "starting",
                               speed=speed.snapshot(time.monotonic()))

            # `state` is a small recent cache of the queue; all pending work,
            # completed-task identities and published visits live in SQLite.
            state = prune_old_state(state, now_ms)
            window_start_iso, window_end_iso = compute_discovery_window(state["since"], now_ms)
            selected = queue.next_task(now_ms, exclude=in_flight.keys())
            centers = touched_ms + [iso_to_ms(key) for key in in_flight]
            if selected:
                centers.append(iso_to_ms(selected["event_start"]))
            window_start_ms = iso_to_ms(window_start_iso)
            discovered = queue.catalog(window_start_iso, window_end_iso)
            outstanding = queue.outstanding(window_start_iso, window_end_iso)
            # The oldest recording of the window is a centre too: its visit may
            # have begun before the window did, and cut at the window's edge it
            # would be keyed (by its start) differently on every loop.
            if discovered:
                centers.append(min(iso_to_ms(row["event_start"]) for row in discovered))
            for center in set(centers):
                span_start, span_end = center - SEGMENT_REACH_MS, center + SEGMENT_REACH_MS
                if center - VISIT_TOLERANCE_MS - SEGMENT_REACH_MS < window_start_ms:
                    rows, span_start, span_end = catalog_whole_visit(queue.catalog, center)
                    discovered += rows
                outstanding += queue.outstanding(iso_from_ms(span_start), iso_from_ms(span_end))
            discovered = list({r["event_start"]: r for r in discovered}.values())
            queue.hydrate(state, discovered)
            for key, (_, context) in in_flight.items():
                state["segments"][key] = context["record"]  # still being described; hydrate's copy is older
            pending = list({r["event_start"]: r for r in outstanding}.values())

            closed_events = [
                {"filename": segment["filename"], "start_ms": iso_to_ms(segment["event_start"]),
                 "end_ms": iso_to_ms(segment["event_end"]),
                 "alert": bool(segment.get("contains_alert")) or bool(segment.get("contains_ai_alert"))}
                for segment in discovered if segment.get("size_bytes", 0) > 0
            ]
            visits = build_visits(closed_events)
            queue.load_visits(state, [visit_key_iso(v) for v in visits])

            # Defect #7 (review): built at most once per loop iteration, and
            # only the first time this loop actually asks for it -- see
            # make_media_index_getter's own comment.
            get_media_index = make_media_index_getter(args.media_root)

            # --- describe up to one segment per loop iteration; the next
            # iteration (poll-seconds later) picks up wherever this leaves
            # off, which is what keeps the resource gate re-checked between
            # every single request rather than only once per batch. ---
            # --- the cloud: keep up to --cloud-concurrency recordings in
            # flight, newest first; the rate window, not this loop, paces them.
            if cloud is not None and cloud.available():
                while len(in_flight) < args.cloud_concurrency and not _shutdown_requested:
                    task = queue.next_task(int(time.time() * 1000), exclude=in_flight.keys())
                    if task is None:
                        break
                    prepared = prepare_segment(state, task, args, cloud, now_ms)
                    record = prepared["record"]
                    source_path = get_media_index().get(task["filename"])
                    if source_path is None:
                        record_missing_recording(queue, task["event_start"], record, now_ms)
                        continue
                    future = executor.submit(
                        describe_segment_in_cloud, cloud, args.ffmpeg, args.work_dir_clips, source_path,
                        prepared["plan"], prepared["chunk_seconds"], prepared["duration"],
                        set(record.get("completed_chunks", {})), args.cloud_frame_width, discovery_wake,
                        iso_to_ms(task["event_start"]))
                    in_flight[task["event_start"]] = (future, {**prepared, "started_at": iso_from_ms(int(time.time() * 1000))})
                selected = None  # the local path below only runs while the cloud is backed off

            current_visit_start_ms = None
            if in_flight:
                newest = max(in_flight)
                owning_visit = find_visit_for_segment(visits, iso_to_ms(newest))
                current_visit_start_ms = owning_visit["start_ms"] if owning_visit else None
                live_status.update(current={**owning_visit, "started_at": in_flight[newest][1]["started_at"]}
                                   if owning_visit else None)
            elif selected is None:
                live_status.update(current=None)

            if selected:
                segment = selected
                prepared = prepare_segment(state, segment, args, cloud, now_ms)
                segment_start_ms, duration_seconds = prepared["start_ms"], prepared["duration"]
                chunk_seconds, plan, record = prepared["chunk_seconds"], prepared["plan"], prepared["record"]
                owning_visit = find_visit_for_segment(visits, segment_start_ms)
                current_visit_start_ms = owning_visit["start_ms"] if owning_visit else None
                source_path = get_media_index().get(segment["filename"])
                checkpointed = False
                queue_finished = False
                if source_path is None:
                    record_missing_recording(queue, segment["event_start"], record, now_ms)
                    queue_finished = True
                else:
                    # Defect #3 (review): every SELECTED chunk gets its own
                    # request now, not just the first -- a long segment used
                    # to be described from its first ~58s only, the rest
                    # silently never sent at all.
                    staged = stage_segment(args.ffmpeg, source_path, args.work_dir_clips, plan)
                    completed_chunks = record.setdefault("completed_chunks", {})
                    chunk_sentences: list = [(segment_start_ms + int(index) * chunk_seconds * 1000, sentence)
                                             for index, sentence in completed_chunks.items()]
                    abandoned = False
                    try:
                        for chunk in staged:
                            if str(chunk["index"]) in completed_chunks:
                                continue
                            if _shutdown_requested:
                                break
                            clip_duration = chunk_duration_seconds(plan, chunk["index"], duration_seconds, chunk_seconds)
                            frame_count = frame_count_for_request(clip_duration, chunk_seconds)
                            sentence, backend, started = None, "cloud", time.monotonic()
                            if cloud is not None and cloud.available():
                                # The cloud does not touch the GPU, so neither
                                # the resource gate nor live's contention push
                                # applies to it.
                                if owning_visit is not None:
                                    live_status.update(current={**owning_visit, "started_at": iso_from_ms(int(time.time() * 1000))})
                                frames = extract_frames(args.ffmpeg, os.path.join(args.work_dir_clips, chunk["filename"]),
                                                        args.cloud_frame_width)
                                sentence = cloud.describe_frames(frames, clip_duration) if frames else None
                                live_status.update(current=None)
                            if sentence is None:
                                backend = "local"
                                if not local.ensure_ready():
                                    checkpointed = True  # neither backend can take it now; no attempt consumed
                                    abandoned = True
                                    break
                            # §2.4.1: the gate is re-checked before EVERY
                            # request, not just once for the whole segment --
                            # a long segment's later chunks must see a live
                            # nvidia-smi/memory reading, not the reading from
                            # whenever the first chunk started.
                            waited_seconds = 0.0
                            while backend == "local" and not _shutdown_requested:
                                newer = queue.next_task(int(time.time() * 1000))
                                if newer and newer["event_start"] > segment["event_start"]:
                                    checkpointed = True
                                    abandoned = True
                                    break
                                # "encoding" now means go2rtc reported the GPU
                                # making live stutter, not that an encoder
                                # merely exists (GpuContention).
                                ok, reason = resource_gate_ok(
                                    1 if contention.contended else 0, read_available_phys_mib(), read_free_vram_mib(),
                                    frame_count=frame_count, pause_while_encoding=args.pause_while_encoding,
                                )
                                if ok:
                                    break
                                live_status.update(current=None, paused=reason)
                                # Defect #4 (review): only memory/vram ever
                                # time out this wait -- an "encoding" pause
                                # can legitimately run as long as someone is
                                # watching a live stream.
                                if should_abandon_gate_wait(reason, waited_seconds):
                                    print(f"WARN: resource gate blocked by '{reason}' for over "
                                          f"{GATE_MAX_WAIT_SECONDS}s; skipping this segment for this loop, "
                                          "no attempt consumed", file=sys.stderr)
                                    abandoned = True
                                    break
                                if reason == "encoding":
                                    contention.cleared.wait(15)  # the all-clear push wakes it at once
                                else:
                                    time.sleep(15)
                                waited_seconds += 15
                            if abandoned or _shutdown_requested:
                                break
                            if backend == "local":
                                live_status.update(paused=None)
                                # Defect #5: `current` is set BEFORE the request
                                # starts and cleared right after, so the
                                # heartbeat thread can post "describing" for the
                                # entire real duration of this request, not just
                                # at the moment the outer loop happens to tick.
                                if owning_visit is not None:
                                    live_status.update(current={**owning_visit, "started_at": iso_from_ms(int(time.time() * 1000))})
                                started = time.monotonic()
                                sentence = describe_clip(args.port, chunk["filename"], clip_duration, contention)
                                local.last_used = time.monotonic()
                                live_status.update(current=None)
                            if sentence is GpuContention.DROPPED:
                                # Cut for live: keep what is done, no attempt
                                # consumed; the gate holds until the all-clear.
                                checkpointed = True
                                abandoned = True
                                break
                            if sentence:
                                speed.record(started, time.monotonic(), clip_duration, backend)
                                live_status.update(speed=speed.snapshot(time.monotonic()))
                                if backend not in record.setdefault("backends", []):
                                    record["backends"].append(backend)
                                chunk_start_ms = segment_start_ms + chunk["index"] * chunk_seconds * 1000
                                chunk_sentences.append((chunk_start_ms, sentence))
                                completed_chunks[str(chunk["index"])] = sentence
                                queue.finish_attempt(segment["event_start"], record, int(time.time() * 1000), checkpoint=True)
                            newer = queue.next_task(int(time.time() * 1000))
                            if should_preempt_after_chunk(segment["event_start"], newer, staged, completed_chunks):
                                checkpointed = True
                                abandoned = True
                                break
                    finally:
                        cleanup_staged_files(args.work_dir_clips, staged)
                        live_status.update(current=None, paused=None)

                    if not abandoned:
                        combined = combine_chunk_sentences(sorted(chunk_sentences))
                        if combined:
                            record["sentences"] = combined
                            record["status"] = "done"
                        else:
                            record["attempts"] = record.get("attempts", 0) + 1
                            record["status"] = "failed" if record["attempts"] >= MAX_ATTEMPTS else "pending"
                        record["updated_at"] = iso_from_ms(now_ms)
                if not queue_finished:
                    queue.finish_attempt(segment["event_start"], record, int(time.time() * 1000), checkpoint=checkpointed)

            pending = [r for r in pending if state["segments"].get(r["event_start"], {}).get("status") != "done"]

            live_status.update(
                queued=derive_live_status_visits(pending, visits, current_visit_start_ms),
                backlog=sum(queue.counts().get(s, 0) for s in ("pending", "retry")),
            )

            ingest_visits(opener, args.dashboard_base_url, token, args, state, queue, visits, pending, get_media_index,
                          text_jobs)

            # A finished day's roll-up, before any older day's clips.
            try:
                run_daily_step(args, queue, int(time.time() * 1000), text_jobs)
            except Exception as error:  # the day is tried again next loop; segments must go on
                print(f"WARN: daily summary step failed: {error!r}", file=sys.stderr)

            flush_outbox(opener, args.dashboard_base_url, token, queue)

            elapsed = time.monotonic() - loop_start
            discovery_wake.wait(max(0.0, args.poll_seconds - elapsed))
            discovery_wake.clear()
    finally:
        executor.shutdown(wait=False, cancel_futures=True)
        text_jobs.shutdown()
        heartbeat_stop.set()
        discovery_stop.set()
        discovery_thread.join(timeout=5)
        supervisor.stop()
        queue.close()
    return 0


def prepare_segment(state: dict, segment: dict, args, cloud, now_ms: int) -> dict:
    """The per-recording setup both paths share: its chunk plan (shortened
    to fit one cloud request when the cloud is in use) and its state record,
    with chunk results from a different chunk length discarded."""
    start_ms = iso_to_ms(segment["event_start"])
    duration = max(0.0, (iso_to_ms(segment["event_end"]) - start_ms) / 1000)
    chunk_seconds, max_chunks = args.chunk_seconds, args.max_chunks
    if cloud is not None:
        chunk_seconds, max_chunks = cloud_chunk_plan(args.cloud_chunk_seconds, args.max_chunks, cloud.max_frames)
    record = state["segments"].setdefault(segment["event_start"], {
        "filename_hash": filename_hash(segment["filename"]), "status": "pending",
        "sentences": [], "attempts": 0, "updated_at": iso_from_ms(now_ms),
    })
    if record.get("chunk_seconds", args.chunk_seconds) != chunk_seconds:
        # Chunk indices from a different chunk length name different
        # stretches of the recording.
        record["completed_chunks"] = {}
    record["chunk_seconds"] = chunk_seconds
    if record.get("status") == "failed":
        record["attempts"] = 0  # retry cycles never discard a task
    return {"start_ms": start_ms, "duration": duration, "chunk_seconds": chunk_seconds,
            "plan": plan_segment_staging(duration, chunk_seconds, max_chunks), "record": record}


def should_preempt_after_chunk(event_start, newer, staged, completed_chunks):
    # A finished segment must be published even if a newer recording arrived
    # during inference; otherwise continuous arrivals can prevent any output.
    return bool(newer and newer["event_start"] > event_start
                and any(str(chunk["index"]) not in completed_chunks for chunk in staged))


def read_legacy_state(path: str) -> tuple:
    """(posted, thumbnails, unsent) from a retired state.json. ValueError when
    the file is not UTF-8, not JSON, or not shaped like what the narrator wrote."""
    with open(path, "r", encoding="utf-8") as handle:
        data = json.load(handle)
    if not isinstance(data, dict):
        raise ValueError("not a JSON object")
    posted, thumbnails, pending = data.get("posted", {}), data.get("thumbnails", {}), data.get("pending_posts", [])
    if not (isinstance(posted, dict) and all(isinstance(v, dict) for v in posted.values())
            and isinstance(thumbnails, dict) and isinstance(pending, list)
            and all(isinstance(item, list) and len(item) == 2 and isinstance(item[0], str)
                    and isinstance(item[1], dict) and isinstance(item[1].get("event_start"), str)
                    for item in pending)):
        raise ValueError("unexpected shape")
    return posted, thumbnails, [(item[0], item[1]) for item in pending]


def migrate_state_file(work_dir: str, queue) -> None:
    """ONLY FOR UPGRADING FROM state.json (plan PLAN_NARRATOR_POWERLOSS, 2026-10-21);
    delete this function, read_legacy_state and SegmentQueue.import_legacy_state
    once no install still has the file.

    state.json was a second copy of what the queue stores, plus the unsent
    POSTs. If one is still here its content is imported into the queue and it
    is renamed .migrated-<UTC>; one that cannot be read (a power cut left it
    full of zero bytes) is renamed .unreadable-<UTC>. Neither is deleted and
    neither is read again."""
    path = os.path.join(work_dir, "state.json")
    if not os.path.exists(path):
        return
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    try:
        legacy = read_legacy_state(path)
    except ValueError as error:  # UnicodeDecodeError and JSONDecodeError are ValueErrors
        os.replace(path, f"{path}.unreadable-{stamp}")
        print(f"WARN: state.json could not be read ({error}); renamed to state.json.unreadable-{stamp}, "
              "the queue database is the only record", file=sys.stderr)
        return
    queue.import_legacy_state(*legacy)
    os.replace(path, f"{path}.migrated-{stamp}")
    print(f"state.json imported into the queue database; renamed to state.json.migrated-{stamp}", file=sys.stderr)


# =====================================================================
# The day's roll-up (user, 2026-10-07): "优先级是最新>一天的总结>旧的 ...
# 现在----昨天的小视频总结---昨天的全天总结---前天的小视频总结---前天的全天总结"
# =====================================================================
#
# The nightly batch (run-narrative-batch.ps1, 03:00) used to write it, at a
# fixed hour, whether or not the day's clips had been described -- with a
# backlog they had not -- and in live mode only through the LOCAL server,
# which since the cloud switch runs only in fallback: no daily line was
# written after 2026-09-26. Now this process writes it, the moment a past
# day's last clip is settled and before any older day's clips; the batch is
# still what decides the day's status and posts it (its fault/quiet/active
# rules stay in one place), handed the summary through the live journal.

SHANGHAI = timezone(timedelta(hours=8))


def shanghai_day(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, SHANGHAI).strftime("%Y-%m-%d")


def shanghai_day_window(day: str) -> tuple:
    """(start, end) ISO instants of an Asia/Shanghai calendar day."""
    start = datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=SHANGHAI)
    as_ms = lambda moment: int(moment.timestamp() * 1000)  # noqa: E731
    return iso_from_ms(as_ms(start)), iso_from_ms(as_ms(start + timedelta(days=1)))


def previous_day(day: str) -> str:
    return (datetime.strptime(day, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")


def next_daily_day(today: str, since_day: str, unsettled, needs_summary) -> str | None:
    """The day whose roll-up is due now, or None. Newest first, from
    yesterday back to `since_day`; a day's turn comes once none of its own
    clips is left to describe, and before any older day's. Today's clips --
    "现在", which keep arriving and always go first anyway -- hold nothing up."""
    day = previous_day(today)
    while day >= since_day:
        if unsettled(day):
            return None
        if needs_summary(day):
            return day
        day = previous_day(day)
    return None


def daily_signature(day_visits, marks_signature: str | None = None) -> str:
    """What the roll-up was made from: a change (a visit described later) makes it due again.
    From DAILY_H2_SINCE on the day's YOLO marks are part of it (their file's own signature)."""
    visits = [(key, posted.get("summary")) for key, posted in day_visits]
    material = json.dumps(visits if marks_signature is None else [visits, marks_signature], ensure_ascii=False)
    return hashlib.sha256(material.encode("utf-8")).hexdigest()[:16]


# The day summaries of these days on are the H2 ones (docs/plans/PLAN-2026-11-07-daily-summary-h2-rollout.md):
# what people did, block by block, from the YOLO marks of the day. Earlier days keep the one-or-two-sentence
# summary they have.
DAILY_H2_SINCE = "2026-10-23"
DAILY_REQUEST_ERRORS = {}   # day -> roll-up attempts that met a failed request (cleared when the day is written)
DAILY_BLOCK_ANSWERS = {}    # (day, request text) -> the answer already paid for, so a retried day asks only what is left


def read_marks_file(marks_dir: str, day: str):
    """yolo_marker's marks-<day>.json, or None when it is missing or unreadable."""
    try:
        with open(os.path.join(marks_dir, f"marks-{day}.json"), encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return None


def next_day(day: str) -> str:
    return (datetime.strptime(day, "%Y-%m-%d") + timedelta(days=1)).strftime("%Y-%m-%d")


def activity_inputs(marks_dir: str, queue, day: str, unsettled):
    """What the H2 roll-up of `day` is made from, or None while the day's marks file is missing or not
    complete (yolo_marker has not finished the day's recordings). The usual (the previous
    BASELINE_DAYS days) leaves out a day without a complete marks file or whose visits are not all
    described yet, with a line on stderr. Queue access: main loop thread only."""
    files = {}
    probe = previous_day(day)
    for _ in range(daily_facts.BASELINE_DAYS):
        probe = previous_day(probe)
    while probe <= next_day(day):
        files[probe] = read_marks_file(marks_dir, probe)
        probe = next_day(probe)
    own = files[day]
    if own is None or not own.get("complete"):
        return None
    previous = {}
    probe = previous_day(day)
    for _ in range(daily_facts.BASELINE_DAYS):
        marks_file = files[probe]
        if marks_file is None or not marks_file.get("complete"):
            print(f"daily: {day}: the usual leaves out {probe} (no complete marks file)", file=sys.stderr)
        elif unsettled(probe):
            print(f"daily: {day}: the usual leaves out {probe} (visits not all described yet)", file=sys.stderr)
        else:
            rows = day_visit_rows(queue, probe)
            if rows:
                previous[probe] = rows
        probe = previous_day(probe)
    records = [mark for marks_file in files.values() if marks_file for mark in marks_file["marks"]]
    return {"rows": day_visit_rows(queue, day), "previous": previous, "marks": daily_facts.person_marks_from_export(records),
            "marks_signature": own["signature"]}


def activity_summary(cloud, day: str, inputs: dict):
    """daily_facts.activity_roll_up with the cloud as `ask`, one request per block. A block answer is
    kept in DAILY_BLOCK_ANSWERS while the day is unwritten. None when a request failed (the day is tried
    again after DAILY_RETRY_MS; after DAILY_REQUEST_ERRORS_MAX such attempts a block whose request keeps
    failing falls back to its own sentence). Logs counts, never a sentence."""
    def ask(text):
        if (day, text) not in DAILY_BLOCK_ANSWERS:
            answer = cloud.describe_block(text, subject_ms=int(inputs["rows"][0]["start"].timestamp() * 1000))
            if answer is None:
                return None
            DAILY_BLOCK_ANSWERS[(day, text)] = answer
        return DAILY_BLOCK_ANSWERS[(day, text)]

    errors = DAILY_REQUEST_ERRORS.get(day, 0)
    result = daily_facts.activity_roll_up(inputs["rows"], inputs["previous"], inputs["marks"], ask, errors)
    if result["request_error"]:
        DAILY_REQUEST_ERRORS[day] = errors + 1
        print(f"WARN: daily summary for {day}: a block request failed (attempt {errors + 1} of "
              f"{daily_facts.DAILY_REQUEST_ERRORS_MAX} before a block falls back)", file=sys.stderr)
        return None
    for key in [key for key in DAILY_BLOCK_ANSWERS if key[0] == day]:
        del DAILY_BLOCK_ANSWERS[key]
    DAILY_REQUEST_ERRORS.pop(day, None)
    counts = result["counts"]
    print(f"daily: {day} activity summary {len(result['summary'])} chars, {len(result['blocks'])} block(s): "
          f"model {counts['model']}, code {counts['code']}, fallback {counts['fallback']}"
          + (f", {errors} earlier attempt(s) met a request error" if errors else ""), file=sys.stderr)
    return result


# A day whose roll-up failed (cloud, or the batch's post) is tried again after
# this long, not on every 20 s loop.
DAILY_RETRY_MS = 10 * 60 * 1000
DAILY_RETRY_AT = {}


def _day_visits(queue, day: str) -> list:
    """[(visit, posted record or {})] for the day's visits as grouped now."""
    start, end = shanghai_day_window(day)
    events = [{"filename": row["filename"], "start_ms": iso_to_ms(row["event_start"]),
               "end_ms": iso_to_ms(row["event_end"]),
               "alert": bool(row.get("contains_alert")) or bool(row.get("contains_ai_alert"))}
              for row in queue.catalog(start, end) if row.get("size_bytes", 0) > 0]
    cached = dict(queue.visits_between(start, end))
    return [(visit, cached.get(visit_key_iso(visit), {})) for visit in build_visits(events)]


def day_visits_of(queue, day: str) -> list:
    """[(visit key, posted record or {})] for the day's visits as grouped now.
    Not the visit cache as it stands: a visit's key is its first recording,
    and keys that grouping has since merged away stay cached (2026-10-06 held
    1,135 cached keys for a day of far fewer visits)."""
    return [(visit_key_iso(visit), posted) for visit, posted in _day_visits(queue, day)]


def day_visit_rows(queue, day: str) -> list:
    """The day's described visits as daily_facts rows (start, end, summary), in start order."""
    rows = [{"start": daily_facts.parse_iso(iso_from_ms(visit["start_ms"])),
             "end": daily_facts.parse_iso(iso_from_ms(visit["end_ms"])), "summary": posted["summary"]}
            for visit, posted in _day_visits(queue, day) if posted.get("summary")]
    return sorted(rows, key=lambda row: row["start"])


def run_daily_step(args, queue, now_ms: int, jobs: "TextJobs") -> None:
    """Never waits for the cloud: collects a roll-up that has finished, and
    submits the next due day's to `jobs` -- the model call, the journal file
    and the batch's post (a subprocess of up to 10 minutes) all run there.
    The queue is touched only here, on the main loop's thread."""
    for day, job in list(jobs.daily.items()):
        if not job.future.done():
            continue
        del jobs.daily[day]
        try:
            written = job.future.result()
        except Exception as error:  # the day is tried again after DAILY_RETRY_MS
            print(f"WARN: daily summary for {day} failed: {error!r}", file=sys.stderr)
            continue
        if written:
            DAILY_RETRY_AT.pop(day, None)
            queue.set_meta(f"daily:{day}", job.signature)
            print(f"daily: {day} written from {job.context} described visit(s)", file=sys.stderr)

    since_day = shanghai_day(iso_to_ms(args.since))

    def unsettled(day):
        return queue.unsettled_between(*shanghai_day_window(day), MAX_ATTEMPTS) > 0

    def needs_summary(day):
        visits = day_visits_of(queue, day)
        if day < DAILY_H2_SINCE:
            return queue.meta(f"daily:{day}") != daily_signature(visits)
        own = read_marks_file(args.marks_dir, day)
        if own is None or not own.get("complete"):
            return False  # nothing to write until yolo_marker has the whole day; older days are not held up
        return queue.meta(f"daily:{day}") != daily_signature(visits, own["signature"])

    day = next_daily_day(shanghai_day(now_ms), since_day, unsettled, needs_summary)
    if day is None or day in jobs.daily or now_ms < DAILY_RETRY_AT.get(day, 0):
        return  # one roll-up per day at a time; the answer of the one under way is collected above
    DAILY_RETRY_AT[day] = now_ms + DAILY_RETRY_MS  # cleared by success
    # A visit still marked interim here is one whose own merge never came (a
    # recording of it fails every time); its joined sentences stand in, and
    # the roll-up is redone if its summary changes later (the signature).
    day_visits = day_visits_of(queue, day)
    described = [{"start_ms": iso_to_ms(key), "summary": posted["summary"]}
                 for key, posted in day_visits if posted.get("summary")]
    if described:
        cloud = getattr(args, "cloud", None)
        if cloud is None or not cloud.available():
            return  # text only, but still the model's: waits for the cloud to come back
    if day >= DAILY_H2_SINCE:
        inputs = activity_inputs(args.marks_dir, queue, day, unsettled)
        if inputs is None:
            return
        jobs.submit(jobs.daily, day, daily_signature(day_visits, inputs["marks_signature"]), len(described),
                    write_activity_roll_up, args, day, day_visits, inputs, jobs.post_daily)
        return
    jobs.submit(jobs.daily, day, daily_signature(day_visits), len(described),
                write_daily_roll_up, args, day, day_visits, described, jobs.post_daily)


def write_daily_roll_up(args, day: str, day_visits, described, post_daily) -> bool:
    """One day's roll-up on a TextJobs thread: the model's summary (when any
    visit was described), the journal file, the batch's post. Whether the day
    was written."""
    summary = None
    if described:
        cloud = getattr(args, "cloud", None)
        if cloud is None or not cloud.available():
            return False
        summary = cloud.summarize_day(described)
        if summary is None:
            return False
    return write_journal_and_post(args, day, day_visits, summary, post_daily)


def write_activity_roll_up(args, day: str, day_visits, inputs: dict, post_daily) -> bool:
    """write_daily_roll_up for a day from DAILY_H2_SINCE on: the summary is the H2 one."""
    summary = None
    if inputs["rows"]:
        cloud = getattr(args, "cloud", None)
        if cloud is None or not cloud.available():
            return False
        result = activity_summary(cloud, day, inputs)
        if result is None:
            return False
        summary = result["summary"]
    return write_journal_and_post(args, day, day_visits, summary, post_daily)


def write_journal_and_post(args, day: str, day_visits, summary, post_daily) -> bool:
    journal_dir = os.path.join(args.work_dir, "daily")
    os.makedirs(journal_dir, exist_ok=True)
    journal = {"visits": [{"event_start": key, "summary": posted.get("summary")} for key, posted in day_visits],
               "daily_summary": summary}
    with open(os.path.join(journal_dir, f"visits-{day}.json"), "w", encoding="utf-8") as handle:
        json.dump(journal, handle, ensure_ascii=False)
    return post_daily(args, day, journal_dir)


def post_daily_through_batch(args, day: str, journal_dir: str) -> bool:
    """run-narrative-batch.ps1 in live mode for `day`: it decides the day's
    status and posts it, with the roll-up from the journal written above."""
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "run-narrative-batch.ps1")
    try:
        completed = subprocess.run(
            ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
             "-DashboardBaseUrl", args.dashboard_base_url, "-IngestTokenFile", args.ingest_token_file,
             "-Date", day, "-LiveVisitsDir", journal_dir],
            capture_output=True, timeout=600)
    except (OSError, subprocess.TimeoutExpired) as error:
        print(f"WARN: daily batch for {day} did not run: {error}", file=sys.stderr)
        return False
    output = completed.stdout.decode("utf-8", "replace").strip().splitlines()
    result = {}
    for line in reversed(output):
        try:
            result = json.loads(line)
            break
        except ValueError:
            continue
    if completed.returncode != 0 or result.get("deferred") is not False:
        print(f"WARN: daily batch for {day} exited {completed.returncode}: "
              # PowerShell's own errors come in the console code page (GBK on .11), not UTF-8.
              f"{(result or {}).get('reason') or completed.stderr.decode('mbcs' if os.name == 'nt' else 'utf-8', 'replace')[-200:]}",
              file=sys.stderr)
        return False
    return True


Job = collections.namedtuple("Job", "future signature context")


class TextJobs:
    """The text requests -- a visit's merge, a day's roll-up -- and the work
    that follows them, on threads of their own, so the main loop only submits
    and collects and never waits for the cloud (a first token may take 10
    minutes). Their own pool rather than a share of the segment pool: a
    segment request holds its thread for as long as its first token takes,
    and with the segment pool full (16) a merge would sit behind them for
    those minutes; a pool of its own cannot be starved by segments, and the
    rate budget -- where text goes first -- is still the only limit on how
    fast they are sent. `merges`: visit key -> Job; `daily`: day -> Job.
    `wake` is set whenever a job finishes so the loop collects it at once."""

    def __init__(self, workers: int = TEXT_WORKERS_DEFAULT, wake: threading.Event | None = None,
                 post_daily=post_daily_through_batch):
        self.post_daily = post_daily  # (args, day, journal_dir) -> bool: hands a day's journal to the batch
        self.executor = concurrent.futures.ThreadPoolExecutor(max_workers=max(1, workers),
                                                              thread_name_prefix="text")
        self.wake = wake
        self.merges: dict = {}
        self.daily: dict = {}
        self.merge_not_before: dict = {}  # visit key -> monotonic time before which it is not asked again

    def submit(self, table: dict, key: str, signature: str, context, fn, *fn_args) -> None:
        future = self.executor.submit(fn, *fn_args)
        if self.wake is not None:
            future.add_done_callback(lambda _future: self.wake.set())
        table[key] = Job(future, signature, context)

    def shutdown(self) -> None:
        """Does not wait for requests under way; what they were for is redone
        by the next start (the signatures)."""
        self.executor.shutdown(wait=False, cancel_futures=True)


def merge_visit(args, sentence_entries) -> str | None:
    """A visit's one-sentence summary on a TextJobs thread: the merge model,
    or the sentences joined when it was asked and gave nothing. None when no
    model could be asked at all (the cloud backed off, the local server not
    up): that is not an answer -- the visit stays interim and is merged when
    one can (2026-10-31: a cloud backoff turned 50 visits' merges into
    their joined sentences for good, the local server still loading)."""
    cloud, local = getattr(args, "cloud", None), getattr(args, "local", None)
    if not ((cloud is not None and cloud.available())
            or (local is not None and local.running() and llama_server_healthy(args.port))):
        return None
    return resolve_visit_summary(sentence_entries, lambda entries: merge_visit_sentences(args, entries))


def ingest_visits(opener, base_url, token, args, state, queue, visits, pending, get_media_index,
                  jobs: TextJobs) -> None:
    """Defect #1/#6 (review):
      - Posts as soon as >= 1 segment of a visit is done, from whatever
        sentences ARE done so far (a partial summary) -- a 30-segment visit
        used to show nothing for as long as it took every single segment to
        finish, tens of minutes for a busy visit. The upsert on the dashboard
        side overwrites with a more complete summary as later segments finish.
      - Never re-merges or re-POSTs a visit whose signature
        (compute_visit_signature) has not changed since the last time THIS
        function posted it -- state["posted"] is the cache, loaded from and
        written through to the queue's visits table. This is the fix
        for the defect actually named "re-posting everything every loop":
        before it, every visit in the lookback window was re-merged (a real
        LLM call for >= 2 sentences) and re-POSTed (over the public internet
        in production) on every single ~20s tick, forever, even for a visit
        finished hours ago.
      - `get_media_index`: a zero-argument callable rather than an already-
        built dict (defect #7) -- called at most once, and only if a
        thumbnail actually needs extracting this loop.
      - A merge never blocks: the visit goes out at once with its sentences
        joined (interim) and the merge runs on `jobs`; its answer is taken
        on a later loop, if the visit's signature is still the one it was
        made for (otherwise it is dropped and the visit merged again). A
        visit has one merge under way at a time.
    """
    pending_starts = {segment["event_start"] for segment in pending}
    posted = state["posted"]
    for visit in visits:
        statuses = []
        sentence_entries = []
        # Re-derive per-segment status from state using the same event_start
        # keys the discovery step used.
        segment_isos = [iso_from_ms(event["start_ms"]) for event in visit["events"]]
        backends = set()
        for event_start_iso in segment_isos:
            record = state["segments"].get(event_start_iso)
            if event_start_iso in pending_starts or record is None:
                statuses.append("pending")
                continue
            if record.get("status") == "done":
                statuses.append("done")
                backends.update(record.get("backends") or ["local"])
                for sentence in record.get("sentences", []):
                    sentence_entries.append((iso_to_ms(event_start_iso), sentence))
            else:
                statuses.append("failed")

        visit_start_iso = visit_key_iso(visit)
        visit_end_iso = iso_from_ms(visit["end_ms"])
        sentence_entries.sort(key=lambda entry: entry[0])

        if not any(status == "done" for status in statuses):
            # §2.5.5's null-row rule, unchanged: only once every segment has
            # been tried and failed, never while anything is still pending.
            if should_write_null_visit(statuses):
                signature = compute_visit_signature(visit_end_iso, [], True)
                if posted.get(visit_start_iso, {}).get("signature") != signature:
                    publish_visit(opener, base_url, token, args, state, queue, visit, None,
                                  {"signature": signature, "summary": None}, get_media_index)
            continue

        signature = compute_visit_signature(visit_end_iso, sentence_entries, False)
        sentences_signature = compute_visit_signature("", sentence_entries, False)
        previous = posted.get(visit_start_iso, {})
        action = plan_visit_post(previous, signature, sentences_signature,
                                 "pending" not in statuses, len(sentence_entries))
        if action == "skip":
            continue  # nothing changed since this visit was last posted -- zero LLM calls, zero POST
        joined = fallback_join([sentence for _, sentence in sentence_entries])
        interim = action == "join" or (action == "reuse" and previous.get("interim", False))
        model_version = visit_model_version(backends, args.model_version,
                                            getattr(args, "cloud_model_version", args.model_version))
        if action == "merge" and len(sentence_entries) < 2:
            summary = joined  # nothing to merge
        elif action == "merge":
            job = jobs.merges.get(visit_start_iso)
            if job is not None and not job.future.done():
                continue  # its answer is judged when it lands
            summary = None
            if job is not None:
                del jobs.merges[visit_start_iso]
                if job.signature == signature:
                    try:
                        summary = job.future.result()
                    except Exception as error:  # the joined sentences stand
                        print(f"WARN: visit merge failed: {error!r}", file=sys.stderr)
                        summary = joined
                    if summary is None:  # no model could be asked: stays interim, asked again later
                        jobs.merge_not_before[visit_start_iso] = time.monotonic() + MERGE_RETRY_SECONDS
                # else: made for sentences the visit no longer has -- dropped
            if summary is None:
                if time.monotonic() >= jobs.merge_not_before.get(visit_start_iso, 0.0):
                    jobs.submit(jobs.merges, visit_start_iso, signature, None, merge_visit, args,
                                list(sentence_entries))
                if previous.get("signature") == signature:
                    continue  # the interim for these sentences is already out
                summary, interim = joined, True
        elif action == "reuse":
            summary = previous["summary"]
        else:
            summary = joined
        publish_visit(opener, base_url, token, args, state, queue, visit, summary,
                      {"signature": signature, "summary": summary, "sentences": sentences_signature,
                       "interim": interim}, get_media_index, model_version)


EVENTS_PATH = "/api/v1/camera/narrative/events"


def publish_visit(opener, base_url, token, args, state, queue, visit, summary, posted_record, get_media_index,
                  model_version=None) -> None:
    """POSTs the visit and records it in the queue right away. A POST that did
    not go through is kept in the queue's outbox until it does."""
    body, delivered = post_visit(opener, base_url, token, args, state, visit, summary, get_media_index, model_version)
    key = visit_key_iso(visit)
    state["posted"][key] = posted_record
    queue.record_visit(key, posted_record, state["thumbnails"].get(key), None if delivered else (EVENTS_PATH, body))


def flush_outbox(opener, base_url, token, queue) -> None:
    for key, path, body in queue.outbox():
        if post_json(opener, base_url + path, token, body):
            queue.delivered(key)


def post_visit(opener, base_url, token, args, state, visit, summary, get_media_index,
               model_version=None) -> tuple:
    """One POST of the visit; returns (body, whether the dashboard took it)."""
    visit_start_iso = visit_key_iso(visit)
    visit_end_iso = iso_from_ms(visit["end_ms"])
    thumbnails = state["thumbnails"]
    thumbnail_filename = thumbnails.get(visit_start_iso)
    if thumbnail_filename is None and summary is not None:
        first_event = visit["events"][0]
        source_path = get_media_index().get(first_event["filename"])
        if source_path is not None:
            candidate = event_thumbnail_filename(args.object_id, visit_start_iso)
            target = os.path.join(args.thumbnail_dir, candidate)
            if extract_visit_thumbnail(args.ffmpeg, source_path, target):
                thumbnail_filename = candidate
                thumbnails[visit_start_iso] = candidate

    body = {
        "object_id": args.object_id,
        "event_start": visit_start_iso,
        "event_end": visit_end_iso,
        "summary": summary,
        "confidence": None,
        "thumbnail_filename": thumbnail_filename,
        "model_version": model_version or args.model_version,
        "generated_at": iso_from_ms(int(time.time() * 1000)),
    }
    return body, post_json(opener, base_url + EVENTS_PATH, token, body)


class LiveStatusState:
    """Lock-protected snapshot the heartbeat thread (below) reads and the
    main loop writes -- defect #5 (review). A heartbeat driven only by the
    main loop's own ~20s cadence goes silent, from the dashboard's point of
    view, for the ENTIRE span of one long describe request, one long visit
    merge, or a resource-gate wait -- exactly the moments it most needs to
    keep saying "describing"/"paused" rather than let the 45s online window
    lapse. This snapshot lets a background thread keep posting on its own
    schedule while the main loop is blocked doing any of those, without the
    two ever touching the same fields at the same instant.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._snapshot = {"server_state": "starting", "paused": None, "current": None, "queued": [], "backlog": 0,
                          "speed": None}

    def update(self, **fields) -> None:
        with self._lock:
            self._snapshot.update(fields)

    def read(self) -> dict:
        with self._lock:
            return dict(self._snapshot)


def push_feed_loop(opener, args, token, feed: RequestFeed, run_id: str, stop_event: threading.Event) -> None:
    """The live Qwen panel's feed: every FEED_PUSH_SECONDS, whatever changed
    goes to the dashboard in one POST; nothing is sent while nothing
    changes. A failed push is resent in full next time, not lost."""
    url = args.dashboard_base_url + "/api/v1/camera/narrative/live-stream"
    while not stop_event.wait(FEED_PUSH_SECONDS):
        events = feed.drain()
        if events and not post_json(opener, url, token, {"object_id": args.object_id, "run_id": run_id,
                                                         "events": events}, timeout=10.0):
            feed.resend([event["id"] for event in events])


def heartbeat_loop(opener, args, token, shared: "LiveStatusState", stop_event: threading.Event) -> None:
    """The daemon thread body (defect #5). Reads `shared` and POSTs it on its
    own cadence -- --status-seconds (10s default) while there is a `current`
    visit, a non-empty `queued`, or a `paused` reason; LIVE_STATUS_IDLE_SECONDS
    (30s) otherwise, still comfortably inside the dashboard's 45s online
    window. Deliberately does NOT touch llama-server (no health check, no
    restart) -- that stays the main loop's job, so this thread can never be
    blocked by (or interfere with) llama-server supervision.
    """
    while not stop_event.is_set():
        snapshot = shared.read()
        active = snapshot["current"] is not None or bool(snapshot["queued"]) or snapshot["paused"] is not None
        cadence = args.status_seconds if active else LIVE_STATUS_IDLE_SECONDS
        body = build_live_status_body(
            object_id=args.object_id,
            updated_at_iso=iso_from_ms(int(time.time() * 1000)),
            server_state=snapshot["server_state"],
            paused=snapshot["paused"],
            current_visit=snapshot["current"],
            queued_visits=snapshot["queued"],
            backlog=snapshot["backlog"],
            speed=snapshot.get("speed"),
        )
        post_json(opener, args.dashboard_base_url + "/api/v1/camera/narrative/live-status", token, body)
        stop_event.wait(cadence)


if __name__ == "__main__":
    exit_code = main()
    # Requests still waiting for a first token (up to 10 minutes) hold their
    # threads, and the interpreter would wait for them on a normal exit:
    # everything is saved by now, so leave at once.
    sys.stderr.flush()
    os._exit(exit_code)
