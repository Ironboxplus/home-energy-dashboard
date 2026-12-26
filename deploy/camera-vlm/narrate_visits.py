#!/usr/bin/env python3
"""Narrate one day as VISITS instead of as recording segments.

PLAN_CAM_VISIT.md WP-C. Reads the day's segments (the JSON `query_events.py`
already prints), groups them into visits, and produces ONE sentence per visit
from several frames in a single multimodal request -- replacing the previous
one-sentence-per-segment loop that `run-narrative-batch.ps1` used to run
inline.

Why this is a separate Python file rather than more PowerShell in the batch
script:

  - It is the part that was measurably wrong, so it is the part being
    rewritten anyway (PLAN_CAM_VISIT.md WP-D's "not a rewrite for its own
    sake").
  - The logic here is list/array-shaped, which is exactly where Windows
    PowerShell 5.1 keeps drawing blood -- README.md's "gotchas" section lists
    six, of which `@(EXPR | ConvertFrom-Json)` collapsing a multi-element
    array into one columnar object cost hours and does not reproduce under
    pwsh 7 at all.
  - `query_events.py` is already Python, so the day's rows arrive here
    without a second parse.

What deliberately stays in `run-narrative-batch.ps1`: the deployment-drift
check, both GPU gates, llama-server's lifecycle, the live liveness read, the
fault-vs-quiet daily decision, and the ingest POSTs. Those carry the
correctness guarantees this project defends in three places each; moving them
in the same change as a narration rewrite would put them at risk for no
benefit.

Evidence this design rests on, all measured on `.11` by probe-multi-image.py
(see PLAN_CAM_VISIT.md §2.3.1):

  - Four 896-wide frames in ONE /v1/chat/completions request: accepted,
    1814 prompt tokens, ~5.7s, peak 5104 MiB of the 6144 MiB card.
  - The model does NOT reliably read frame ORDER (2 flips / 2 same / 4
    uninformative when the same frames are sent forward and reversed), and
    llama.cpp's video path -- which is what would carry temporal position --
    is not reachable through this build's HTTP API. So nothing here asks the
    model to narrate change over time; it asks what is present across the
    frames, which is order-independent.
  - Today's per-segment sentences repeat each other: consecutive within-visit
    similarity 0.31-0.35 against a cross-visit control of 0.11-0.14. One
    sentence per visit removes that excess by construction -- and that is the
    ONLY thing that removes it. Also feeding each visit the previous visit's
    sentence, which the plan expected to help further, was measured making it
    worse (see CONTEXT_TEMPLATE) and is off.

Usage (called by run-narrative-batch.ps1; writes one JSON array to --output,
and progress to stderr):
    python narrate_visits.py --events events.json --output visits.json \
        --port 8734 --media-root "D:\\cctv\\..." --ffmpeg "D:\\uD\\ffmpeg.exe" \
        --workdir "D:\\tools\\camera-vlm\\workdir"
"""
import argparse
import base64
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

# PLAN_CAM_VISIT.md §2.1.1, both measured by measure-segment-gaps.py against
# this camera's real 7-day history. BOTH bounds are required: gap alone
# produced "visits" of 208 segments spanning six hours, which no single
# sentence and no four sampled frames can describe.
VISIT_TOLERANCE_MS = 5 * 60_000
VISIT_MAX_SPAN_MS = 20 * 60_000
# ONE exception to the span cap, decided by the user on 2026-10-09 ("把首尾相接
# 的录像算成同一次来访"): Agent DVR cuts continuous motion into files of
# maxrecordtime="900" seconds, so 20:00-20:45 of unbroken motion was three
# visits. A segment that ran to that limit ended because of the CUT, not
# because motion stopped, so whatever follows it within the gap tolerance
# continues the visit however long it already is. Short clips are capped
# exactly as before: this camera's nights are ~5,000 short clips ~27s apart
# and must keep splitting at 20 minutes.
# Measured read-only on .11 (fileDB.db3, 9,318 files over 8 days, 2026-10-10):
# every file is under 9 minutes except six at 900-901s (the 2026-10-09 19:15
# -20:45 run, 405-426 MB each), and the gap after each of those was 0-2s. 890s
# leaves 10s for the recorder's duration rounding without admitting anything
# that was not cut. The gap after those twelve files (whole index, 2026-09-14
# to 10-10) was at most 1s; 10s is what the exemption tolerates, and a segment
# that starts later than that after a cut file is judged by the normal rules.
VISIT_CUT_SEGMENT_MS = 890_000
VISIT_CUT_GAP_MS = 10_000
FRAME_WIDTH = 896
MAX_FRAMES_PER_VISIT = 4

