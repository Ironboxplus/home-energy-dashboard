#!/usr/bin/env python3
"""End-to-end acceptance for PLAN_CAM_VISIT.md WP-C, on `.11` with the real
model, the real recording index and real recordings.

It runs the real `query_events.py` and the real `narrate_visits.py` -- no
fakes, no re-implementation -- and then measures the thing the change was
made for, with the same yardstick probe-multi-image.py used before it:

    cross-visit similarity of the produced sentences.

The falsifiable claim WP-C rests on is that describing a VISIT once, with the
previous visit's sentence as context, stops the model re-describing the static
courtyard every time. probe-multi-image.py measured the old behaviour at
0.30-0.35 within-visit consecutive similarity against a 0.11-0.14 cross-visit
control. After this change there is no within-visit repetition to measure --
there is one sentence per visit -- so the number that must hold up is the
cross-visit one: if these sentences are all alike, the model is still
narrating the courtyard rather than what happened in it, and WP-C has not
delivered regardless of how much shorter the output got.

PLAN_CAM_PLAYBACK_UI.md §4 re-opened one dimension of this: n=1 (then
--with-context) was measured worse on 2026-09-12 (adjacent 0.281 vs 0.121,
PLAN_CAM_VISIT.md §6.1), but nobody had tried n=2 or n=3. This script now
runs a whole sweep -- baseline, the historical arm, and a uniform-wording
n=1/2/3 series (see build_arm_specs) -- against the SAME day's SAME frames on
the SAME loaded model, and judges every non-baseline arm against the n=0
baseline with judge_context_arm -- the criterion is code, not a comment, and
it does not default to "reopen": an arm is judged COPIED (the 2026-09-12
failure mode) the moment its adjacent-visit similarity exceeds the
baseline's, regardless of anything else it does well.

2026-09-17 review caught a hazard in the first version of this sweep: n=1
used the exact 2026-09-12 wording (CONTEXT_TEMPLATE) while n=2/n=3 used a
different, uniform wording, so a difference between n=1 and n=2 could mean
"one more sentence of context" OR "a different prompt entirely" -- two
explanations with no way to tell them apart, i.e. JOURNAL.md 2026-09-12's "a
number I can't decide between two explanations is an unfinished experiment".
Fixed by splitting the historical wording into its own permanently-named
"1-legacy" arm (build_arm_specs) so the n=1/2/3 series varies in exactly one
thing: how many previous sentences are fed back.

PRIVACY: prints similarity numbers, lengths and counts. It does NOT print the
sentences themselves -- same rule README.md follows for every other real-frame
measurement in this directory.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
CAMERA_VLM = os.path.dirname(HERE)
REQUIRED_FREE_VRAM_MIB = 3_800
# probe-multi-image.py's measured control across four runs, for comparison.
OLD_WITHIN_VISIT = "0.30-0.35"
OLD_CROSS_VISIT_CONTROL = "0.11-0.14"
DEFAULT_CONTEXT_N_VALUES = (0, 1, 2, 3)


def bigram_similarity(left: str, right: str) -> float:
    def bigrams(text):
        cleaned = re.sub(r"\s+", "", text)
        return {cleaned[i:i + 2] for i in range(len(cleaned) - 1)}
    a, b = bigrams(left), bigrams(right)
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def judge_context_arm(baseline: dict, candidate: dict) -> dict:
    """PLAN_CAM_PLAYBACK_UI.md §4.2's judgement, as code rather than a
    comment.

    `baseline` and `candidate` are each {"adjacent": float, "length_p50": int
    or float} for the n=0 arm and some n>0 arm respectively.

    - "copied": the candidate's adjacent-visit similarity is STRICTLY higher
      than the baseline's. This alone is disqualifying -- it is the
      2026-09-12 failure mode (the model echoing the sentence it was handed)
      -- regardless of what the length comparison says.
    - "shorter": the candidate's sentences got strictly shorter than the
      baseline's. Corroborating evidence, not disqualifying by itself.
    - "reopened": true only when the arm did NOT copy AND did NOT get
      shorter (both non-strict: a tie on either axis counts as "did not
      regress"). Only then does 2026-09-12's rejection reason fail to
      reproduce at this n, and the decision is back open rather than
      settled.
    """
    copied = candidate["adjacent"] > baseline["adjacent"]
    shorter = candidate["length_p50"] < baseline["length_p50"]
    return {"copied": copied, "shorter": shorter, "reopened": not copied and not shorter}


def context_arm_deltas(baseline: dict, candidate: dict) -> dict:
    """2026-09-17 review, issue B: judge_context_arm's strict `>` makes a
    +0.002 rise and a +0.160 rise both print as COPIED, which is the right
    call for the pass/fail decision but hides how big the effect was. Pure
    arithmetic, not a second judgement -- kept separate so the verdict logic
    above does not have to change to answer "how much", only "which way"."""
    return {
        "delta_adjacent": candidate["adjacent"] - baseline["adjacent"],
        "delta_length_p50": candidate["length_p50"] - baseline["length_p50"],
    }


def build_arm_specs(context_n_values):
    """Turns --context-n-values into the ordered list of arms this script
    runs, each a (label, context_n, legacy_template) tuple.

    Always: `("0", 0, False)` (baseline), then `("1-legacy", 1, True)` (the
    exact 2026-09-12 wording, unconditionally present regardless of whether
    1 is in `context_n_values` -- see the module docstring for why this arm
    may never be dropped: it is the only thing 0.281/36-char stays
    comparable to). Then one entry per requested n>0, using the uniform
    template -- `"1"` here is a DIFFERENT arm from `"1-legacy"` (same
    --context-n, different wording), which is the whole point of splitting
    them: the n=1/2/3 series must vary in exactly one thing."""
    specs = [("0", 0, False), ("1-legacy", 1, True)]
    added = {0}  # 0 is already the baseline; note "1-legacy" does NOT block a later plain "1"
    for n in context_n_values:
        if n == 0 or n in added:
            continue
        added.add(n)
        specs.append((str(n), n, False))
    return specs


def free_vram_mib() -> int:
    result = subprocess.run(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
                            capture_output=True, text=True)
    return -1 if result.returncode != 0 else int(result.stdout.strip().splitlines()[0])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--date", required=True)
    parser.add_argument("--file-db", default=r"D:\cctv\AgentDVR\Media\XML\fileDB.db3")
    parser.add_argument("--media-root", default=r"D:\cctv\AgentDVR\Media\WebServerRoot\Media\video")
    parser.add_argument("--ffmpeg", default=r"D:\uD\ffmpeg.exe")
    parser.add_argument("--llama-server", default=r"D:\tools\camera-vlm\llama.cpp\bin\llama-server.exe")
    parser.add_argument("--model", default=r"D:\tools\camera-vlm\models\Qwen3VL-4B-Instruct-Q4_K_M.gguf")
    parser.add_argument("--mmproj", default=r"D:\tools\camera-vlm\models\mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf")
    parser.add_argument("--object-id", type=int, default=2)
    parser.add_argument("--ctx-size", type=int, default=8192)
    parser.add_argument("--port", type=int, default=8735)
    parser.add_argument("--context-n-values", default=",".join(str(n) for n in DEFAULT_CONTEXT_N_VALUES),
                        help="comma-separated --context-n values to run, in order. Must include 0 "
                             "(the baseline every other value is judged against). Default is the "
                             "full PLAN_CAM_PLAYBACK_UI.md §4 sweep, 0/1/2/3.")
    args = parser.parse_args()
    context_n_values = [int(value) for value in args.context_n_values.split(",")]
    if 0 not in context_n_values:
        sys.exit("--context-n-values must include 0: every other value is judged against the n=0 baseline")
    arm_specs = build_arm_specs(context_n_values)

    if subprocess.run(["tasklist", "/FI", "IMAGENAME eq llama-server.exe", "/NH"],
                      capture_output=True, text=True).stdout.count("llama-server.exe"):
        sys.exit("refusing to start: a llama-server is already running")
    free = free_vram_mib()
    if free < REQUIRED_FREE_VRAM_MIB:
        sys.exit(f"refusing to start: free VRAM {free} MiB < {REQUIRED_FREE_VRAM_MIB} MiB")
    print(f"gate ok: free VRAM {free} MiB")

    workdir = tempfile.mkdtemp(prefix="verify-visit-narration-")
    events_path = os.path.join(workdir, "events.json")
    start = datetime.strptime(args.date, "%Y-%m-%d").astimezone()
    end = start + timedelta(days=1)

    # The real query_events.py, invoked the way the batch invokes it.
    # Local midnight expressed in UTC, which is the form query_events.py's
    # own usage line documents. The day boundary is local because that is what
    # "a day" means to whoever reads the timeline.
    def utc_z(moment):
        return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    query = subprocess.run(
        [sys.executable, os.path.join(CAMERA_VLM, "query_events.py"),
         "--file-db", args.file_db, "--object-id", str(args.object_id),
         "--start-iso", utc_z(start), "--end-iso", utc_z(end)],
        capture_output=True, text=True, encoding="utf-8")
    if query.returncode != 0:
        sys.exit(f"query_events.py failed: {query.stderr.strip()[:400]}")
    with open(events_path, "w", encoding="utf-8") as handle:
        handle.write(query.stdout)
    rows = json.loads(query.stdout)
    print(f"query_events.py returned {len(rows)} segments for {args.date}")

    server = None
    try:
        server = subprocess.Popen(
            [args.llama_server, "-m", args.model, "--mmproj", args.mmproj,
             "--host", "127.0.0.1", "--port", str(args.port),
             "-ngl", "999", "--ctx-size", str(args.ctx_size)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.monotonic() + 420
        ready = False
        while time.monotonic() < deadline:
            time.sleep(1.0)
            if server.poll() is not None:
                break
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{args.port}/health", timeout=2) as response:
                    if response.status == 200:
                        ready = True
                        break
            except (urllib.error.URLError, OSError):
                continue
        if not ready:
            sys.exit("llama-server never became ready")
        print("llama-server ready")

        # One arm per build_arm_specs() entry, all against the one loaded
        # server: "0" is production (no context at all); "1-legacy" is the
        # exact arm PLAN_CAM_VISIT.md §6.1 already measured as worse (reached
        # via --context-n 1 --context-legacy-template -- see narrate_visits.py's
        # build_prompt_text for why that request is byte-for-byte the old
        # --with-context one); "1"/"2"/"3" are PLAN_CAM_PLAYBACK_UI.md §4's new
        # question, all in the SAME uniform wording so they vary in exactly
        # one thing (see the module docstring for why "1-legacy" and "1" must
        # not collapse into one arm).
        #
        # Running only n=0 is what produced an uninterpretable number the
        # first time this was tried: 0.332 between adjacent visits could
        # equally mean "adjacent visits genuinely look alike" or "the model is
        # copying the sentence I handed it", and no amount of staring at one
        # number separates those. Running the other arms alongside it is what
        # answers that -- which is why every arm below runs against the same
        # day's same frames on the same loaded model.
        #
        # --output, not stdout, and read back with the encoding named
        # explicitly -- see narrate_visits.py's comment on why the day's
        # sentences must not travel through a Windows pipe. This is the same
        # single path run-narrative-batch.ps1 uses, which is the point: an
        # acceptance test exercising a path production doesn't use would prove
        # nothing about production.
        #
        # errors="replace" still applies to the child's stderr: one undecodable
        # byte in a logged OS message kills subprocess's reader THREAD, which
        # silently turns the captured streams into None.
        arms = {}
        for label, context_n, legacy_template in arm_specs:
            arm_name = f"context-n={label}"
            results_path = os.path.join(workdir, f"visits-n{label}.json")
            extra_args = ["--context-legacy-template"] if legacy_template else []
            started = time.monotonic()
            run = subprocess.run(
                [sys.executable, os.path.join(CAMERA_VLM, "narrate_visits.py"),
                 "--events", events_path, "--output", results_path,
                 "--port", str(args.port), "--context-n", str(context_n),
                 "--media-root", args.media_root, "--ffmpeg", args.ffmpeg,
                 "--workdir", workdir] + extra_args,
                capture_output=True, text=True, encoding="utf-8", errors="replace")
            elapsed = time.monotonic() - started
            print(f"\n--- arm: {arm_name} ---")
            print(run.stderr.strip())
            if run.returncode != 0:
                sys.exit(f"narrate_visits.py ({arm_name}) failed: {run.stdout[:400]}")
            with open(results_path, "r", encoding="utf-8") as handle:
                payload = json.load(handle)
            # Length only -- never the sentence itself. Same rule as every
            # other measurement in this directory.
            daily = payload["daily_summary"]
            print(f"daily summary: {'none' if daily is None else str(len(daily)) + ' chars'}")
            arms[label] = (payload["visits"], elapsed)
    finally:
        if server and server.poll() is None:
            server.terminate()
            try:
                server.wait(timeout=15)
            except subprocess.TimeoutExpired:
                server.kill()
        for name in os.listdir(workdir):
            os.unlink(os.path.join(workdir, name))
        os.rmdir(workdir)

    measured = {}
    for label, (results, elapsed) in arms.items():
        arm_name = f"context-n={label}"
        described = [row for row in results if row["summary"]]
        print(f"\n=== {arm_name}: {len(results)} visits narrated in {elapsed:.0f}s "
              f"({len(described)} with a sentence, {len(results) - len(described)} null) ===")
        if len(described) < 2:
            sys.exit(f"not enough described visits in arm {arm_name} to measure similarity")

        lengths = sorted(len(row["summary"]) for row in described)
        length_p50 = lengths[len(lengths) // 2]
        print(f"sentence length chars: min={lengths[0]} p50={length_p50} max={lengths[-1]}")
        segment_counts = sorted(row["segment_count"] for row in results)
        print(f"segments per visit: min={segment_counts[0]} "
              f"p50={segment_counts[len(segment_counts) // 2]} max={segment_counts[-1]}")

        pairs = [bigram_similarity(described[i]["summary"], described[j]["summary"])
                 for i in range(len(described)) for j in range(i + 1, len(described))]
        adjacent = [bigram_similarity(described[i]["summary"], described[i + 1]["summary"])
                    for i in range(len(described) - 1)]
        measured[label] = {
            "all_pairs": sum(pairs) / len(pairs),
            "adjacent": sum(adjacent) / len(adjacent),
            "length_p50": length_p50,
        }
        print(f"cross-visit similarity, all pairs: {measured[label]['all_pairs']:.3f} (n={len(pairs)})")
        print(f"cross-visit similarity, adjacent visits only: {measured[label]['adjacent']:.3f} (n={len(adjacent)})")

    print(f"\nbefore visits existed, per-segment sentences measured:")
    print(f"  within-visit consecutive {OLD_WITHIN_VISIT}, cross-visit control {OLD_CROSS_VISIT_CONTROL}")

    baseline = measured["0"]
    print("\n=== summary table (PLAN_CAM_PLAYBACK_UI.md §4.2) ===")
    print(f"{'arm':>9}  {'all-pairs':>9}  {'adjacent':>8}  {'Δadj':>7}  {'len p50':>7}  {'Δlen':>5}  verdict")
    print(f"{'0':>9}  {baseline['all_pairs']:>9.3f}  {baseline['adjacent']:>8.3f}  {'--':>7}  "
          f"{baseline['length_p50']:>7}  {'--':>5}  (baseline)")
    judgements = {}
    for label, _context_n, _legacy_template in arm_specs:
        if label == "0":
            continue
        candidate = measured[label]
        verdict = judge_context_arm(baseline, candidate)
        deltas = context_arm_deltas(baseline, candidate)
        judgements[label] = verdict
        verdict_label = "COPIED" if verdict["copied"] else ("REOPENED" if verdict["reopened"] else "inconclusive")
        print(f"{label:>9}  {candidate['all_pairs']:>9.3f}  {candidate['adjacent']:>8.3f}  "
              f"{deltas['delta_adjacent']:>+7.3f}  {candidate['length_p50']:>7}  "
              f"{deltas['delta_length_p50']:>+5}  {verdict_label}")

    all_pairs_ok = baseline["all_pairs"] <= 0.14
    any_reopened = any(verdict["reopened"] for verdict in judgements.values())
    print("\nPASS criteria:")
    print(f"  [{'PASS' if all_pairs_ok else 'FAIL'}] baseline (n=0) all-pairs {baseline['all_pairs']:.3f}"
          f" <= 0.14, the old cross-visit control's upper end. Above it and the model is still")
    print("         narrating the courtyard rather than what happened in it, independent of context-n.")
    for label, verdict in judgements.items():
        deltas = context_arm_deltas(baseline, measured[label])
        print(f"  [{label}] copied={verdict['copied']} shorter={verdict['shorter']} "
              f"reopened={verdict['reopened']} (Δadjacent {deltas['delta_adjacent']:+.3f}, "
              f"Δlen p50 {deltas['delta_length_p50']:+})")
        if verdict["reopened"]:
            print(f"         {label} does NOT reproduce the 2026-09-12 rejection reason (adjacent did "
                  "not rise, sentences did not shorten). That decision is back open for this arm, not settled.")
        elif verdict["copied"]:
            print(f"         {label} reproduces the 2026-09-12 failure mode: adjacent-visit similarity "
                  "rose over the n=0 baseline. Not going to production.")
    print("\nadjacent-only is higher than all-pairs by nature (visits minutes apart share light and")
    print("objects), which is why its absolute value is never the criterion -- only its movement from")
    print("the n=0 baseline is. The Δ columns exist so a barely-COPIED arm (+0.002) can be told apart")
    print("from an emphatically-COPIED one (+0.160) without that changing the verdict itself.")
    if not all_pairs_ok:
        sys.exit(1)
    if any_reopened:
        # Deliberately still a nonzero exit: same convention as the old
        # two-arm script had for its "context_still_worse" FAIL. It does not
        # mean production regressed -- it means a decision needs a human,
        # not that the pipeline is broken. See the printed detail above for
        # which arm and why.
        sys.exit(1)
    print("\nACCEPTED: baseline within range, no arm reopens the 2026-09-12 decision.")


if __name__ == "__main__":
    main()