# One short sentence, and explicitly NOT a question about ordering or change
# -- see the module docstring. "包括只出现在其中部分画面里的东西" is what makes
# several frames worth sending at all: it asks for the union, which is
# order-independent and is exactly what a single frame cannot give.
VISIT_PROMPT = (
    "这几张图来自同一段时间的监控录像。用一句简短的中文说清这段时间里出现了什么，"
    "包括只出现在其中部分画面里的东西。不要猜测任何人的身份。"
)
# NOT used in production. This was going to be the redundancy fix's second
# half -- hand the model the previous visit's sentence so it would not
# re-describe the static courtyard -- and the A/B in
# tests/verify-visit-narration.py measured it doing the exact opposite on a
# real day (2026-09-11, 46 visits, same model, same frames, one arm each):
#
#                     all-pairs   adjacent   sentence length p50
#   with this text      0.083       0.281            36 chars
#   without it          0.092       0.121            44 chars
#
# 0.121 is the old cross-visit control (0.11-0.14); 0.281 is the old
# WITHIN-visit redundancy (0.30-0.35). Passing the sentence in did not stop
# the model repeating the scene, it made the model repeat the SENTENCE, and
# the shorter output says it was dropping content to do it. Plausible
# reasoning, wrong prediction, caught only because the control ran.
#
# Kept ONLY as the exact wording of that one measurement, behind
# --context-legacy-template + --context-n 1 (never in production). It is
# NOT used for today's n=1 by default any more -- see the 2026-09-17 review
# note below and MULTI_CONTEXT_TEMPLATE's comment. This string must not
# drift, because 0.281/36-char is only comparable to *this exact wording*;
# see build_context_prefix(legacy_template=True) and
# tests/test_narrate_visits.py's byte-for-byte pin.
CONTEXT_TEMPLATE = (
    "上一段录像的描述是：「{previous}」。如果这一段的场景和上一段基本相同，"
    "不要再把场景重复描述一遍，只说这一段里不一样的地方。"
)

# The DEFAULT wording for every --context-n >= 1, including n=1. Used for
# n=1 too (with a one-item list) so that the n=1/2/3 sweep varies in exactly
# one thing -- how many previous sentences are fed back -- never in wording.
#
# 2026-09-17 review caught the alternative design (n=1 via CONTEXT_TEMPLATE,
# n>=2 via this template) as unmeasurable: a difference between n=1 and n=2
# could then mean "one more sentence of context" OR "a different prompt
# entirely", and nothing separates those two explanations -- exactly
# JOURNAL.md 2026-09-12's "一个我无法在两种解释之间裁决的数，就是一个还没
# 测完的实验". CONTEXT_TEMPLATE's 2026-09-12 measurement stays reachable
# (as the historical anchor 0.281/36-char is only comparable to), just no
# longer at the n=1 position -- see build_context_prefix's legacy_template
# argument and verify-visit-narration.py's dedicated "1-legacy" arm.
#
# Deliberately NOT built by looping CONTEXT_TEMPLATE for a single item --
# doing that would make the "n=1 uses uniform wording" property pass for the
# wrong reason, and would hand the model n copies of "如果这一段的场景和上
# 一段基本相同..." stacked on top of each other, which is a different (and
# sillier) prompt than "here are your last n sentences, don't repeat them".
MULTI_CONTEXT_TEMPLATE = (
    "前 {count} 段录像的描述依次是：\n{items}\n如果这一段的场景和上面基本相同，"
    "不要再把场景重复描述一遍，只说这一段里不一样的地方。"
)

# PLAN_CAMERA.md §5.1's original promise, unimplemented until now: the daily
# line was a template counting events ("今天检测到 N 次活动。"), which is a
# statistic, not the sentence that section asks for ("上午有人来过一次，下午
# 一直没人，晚上 8 点后有活动").
#
# Text-only -- it reads the sentences this run just produced, never the frames
# again -- so it costs about two seconds on top of a batch that already spent
# five minutes, and it cannot see anything the per-visit sentences did not
# already say. That last part is the point: "只根据下面的内容说" is what keeps
# this a summary rather than a second, unevidenced opinion about the day.
DAILY_PROMPT = (
    "下面是同一天里按时间先后记录的每一次活动的描述。用一到两句简短的中文说清这一天"
    "大致的情况，比如哪些时段有人来、哪些时段一直没有动静。只根据下面列出的内容来说，"
    "不要补充没有提到的事情，不要猜测任何人的身份，不要逐条复述。"
)


# The day's sentences leave through --output as an explicitly UTF-8 file, NOT
# through stdout, and that is worth a comment because printing JSON on stdout
# is the obvious design and it is the wrong one here.
#
# On Windows, a redirected stdout has an encoding at BOTH ends and neither end
# is UTF-8 by default: Python encodes with the system code page (cp936 on this
# machine), and Windows PowerShell 5.1 decodes an external program's stdout
# with [Console]::OutputEncoding. Chinese sentences therefore arrive as
# mojibake, or -- as the first real full-day run did -- kill subprocess's
# reader THREAD with a UnicodeDecodeError, leaving stdout None and taking the
# whole day's already-paid-for narration with it. All 46 visits had been
# described correctly; only the handoff was broken.
#
# A file with the encoding named at both ends has no such ambiguity, and there
# is exactly ONE output path for both callers, so the acceptance test exercises
# what production uses.
#
# stderr stays a stream: it carries progress lines, and errors="replace" means
# an OS message in the local code page degrades a log line instead of killing
# the run.
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")


def iso_from_ms(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") \
        + f"{ms % 1000:03d}Z"


def group_into_visits(events):
    """Groups query_events.py rows into visits.

    MUST agree, case for case, with the TypeScript mirror in
    domain/camera/visit-grouping.ts. The two exist because the browser decides
    what to render and `.11` decides what to narrate, and they run on
    different machines -- the same forced duplication (and the same danger)
    as daily-narrative-status.ts / lib/daily-decision.ps1."""
    visits = []
    for event in sorted(events, key=lambda item: item["start_ms"]):
        current = visits[-1] if visits else None
        fits = (current is not None
                and event["start_ms"] - current["end_ms"] <= VISIT_TOLERANCE_MS
                and (max(current["end_ms"], event["end_ms"]) - current["start_ms"] <= VISIT_MAX_SPAN_MS
                     or (current["tail_cut"] and event["start_ms"] - current["end_ms"] <= VISIT_CUT_GAP_MS)))
        if fits:
            current["events"].append(event)
            if event["end_ms"] >= current["end_ms"]:
                current["tail_cut"] = event["end_ms"] - event["start_ms"] >= VISIT_CUT_SEGMENT_MS
            current["end_ms"] = max(current["end_ms"], event["end_ms"])
            current["alert"] = current["alert"] or event["alert"]
        else:
            visits.append({
                "start_ms": event["start_ms"],
                "end_ms": event["end_ms"],
                "alert": event["alert"],
                "events": [event],
                # The segment that sets the visit's end ran to the recorder's limit.
                "tail_cut": event["end_ms"] - event["start_ms"] >= VISIT_CUT_SEGMENT_MS,
            })
    return visits


def sample_events(events, limit=MAX_FRAMES_PER_VISIT):
    """Evenly spaced across the visit, not the first N: a visit's tail is
    where someone leaves, and taking only its head would systematically miss
    half of what happened."""
    if len(events) <= limit:
        return list(events)
    if limit <= 1:
        # Caught by tests/test_narrate_visits.py, not by reading: the even-
        # spacing formula divides by (limit - 1). A one-frame configuration is
        # a legitimate thing to ask for (it is what production did until now),
        # so it must not be a crash.
        return [events[0]]
    step = (len(events) - 1) / (limit - 1)
    return [events[round(index * step)] for index in range(limit)]


def index_media_files(media_root: str):
    index = {}
    for directory, _subdirectories, files in os.walk(media_root):
        for name in files:
            if name.lower().endswith(".mkv"):
                index.setdefault(name, os.path.join(directory, name))
    return index


def extract_frame(ffmpeg: str, source: str, target: str) -> bool:
    import subprocess
    result = subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-ss", "1", "-i", source,
         "-frames:v", "1", "-vf", f"scale={FRAME_WIDTH}:-2", "-y", target],
        capture_output=True,
    )
    return result.returncode == 0 and os.path.exists(target) and os.path.getsize(target) > 0


def data_url(path: str) -> str:
    with open(path, "rb") as handle:
        return "data:image/jpeg;base64," + base64.b64encode(handle.read()).decode("ascii")


def select_context_summaries(described_summaries, n: int):
    """Which of the already-described visits' sentences go back in as context
    for the NEXT visit, given --context-n asked for `n` of them.

    Pure and order-preserving: the caller passes every summary described so
    far, oldest first, and gets back the last `n` of them -- fewer if fewer
    exist yet (the 1st visit gets none, the 2nd gets at most 1, and so on),
    never padded and never an error. `n <= 0` always means production's
    current behaviour: no context at all, regardless of history length."""
    if n <= 0:
        return []
    return described_summaries[-n:]


def build_context_prefix(previous_summaries, legacy_template: bool = False) -> str:
    """The text prepended to VISIT_PROMPT for 0, 1, or several previous
    summaries. Empty input -> no prefix, i.e. today's production behaviour.

    `legacy_template=True` reproduces the exact 2026-09-12 wording
    (CONTEXT_TEMPLATE) instead of the uniform MULTI_CONTEXT_TEMPLATE every
    other n uses -- see MULTI_CONTEXT_TEMPLATE's comment for why the two must
    not be mixed into the same n=1. It only makes sense for exactly one
    summary (that historical arm never fed back more than one), so more than
    one is a caller error, not a silent choice between wordings."""
    if not previous_summaries:
        return ""
    if legacy_template:
        if len(previous_summaries) != 1:
            raise ValueError(
                "legacy_template reproduces the 2026-09-12 single-sentence arm and only "
                f"accepts exactly one previous summary, got {len(previous_summaries)}"
            )
        return CONTEXT_TEMPLATE.format(previous=previous_summaries[0])
    items = "\n".join(f"{index + 1}. 「{summary}」" for index, summary in enumerate(previous_summaries))
    return MULTI_CONTEXT_TEMPLATE.format(count=len(previous_summaries), items=items)


def build_prompt_text(previous_summaries, legacy_template: bool = False) -> str:
    """The exact text sent to the model for a visit, given the context
    summaries selected for it. Split out from describe_visit so the string
    that actually reaches the model can be pinned by tests without an HTTP
    call -- in particular, that legacy_template=True reproduces the old
    --with-context flag's request byte-for-byte."""
    return build_context_prefix(previous_summaries, legacy_template=legacy_template) + VISIT_PROMPT


def describe_visit(port: int, frame_paths, context_summaries, legacy_template: bool = False, timeout=300):
    """One request, several frames, one sentence. Returns (summary, tokens) and
    a null summary on ANY failure -- PLAN_CAMERA.md §5.6's rule that a genuine
    non-answer is stored as null rather than invented is preserved verbatim
    from the PowerShell this replaces."""
    parts = [{"type": "image_url", "image_url": {"url": data_url(path)}} for path in frame_paths]
    parts.append({"type": "text", "text": build_prompt_text(context_summaries, legacy_template=legacy_template)})
    body = json.dumps({
        "messages": [{"role": "user", "content": parts}],
        "temperature": 0.2,
        "max_tokens": 96,
    }).encode("utf-8")
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/v1/chat/completions",
        data=body, headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = json.loads(response.read().decode("utf-8"))
        summary = (payload["choices"][0]["message"]["content"] or "").strip()
        tokens = (payload.get("usage") or {}).get("prompt_tokens", -1)
        return (summary or None), tokens
    except (urllib.error.HTTPError, urllib.error.URLError, KeyError, json.JSONDecodeError, OSError) as error:
        print(f"WARN: visit request failed: {error}", file=sys.stderr)
        return None, -1


def build_daily_summary_body(described, extra_body=None) -> dict:
    """The request body summarize_day sends, split out so it can be pinned by
    a test without an HTTP call -- same reasoning as build_prompt_text for
    describe_visit.

    `extra_body` (PLAN_LIVE_NARRATION.md §2.6): fields merged in on top of the
    three below, e.g. live mode's `{"chat_template_kwargs": {"enable_thinking":
    False}}` for the Qwen3.5 server it calls instead of the nightly batch's own
    Qwen3-VL server. Default None leaves the body -- and therefore
    summarize_day's default behaviour -- byte-for-byte unchanged."""
    # Local clock, not UTC: "上午/下午/晚上" is the whole point of the sentence,
    # and this machine's local day is the day the dashboard groups by.
    lines = "\n".join(
        f"{datetime.fromtimestamp(row['start_ms'] / 1000):%H:%M} {row['summary']}"
        for row in described
    )
    payload = {
        "messages": [{"role": "user", "content": DAILY_PROMPT + "\n\n" + lines}],
        "temperature": 0.2,
        "max_tokens": 160,
    }
    if extra_body:
        payload.update(extra_body)
    return payload


def summarize_day(port: int, described, timeout=300, extra_body=None):
    """One text-only request over the day's own sentences. Returns None on any
    failure, so the caller keeps its counted fallback rather than the batch
    losing its daily line entirely -- same §5.6 rule as every other model call
    here: a non-answer is null, never an invented sentence.

    `extra_body`: see build_daily_summary_body -- forwarded verbatim."""
    if not described:
        return None
    body = json.dumps(build_daily_summary_body(described, extra_body=extra_body)).encode("utf-8")
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/v1/chat/completions",
        data=body, headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = json.loads(response.read().decode("utf-8"))
        return (payload["choices"][0]["message"]["content"] or "").strip() or None
    except (urllib.error.HTTPError, urllib.error.URLError, KeyError, json.JSONDecodeError, OSError) as error:
        print(f"WARN: daily summary request failed: {error}", file=sys.stderr)
        return None


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--events", required=True, help="JSON file as printed by query_events.py")
    parser.add_argument("--output", required=True, help="where the visit JSON array is written (UTF-8)")
    # 0 (no context) in production; see CONTEXT_TEMPLATE for the 2026-09-12
    # measurement that put it there, and PLAN_CAM_PLAYBACK_UI.md §4 for why
    # n>1 is being re-measured. This replaces the old --with-context flag
    # rather than sitting alongside it (--context-n 1 --context-legacy-template
    # is what reproduces --with-context byte-for-byte; see build_prompt_text).
    parser.add_argument("--context-n", type=int, default=0,
                        help="how many previous visits' sentences to feed back as context "
                             "(0 = production; PLAN_CAM_VISIT.md §6.1 measured n=1 WORSE; "
                             "kept as verify-visit-narration.py's A/B parameter)")
    # Only for reproducing the exact 2026-09-12 arm (verify-visit-narration.py's
    # "1-legacy" row). Never set in production, and never valid with any
    # --context-n other than 1 -- see build_context_prefix's ValueError.
    parser.add_argument("--context-legacy-template", action="store_true",
                        help="use the exact 2026-09-12 single-sentence wording (CONTEXT_TEMPLATE) "
                             "instead of the uniform multi-item template every other --context-n "
                             "value uses; only valid together with --context-n 1")
    parser.add_argument("--port", type=int, default=8734)
    parser.add_argument("--media-root", required=True)
    parser.add_argument("--ffmpeg", required=True)
    parser.add_argument("--workdir", required=True)
    args = parser.parse_args()
    if args.context_legacy_template and args.context_n != 1:
        parser.error("--context-legacy-template requires --context-n 1")

    with open(args.events, "r", encoding="utf-8") as handle:
        rows = json.load(handle)
    if isinstance(rows, dict):
        rows = [rows]

    events = []
    for row in rows:
        events.append({
            "filename": row["filename"],
            "start_ms": int(datetime.fromisoformat(row["event_start"].replace("Z", "+00:00")).timestamp() * 1000),
            "end_ms": int(datetime.fromisoformat(row["event_end"].replace("Z", "+00:00")).timestamp() * 1000),
            "alert": bool(row.get("contains_alert")) or bool(row.get("contains_ai_alert")),
        })

    visits = group_into_visits(events)
    # EVERY visit, not just the alert-tagged ones. The filter that used to be
    # here was a cost control from when the unit was a SEGMENT: 639 of that
    # week's 1878 segments were alert-tagged, and narrating all 1878 was never
    # on the table. A whole day is now ~80 visits, about seven minutes -- so the
    # filter now buys nothing and costs the reader a lot.
    #
    # What it cost, seen in a real browser on 2026-09-11: 43 of the day's 80
    # rows read 「这段录像的描述还没有生成。」 -- and that sentence is a promise.
    # For a visit Agent DVR never alert-tagged, no row was ever going to be
    # written, so the promise could not be kept. 「院子里没有人」 is a genuinely
    # useful thing to read; 「还没有生成」 for something that is never coming is
    # not.
    #
    # The alert tag keeps its other job (run-narrative-batch.ps1 still reports
    # the count) and is still tracked per visit, but it no longer decides who
    # gets described. That is consistent with what this project already
    # established about it: Agent DVR's Alerts feature has a 60s cooldown
    # (objects.xml's minimuminterval="60"), so it systematically under-reports
    # real activity -- lib/daily-decision.ps1's "correction #2" removed it from
    # the fault/quiet decision for exactly this reason.
    narratable = visits
    alert_bearing = sum(1 for visit in visits if visit["alert"])
    print(f"{len(events)} segments -> {len(visits)} visits ({alert_bearing} alert-bearing), narrating all",
          file=sys.stderr)

    media_index = index_media_files(args.media_root)
    os.makedirs(args.workdir, exist_ok=True)
    results = []
    described = []
    # Every summary described so far, oldest first. select_context_summaries
    # takes the last --context-n of these for the NEXT visit; a null/failed
    # visit contributes nothing to it, same as the old previous_summary did.
    described_summaries = []

    for visit_number, visit in enumerate(narratable):
        chosen = sample_events(visit["events"])
        frame_paths = []
        for frame_number, event in enumerate(chosen):
            source = media_index.get(event["filename"])
            if not source:
                continue
            target = os.path.join(args.workdir, f"visit{visit_number}_f{frame_number}.jpg")
            if extract_frame(args.ffmpeg, source, target):
                frame_paths.append(target)

        if not frame_paths:
            print(f"WARN: visit {visit_number} yielded no extractable frame; storing null summary",
                  file=sys.stderr)
            summary, tokens = None, -1
        else:
            started = time.monotonic()
            context = select_context_summaries(described_summaries, args.context_n)
            summary, tokens = describe_visit(
                args.port, frame_paths, context, legacy_template=args.context_legacy_template)
            print(f"visit {visit_number}: {len(visit['events'])} segments, {len(frame_paths)} frames, "
                  f"{time.monotonic() - started:.1f}s, tokens={tokens}, context={len(context)}, "
                  f"{'described' if summary else 'NULL'}", file=sys.stderr)
            if summary:
                described_summaries.append(summary)
                described.append({"start_ms": visit["start_ms"], "summary": summary})

        results.append({
            "event_start": iso_from_ms(visit["start_ms"]),
            "event_end": iso_from_ms(visit["end_ms"]),
            "segment_count": len(visit["events"]),
            "summary": summary,
            # The one frame kept as this visit's evidence. PLAN_CAMERA.md §5.6
            # requires the sentence trace back to a frame; the caller copies it
            # into thumbnails\ using its own naming function so that logic
            # stays in exactly one place.
            "thumbnail_source": frame_paths[0] if frame_paths else None,
        })

    daily_summary = summarize_day(args.port, described)
    # Length only, never the sentence: this stderr stream is folded into
    # run-narrative-batch.ps1's log, which gets copied off the machine during
    # debugging, and PLAN_CAMERA.md §5's privacy rule keeps descriptions of
    # real frames out of anything that leaves it.
    print(f"daily summary: {'none' if daily_summary is None else str(len(daily_summary)) + ' chars'}"
          f" from {len(described)} described visit(s)", file=sys.stderr)

    with open(args.output, "w", encoding="utf-8") as handle:
        json.dump({"visits": results, "daily_summary": daily_summary}, handle, ensure_ascii=False)
    print(f"wrote {len(results)} visit(s) to {args.output}", file=sys.stderr)


# Guarded, unlike the other scripts in this directory: tests/test_narrate_visits.py
# imports the grouping rule directly, and a bare main() call would make merely
# importing this module demand --events/--media-root and exit.
if __name__ == "__main__":
    main()
