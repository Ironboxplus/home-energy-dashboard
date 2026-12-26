#!/usr/bin/env python3
"""Offline five-arm trial of the daily summary (PLAN-2026-11-06-daily-summary-ab.md).

    python verify-daily-summary-ab.py run    --data-dir D --key-file K [--round 2|3|4]
    python verify-daily-summary-ab.py report --data-dir D [--round 2|3|4]

`run` regenerates the daily summary of each test day with Qwen/Qwen3.5-4B on
SiliconFlow (the model, enable_thinking=false and temperature 0.2 production
uses), arms A-E, twice each, paced to --tpm tokens a minute so the production
narrator keeps its share of the account's 80k. It appends one JSON line per
call to <data-dir>/results/results.jsonl and skips calls already there, so a
stopped run resumes.

`report` reads those lines, scores them (§5), and writes metrics.md, the
blind-YYYY-MM-DD.md files + blind-key.json, and side-by-side.md.

`--round 4` (PLAN §11): arm H, one request per time block (a block whose
sentences name no action is written by code, no request), each answer
validated and retried once; G comes from round 3's results. `report` writes
metrics-r4.md, blind4-*.md + blind4-key.json (G against H only),
side-by-side4.md and grounding-h-run1.md / grounding-h-run2.md.

`--round 3` (PLAN §10): arm G, what people did per time block; F comes from
round 2's results. `run` makes one request per day and run, validates the
answer in code, and retries once with the specific errors; `report` writes
metrics-r3.md, blind3-*.md + blind3-key.json (F against G only),
side-by-side3.md and grounding-g-run1.md / grounding-g-run2.md (each phrase
beside the sentences of its block, for a person to check).

`--round 2` (PLAN §9): arms E2 and F, people from YOLO marks (ds_marks.json),
A taken from round 1's results; the report writes metrics-r2.md, blind2-*.md +
blind2-key.json and side-by-side2.md.

The key file is read inside `run` and goes nowhere else: not printed, not
logged, not written to results.
"""
import argparse
import importlib.util
import json
import os
import random
import sys
import time
import urllib.error
import urllib.request
from collections import deque

HERE = os.path.dirname(os.path.abspath(__file__))
CAMERA_VLM = os.path.dirname(HERE)
sys.path.insert(0, CAMERA_VLM)

import daily_facts as f  # noqa: E402

ARMS = "ABCDE"
ROUND2_RUN_ARMS = ("E2", "F")
ROUND2_ARMS = ("A", "E2", "F")
ROUND3_ARMS = ("F", "G")
TEST_FIRST, TEST_LAST = "2026-10-23", "2026-11-05"
STUCK_DAY = "2026-11-05"
SIDE_BY_SIDE_DAYS = ("2026-10-23", "2026-10-26", "2026-10-29", "2026-11-01", STUCK_DAY)
MODEL = "Qwen/Qwen3.5-4B"
URL = "https://api.siliconflow.cn/v1/chat/completions"
RATE_LIMITED_RETRIES = 6      # same as live_narrator.CLOUD_RATE_LIMITED_RETRIES
RATE_LIMITED_PAUSE = 10       # and the sleep it does on a 429
TRANSIENT_RETRY_SECONDS = (2, 5)
BLIND_SEED = 20261106


def load_bigram_similarity():
    """verify-visit-narration.py has a hyphen in its name, so it is imported by path."""
    spec = importlib.util.spec_from_file_location("verify_visit_narration", os.path.join(HERE, "verify-visit-narration.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.bigram_similarity


# ---------------------------------------------------------------- data

def load_marks(data_dir: str) -> list:
    with open(os.path.join(data_dir, "ds_marks.json"), encoding="utf-8") as handle:
        return f.person_marks_from_export(json.load(handle))


def load_days(data_dir: str, marks=None):
    """marks None: round 1 (keywords decide who is a person); else round 2."""
    with open(os.path.join(data_dir, "ds_events.json"), encoding="utf-8") as handle:
        days = f.rows_by_day(f.rows_from_export(json.load(handle)))
    order = sorted(days)
    facts = {day: f.day_facts(days[day], marks) for day in order}
    return days, order, facts


def test_days(order):
    return [day for day in order if TEST_FIRST <= day <= TEST_LAST]


def day_inputs(days, order, facts, day):
    """Everything a day's arms and scoring need."""
    index = order.index(day)
    previous = order[max(0, index - f.BASELINE_DAYS):index]
    base = f.baseline([facts[d] for d in previous])
    items = f.differences(facts[day], base)
    return {
        "base": base,
        "items": items,
        "facts_text": f.facts_block(facts[day]),
        "diff_text": f.differences_block(items),
        "previous_first": previous[0] if previous else None,
    }


# ---------------------------------------------------------------- run

class Pacer:
    """A sliding 60 s window of tokens spent; a request waits until its estimate fits."""

    def __init__(self, tokens_per_minute: int):
        self.limit = tokens_per_minute
        self.spent = deque()  # (time, tokens)

    def wait_for(self, estimate: int) -> float:
        waited = 0.0
        while True:
            now = time.monotonic()
            while self.spent and now - self.spent[0][0] >= 60.0:
                self.spent.popleft()
            used = sum(tokens for _, tokens in self.spent)
            if used + estimate <= self.limit or not self.spent:
                return waited
            pause = 60.0 - (now - self.spent[0][0]) + 0.05
            time.sleep(pause)
            waited += pause

    def charge(self, tokens: int):
        self.spent.append((time.monotonic(), tokens))

    def settle(self, tokens: int):
        """Replaces the last charge (an estimate) with the real usage."""
        self.spent[-1] = (self.spent[-1][0], tokens)


def post(key: str, body: dict, timeout: float = 600.0):
    request = urllib.request.Request(URL, data=json.dumps(body).encode("utf-8"), method="POST", headers={
        "Content-Type": "application/json", "Authorization": f"Bearer {key}"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def call(key: str, pacer: Pacer, body: dict, estimate: int) -> dict:
    """One request through the pacer; a 429 is waited out like narrator's _send."""
    record = {"waited": 0.0, "n429": 0, "error": None}
    transient = list(TRANSIENT_RETRY_SECONDS)
    attempt = 0
    while True:
        record["waited"] += pacer.wait_for(estimate)
        pacer.charge(estimate)
        started = time.monotonic()
        try:
            payload = post(key, body)
        except urllib.error.HTTPError as error:
            if error.code == 429 and attempt < RATE_LIMITED_RETRIES:
                attempt += 1
                record["n429"] += 1
                print(f"  429, waiting {RATE_LIMITED_PAUSE}s ({attempt}/{RATE_LIMITED_RETRIES})", flush=True)
                time.sleep(RATE_LIMITED_PAUSE)
                record["waited"] += RATE_LIMITED_PAUSE
                continue
            record["error"] = f"HTTP {error.code}"
            return record
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            if transient:
                time.sleep(transient.pop(0))
                continue
            record["error"] = f"{type(error).__name__}"
            return record
        record["seconds"] = round(time.monotonic() - started, 1)
        choice = payload["choices"][0]
        record["content"] = (choice["message"].get("content") or "").strip()
        record["finish_reason"] = choice.get("finish_reason")
        record["usage"] = payload.get("usage") or {}
        if record["usage"].get("total_tokens"):
            pacer.settle(record["usage"]["total_tokens"])
        record["reasoning_chars"] = len(choice["message"].get("reasoning_content") or "")
        return record


def results_path(data_dir: str) -> str:
    return os.path.join(data_dir, "results", "results.jsonl")


def load_results(data_dir: str) -> list:
    path = results_path(data_dir)
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def run_activity(key, pacer, rows, marks) -> dict:
    """Arm G for one day: one request over the time blocks, validated by code,
    one retry with the specific errors, then (at report time) the block's own
    sentence for whatever is still wrong. The record is the first call's with
    the retry's usage and waits added in."""
    blocks = f.person_blocks(rows, marks)
    rest = f.activity_request_text(blocks)
    body = f.build_request_body(MODEL, f.ACTIVITY_PROMPT, rest, f.TASK_MAX_TOKENS)
    record = call(key, pacer, body, len(f.ACTIVITY_PROMPT) + len(rest) + f.TASK_MAX_TOKENS)
    record.update({"blocks": len(blocks), "retried": False, "errors_first": [], "errors_retry": [], "retry_content": None,
                   "request_chars": len(f.ACTIVITY_PROMPT) + len(rest)})
    if record.get("error"):
        return record
    record["errors_first"] = f.validate_activity(record["content"], len(blocks))
    if record["errors_first"]:
        retry_rest = rest + "\n\n" + f.activity_retry_note(record["errors_first"])
        retry_body = f.build_request_body(MODEL, f.ACTIVITY_PROMPT, retry_rest, f.TASK_MAX_TOKENS)
        second = call(key, pacer, retry_body, len(f.ACTIVITY_PROMPT) + len(retry_rest) + f.TASK_MAX_TOKENS)
        record["retried"] = True
        record["n429"] += second["n429"]
        record["waited"] += second["waited"]
        if second.get("error"):
            record["retry_error"] = second["error"]
        else:
            record["retry_content"] = second["content"]
            record["errors_retry"] = f.validate_activity(second["content"], len(blocks))
            for field in ("prompt_tokens", "completion_tokens", "total_tokens"):
                record["usage"][field] = record["usage"].get(field, 0) + second["usage"].get(field, 0)
    return record


def run_block_activity(key, pacer, rows, marks) -> dict:
    """Arm H for one day: a block with no action in its sentences is written by
    code; every other block is one request, validated, retried once with the
    specific error. The record keeps every answer; the phrase shown is
    daily_facts.block_phrase(block, first, retry), recomputed at report time."""
    blocks = f.person_blocks(rows, marks)
    record = {"blocks": [], "requests": 0, "retries": 0, "n429": 0, "waited": 0.0, "error": None,
              "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}}

    def ask(rest):
        body = f.build_request_body(MODEL, f.ACTIVITY_BLOCK_PROMPT, rest, f.TASK_MAX_TOKENS)
        answer = call(key, pacer, body, len(f.ACTIVITY_BLOCK_PROMPT) + len(rest) + f.TASK_MAX_TOKENS)
        record["requests"] += 1
        record["n429"] += answer["n429"]
        record["waited"] += answer["waited"]
        for field in ("prompt_tokens", "completion_tokens", "total_tokens"):
            record["usage"][field] += (answer.get("usage") or {}).get(field, 0)
        return answer

    for number, block in enumerate(blocks, 1):
        entry = {"label": block["label"], "kind": "model", "first": None, "errors_first": None, "retry": None,
                 "errors_retry": None}
        if not f.block_has_action(block):
            entry["kind"] = "code"
            record["blocks"].append(entry)
            continue
        rest = f.block_request_text(block)
        first = ask(rest)
        if first.get("error"):
            entry["request_error"] = first["error"]
            record["blocks"].append(entry)
            continue
        entry["first"] = first["content"]
        entry["errors_first"] = f.block_phrase_error(first["content"])
        if entry["errors_first"]:
            second = ask(rest + "\n\n" + f.block_retry_note(entry["errors_first"]))
            record["retries"] += 1
            if second.get("error"):
                entry["retry_error"] = second["error"]
            else:
                entry["retry"] = second["content"]
                entry["errors_retry"] = f.block_phrase_error(second["content"])
        record["blocks"].append(entry)
    return record


def assert_arm_a_is_production():
    """§2.0: arm A must be what production sends. daily_facts keeps the prompt as
    a literal (pinned by its tests); here it is compared with the production one."""
    import narrate_visits
    if narrate_visits.DAILY_PROMPT != f.PRODUCTION_DAILY_PROMPT:
        sys.exit("daily_facts.PRODUCTION_DAILY_PROMPT no longer equals narrate_visits.DAILY_PROMPT")


def run(args) -> int:
    assert_arm_a_is_production()
    with open(args.key_file, encoding="utf-8") as handle:
        key = handle.read().strip()
    marks = load_marks(args.data_dir) if args.round >= 2 else None
    arms = {4: ("H",), 3: ("G",), 2: ROUND2_RUN_ARMS}.get(args.round, ARMS)
    days, order, facts = load_days(args.data_dir, marks)
    os.makedirs(os.path.join(args.data_dir, "results"), exist_ok=True)
    done = {(r["day"], r["arm"], r["run"]) for r in load_results(args.data_dir) if not r.get("error")}
    pacer = Pacer(args.tpm)
    todo = [(run_no, day, arm) for run_no in range(1, args.runs + 1) for day in test_days(order) for arm in arms
            if (day, arm, run_no) not in done]
    print(f"{len(todo)} calls to make ({len(done)} already done), pace {args.tpm} tokens/min", flush=True)
    started = time.monotonic()
    for number, (run_no, day, arm) in enumerate(todo, 1):
        inputs = day_inputs(days, order, facts, day)
        if arm == "G":
            record = run_activity(key, pacer, days[day], marks)
        elif arm == "H":
            record = run_block_activity(key, pacer, days[day], marks)
        else:
            prompt, rest, max_tokens = f.arm_input(arm, days[day], inputs["base"], marks)
            body = f.build_request_body(MODEL, prompt, rest, max_tokens)
            estimate = len(prompt) + len(rest) + max_tokens  # a Chinese character is about one token
            record = call(key, pacer, body, estimate)
        record.update({"day": day, "arm": arm, "run": run_no, "at": time.strftime("%Y-%m-%dT%H:%M:%S%z")})
        if arm not in ("G", "H"):
            record["request_chars"] = len(prompt) + len(rest)
        with open(results_path(args.data_dir), "a", encoding="utf-8", newline="\n") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        usage = record.get("usage") or {}
        print(f"[{number}/{len(todo)}] run{run_no} {day} {arm}: "
              f"{'ERR ' + record['error'] if record['error'] else str(usage.get('prompt_tokens')) + '+' + str(usage.get('completion_tokens')) + ' tokens'}"
              f" waited {record['waited']:.0f}s 429x{record['n429']} elapsed {(time.monotonic() - started) / 60:.1f}min", flush=True)
    return 0


# ---------------------------------------------------------------- report

def mean(values):
    values = list(values)
    return sum(values) / len(values) if values else float("nan")


def percentile50(values):
    ordered = sorted(values)
    return ordered[len(ordered) // 2] if ordered else float("nan")


def score_arm(arm, rows, days, order, facts, similarity):
    """§5's metrics for one arm. `rows`: its results, both runs."""
    by_key = {(r["day"], r["run"]): r for r in rows if not r.get("error")}
    days_tested = test_days(order)
    first = [by_key[(d, 1)]["content"] for d in days_tested if (d, 1) in by_key]
    pairs = [similarity(first[i], first[j]) for i in range(len(first)) for j in range(i + 1, len(first))]
    stability = [similarity(by_key[(d, 1)]["content"], by_key[(d, 2)]["content"])
                 for d in days_tested if (d, 1) in by_key and (d, 2) in by_key]
    outputs = [(r["day"], r["run"], r["content"]) for r in by_key.values()]
    lengths = [f.han_count(text) for _, _, text in outputs]
    errors = hits = 0
    covered = strict = total = invented = 0
    stuck = []
    for day, run_no, text in outputs:
        inputs = day_inputs(days, order, facts, day)
        blocks = (inputs["facts_text"],) + ((inputs["diff_text"],) if arm in "DE" else ())
        errors += f.fact_errors(text, *blocks)
        hits += f.forbidden_hits(text)
        if arm in "DE":
            scores = f.diff_line_scores(inputs["items"], text)
            covered += scores["covered"]
            strict += scores["covered_strict"]
            total += scores["total"]
            invented += scores["invented"]
        if day == STUCK_DAY:
            stuck.append(f.says_recording_stopped(text, facts[day]["last_recording_minutes"]))
    usage = [r.get("usage") or {} for r in rows if not r.get("error")]
    return {
        "arm": arm, "outputs": len(outputs), "failed": sum(1 for r in rows if r.get("error")),
        "templating": mean(pairs), "pairs": len(pairs),
        "forbidden": hits, "han_p50": percentile50(lengths), "han_max": max(lengths) if lengths else 0,
        "over_90": sum(1 for n in lengths if n > 90),
        "fact_errors": errors,
        "coverage": (covered / total) if total else None, "covered": covered, "strict": strict, "diff_items": total, "invented": invented,
        "stuck_day": stuck, "stability": mean(stability),
        "prompt_tokens": sum(u.get("prompt_tokens", 0) for u in usage),
        "completion_tokens": sum(u.get("completion_tokens", 0) for u in usage),
        "truncated": sum(1 for r in rows if r.get("finish_reason") == "length"),
        "n429": sum(r.get("n429", 0) for r in rows), "waited": sum(r.get("waited", 0.0) for r in rows),
    }


def metrics_markdown(scores: dict) -> str:
    base = scores["A"]["templating"]
    lines = ["| 组 | 输出数 | 失败 | 模板化(两两bigram,均值) | 比A低 | 套话 | 汉字p50 | 汉字最大 | >90字 | 事实错误 | 差异覆盖 | 虚构差异 | 11-05说出中断 | 稳定性(同日两次) | 截断 | prompt tok | completion tok |",
             "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for arm in ARMS:
        s = scores[arm]
        lines.append(
            f"| {arm} | {s['outputs']} | {s['failed']} | {s['templating']:.3f} | {(1 - s['templating'] / base) * 100:.0f}% | {s['forbidden']} | "
            f"{s['han_p50']} | {s['han_max']} | {s['over_90']} | {s['fact_errors']} | "
            f"{'-' if s['coverage'] is None else format(s['covered']) + '/' + format(s['diff_items']) + ' = ' + format(s['coverage'] * 100, '.0f') + '%（带数字 ' + format(s['strict']) + '）'} | "
            f"{'-' if s['coverage'] is None else s['invented']} | {sum(s['stuck_day'])}/{len(s['stuck_day'])} | {s['stability']:.3f} | {s['truncated']} | "
            f"{s['prompt_tokens']} | {s['completion_tokens']} |")
    return "\n".join(lines)


def write_blind(data_dir, days, order, facts, results):
    rng = random.Random(BLIND_SEED)
    key = {}
    out_dir = os.path.join(data_dir, "results")
    by = {(r["day"], r["arm"], r["run"]): r for r in results if not r.get("error")}
    for day in test_days(order):
        arms = [arm for arm in ARMS if (day, arm, 1) in by]
        rng.shuffle(arms)
        key[day] = {f"X{i + 1}": arm for i, arm in enumerate(arms)}
        lines = [f"# 盲评 {day}", "", "下面是同一天的事实（程序统计，准确），然后是五份汇总，顺序已打乱。请排出名次（1 = 最好）。", "",
                 "```", day_inputs(days, order, facts, day)["facts_text"], "```", ""]
        for i, arm in enumerate(arms):
            lines += [f"## X{i + 1}", "", by[(day, arm, 1)]["content"], ""]
        with open(os.path.join(out_dir, f"blind-{day}.md"), "w", encoding="utf-8", newline="\n") as handle:
            handle.write("\n".join(lines))
    with open(os.path.join(out_dir, "blind-key.json"), "w", encoding="utf-8", newline="\n") as handle:
        json.dump(key, handle, ensure_ascii=False, indent=1)


def write_side_by_side(data_dir, days, order, facts, results):
    by = {(r["day"], r["arm"], r["run"]): r for r in results if not r.get("error")}
    with open(os.path.join(data_dir, "ds_daily.json"), encoding="utf-8") as handle:
        stored = {r["date"]: r for r in json.load(handle)}
    names = {"A": "A 生产原样", "B": "B 事实块+清洗来访行(生产提示词)", "C": "C 新任务提示词", "D": "D +和平时比", "E": "E +只列重点来访"}
    lines = ["# side-by-side：A 组和其他各组（第 1 次输出）", "",
             "日期：" + "、".join(SIDE_BY_SIDE_DAYS) + "（规则：11-05 加上 14 个测试日里每隔 3 天取一天，没有按好坏挑）。", ""]
    for day in SIDE_BY_SIDE_DAYS:
        lines += [f"## {day}", "", "事实（程序统计）：", "", "```", day_inputs(days, order, facts, day)["facts_text"], "```", ""]
        if day in stored:
            lines += [f"- 生产已存的汇总（{stored[day]['model_version']}，夜间批处理，不是 Qwen3.5 重跑）：{stored[day]['summary']}", ""]
        for arm in ARMS:
            record = by.get((day, arm, 1))
            lines += [f"- **{names[arm]}**：" + (record["content"].replace("\n", " / ") if record else "（无）"), ""]
    with open(os.path.join(data_dir, "results", "side-by-side.md"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(lines))


def report(args) -> int:
    days, order, facts = load_days(args.data_dir)
    results = load_results(args.data_dir)
    similarity = load_bigram_similarity()
    scores = {arm: score_arm(arm, [r for r in results if r["arm"] == arm], days, order, facts, similarity) for arm in ARMS}
    table = metrics_markdown(scores)
    os.makedirs(os.path.join(args.data_dir, "results"), exist_ok=True)
    with open(os.path.join(args.data_dir, "results", "metrics.md"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(table + "\n")
    write_blind(args.data_dir, days, order, facts, results)
    write_side_by_side(args.data_dir, days, order, facts, results)
    print(table)
    print("429s:", {arm: scores[arm]["n429"] for arm in ARMS}, "waited s:", {arm: round(scores[arm]["waited"]) for arm in ARMS})
    return 0


# ---------------------------------------------------------------- round 2 report

def score_arm_round2(arm, rows, days, order, facts, marks, similarity):
    """§9.3's metrics for A, E2 or F. The line the model wrote is `focus` (the
    whole text for A, which has no lines); F's summary as a reader sees it is
    compose_summary(): its 重点 plus the two lines code wrote."""
    by_key = {(r["day"], r["run"]): r for r in rows if not r.get("error")}
    days_tested = test_days(order)

    def inputs_of(day):
        return day_inputs(days, order, facts, day)

    def focus_of(text):
        return text if arm == "A" else f.focus_line(text)

    def shown(day, text):
        return f.compose_summary(text, inputs_of(day)["items"]) if arm == "F" else text

    first = [focus_of(by_key[(d, 1)]["content"]) for d in days_tested if (d, 1) in by_key]
    pairs = [similarity(first[i], first[j]) for i in range(len(first)) for j in range(i + 1, len(first))]
    stability = [similarity(focus_of(by_key[(d, 1)]["content"]), focus_of(by_key[(d, 2)]["content"]))
                 for d in days_tested if (d, 1) in by_key and (d, 2) in by_key]
    errors = hits = invented = 0
    shown_lengths, focus_lengths, stuck, stuck_model_only = [], [], [], []
    diff_covered = diff_total = diff_invented = 0
    for (day, run_no), record in sorted(by_key.items()):
        text = record["content"]
        inputs = inputs_of(day)
        blocks = (inputs["facts_text"],) + ((inputs["diff_text"],) if arm != "A" else ())
        errors += f.fact_errors(focus_of(text), *blocks)
        hits += f.forbidden_hits(text)
        invented += f.invented_people(focus_of(text), f.marks_of_day(marks, day))
        shown_lengths.append(f.han_count(shown(day, text)))
        focus_lengths.append(f.han_count(focus_of(text)))
        if arm == "E2":
            scores = f.diff_line_scores(inputs["items"], text)
            diff_covered += scores["covered"]
            diff_total += scores["total"]
            diff_invented += scores["invented"]
        if day == STUCK_DAY:
            last = facts[day]["last_recording_minutes"]
            stuck.append(f.says_recording_stopped(shown(day, text), last))
            stuck_model_only.append(f.says_recording_stopped(focus_of(text), last))
    usage = [r.get("usage") or {} for r in rows if not r.get("error")]
    return {
        "arm": arm, "outputs": len(by_key), "failed": sum(1 for r in rows if r.get("error")),
        "templating": mean(pairs), "forbidden": hits, "fact_errors": errors, "invented_people": invented,
        "han_shown_p50": percentile50(shown_lengths), "han_shown_max": max(shown_lengths) if shown_lengths else 0,
        "han_focus_p50": percentile50(focus_lengths), "han_focus_max": max(focus_lengths) if focus_lengths else 0,
        "stuck": stuck, "stuck_model_only": stuck_model_only, "stability": mean(stability),
        "diff_covered": diff_covered, "diff_total": diff_total, "diff_invented": diff_invented,
        "prompt_tokens": sum(u.get("prompt_tokens", 0) for u in usage),
        "completion_tokens": sum(u.get("completion_tokens", 0) for u in usage),
        "truncated": sum(1 for r in rows if r.get("finish_reason") == "length"),
        "n429": sum(r.get("n429", 0) for r in rows), "waited": sum(r.get("waited", 0.0) for r in rows),
    }


def metrics_markdown_round2(scores: dict) -> str:
    base = scores["A"]["templating"]
    lines = ["| 组 | 输出数 | 失败 | 模板化（只算重点行；A 为全文） | 比 A 低 | 套话 | 事实错误 | 虚构的人 | 11-05 说出中断（读者看到的 / 只算模型写的） | 汉字 p50/最大（读者看到的） | 汉字 p50/最大（模型写的那行） | 同日两次相似度 | 截断 | prompt tok | completion tok |",
             "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for arm in ROUND2_ARMS:
        s = scores[arm]
        lines.append(
            f"| {arm} | {s['outputs']} | {s['failed']} | {s['templating']:.3f} | {(1 - s['templating'] / base) * 100:.0f}% | {s['forbidden']} | "
            f"{s['fact_errors']} | {s['invented_people']} | {sum(s['stuck'])}/{len(s['stuck'])} / {sum(s['stuck_model_only'])}/{len(s['stuck_model_only'])} | "
            f"{s['han_shown_p50']}/{s['han_shown_max']} | {s['han_focus_p50']}/{s['han_focus_max']} | {s['stability']:.3f} | {s['truncated']} | "
            f"{s['prompt_tokens']} | {s['completion_tokens']} |")
    e2 = scores["E2"]
    lines += ["", f"E2 的 和平时比 行（模型自己写）：覆盖 {e2['diff_covered']}/{e2['diff_total']}，虚构差异 {e2['diff_invented']} 次。"]
    return "\n".join(lines)


def write_blind_round2(data_dir, days, order, facts, results):
    rng = random.Random(BLIND_SEED + 2)
    out_dir = os.path.join(data_dir, "results")
    by = {(r["day"], r["arm"], r["run"]): r for r in results if not r.get("error")}
    key = {}
    for day in test_days(order):
        inputs = day_inputs(days, order, facts, day)
        arms = [arm for arm in ROUND2_ARMS if (day, arm, 1) in by]
        rng.shuffle(arms)
        key[day] = {f"X{i + 1}": arm for i, arm in enumerate(arms)}
        lines = [f"# 盲评（第二轮）{day}", "", "下面是同一天的事实（程序统计，准确），然后是三份汇总，顺序已打乱。请排出名次（1 = 最好）。", "",
                 "```", inputs["facts_text"], "```", ""]
        for i, arm in enumerate(arms):
            text = by[(day, arm, 1)]["content"]
            if arm == "F":
                text = f.compose_summary(text, inputs["items"])
            lines += [f"## X{i + 1}", "", text, ""]
        with open(os.path.join(out_dir, f"blind2-{day}.md"), "w", encoding="utf-8", newline="\n") as handle:
            handle.write("\n".join(lines))
    with open(os.path.join(out_dir, "blind2-key.json"), "w", encoding="utf-8", newline="\n") as handle:
        json.dump(key, handle, ensure_ascii=False, indent=1)


def write_side_by_side_round2(data_dir, days, order, facts, results):
    by = {(r["day"], r["arm"], r["run"]): r for r in results if not r.get("error")}
    names = {"A": "A 生产原样", "E2": "E2 YOLO 判人 + 模型写三行", "F": "F YOLO 判人 + 模型写重点、代码写其余两行"}
    lines = ["# side-by-side（第二轮）：A、E2、F（第 1 次输出）", "",
             "日期：" + "、".join(SIDE_BY_SIDE_DAYS) + "（同第一轮的规则）。", ""]
    for day in SIDE_BY_SIDE_DAYS:
        inputs = day_inputs(days, order, facts, day)
        lines += [f"## {day}", "", "事实（程序统计，YOLO 判人）：", "", "```", inputs["facts_text"], "```", ""]
        for arm in ROUND2_ARMS:
            record = by.get((day, arm, 1))
            text = "（无）"
            if record:
                text = f.compose_summary(record["content"], inputs["items"]) if arm == "F" else record["content"]
            lines += [f"- **{names[arm]}**：" + text.replace("\n", " / "), ""]
    with open(os.path.join(data_dir, "results", "side-by-side2.md"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(lines))


def report2(args) -> int:
    marks = load_marks(args.data_dir)
    days, order, facts = load_days(args.data_dir, marks)
    results = load_results(args.data_dir)
    similarity = load_bigram_similarity()
    scores = {arm: score_arm_round2(arm, [r for r in results if r["arm"] == arm], days, order, facts, marks, similarity)
              for arm in ROUND2_ARMS}
    table = metrics_markdown_round2(scores)
    os.makedirs(os.path.join(args.data_dir, "results"), exist_ok=True)
    with open(os.path.join(args.data_dir, "results", "metrics-r2.md"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(table + "\n")
    write_blind_round2(args.data_dir, days, order, facts, results)
    write_side_by_side_round2(args.data_dir, days, order, facts, results)
    print(table)
    print("429s:", {arm: scores[arm]["n429"] for arm in ROUND2_ARMS}, "waited s:", {arm: round(scores[arm]["waited"]) for arm in ROUND2_ARMS})
    return 0


# ---------------------------------------------------------------- round 3 report

def activity_final(record, blocks):
    """The phrases G's summary shows: the retry's answer when there was one, else the first."""
    text = record["retry_content"] if record.get("retry_content") else record["content"]
    return f.final_phrases(text, blocks)


def score_arm_g(rows, days, order, facts, marks):
    g_rows = [r for r in rows if not r.get("error")]
    phrases = grounded = fallback = blocks_total = 0
    lengths, line_counts, stuck = [], [], []
    first_errors = retry_errors = retried = 0
    low_overlap = []
    for record in g_rows:
        day = record["day"]
        blocks = f.person_blocks(days[day], marks)
        final = activity_final(record, blocks)
        blocks_total += len(blocks)
        line_counts.append(len(blocks))
        first_errors += len(record["errors_first"])
        retry_errors += len(record["errors_retry"])
        retried += 1 if record["retried"] else 0
        for number, (block, (phrase, source)) in enumerate(zip(blocks, final), 1):
            if source == "fallback":
                fallback += 1
                continue
            phrases += 1
            lengths.append(f.han_count(phrase))
            sources = [f.strip_times(f.strip_leading_time(row["summary"])) for row in block["visits"]]
            overlap = f.grounding_overlap(phrase, sources)
            grounded += 1 if overlap >= f.GROUNDING_OK else 0
            if overlap < f.GROUNDING_OK:
                low_overlap.append((day, record["run"], number, phrase, round(overlap, 2)))
        if day == STUCK_DAY:
            inputs = day_inputs(days, order, facts, day)
            stuck.append(f.recording_line(inputs["items"]) is not None)
    usage = [r.get("usage") or {} for r in g_rows]
    return {
        "outputs": len(g_rows), "failed": sum(1 for r in rows if r.get("error")), "blocks": blocks_total,
        "retried": retried, "first_errors": first_errors, "retry_errors": retry_errors,
        "fallback": fallback, "model_phrases": phrases, "grounded": grounded, "low_overlap": low_overlap,
        "han_p50": percentile50(lengths), "han_max": max(lengths) if lengths else 0,
        "blocks_p50": percentile50(line_counts), "blocks_max": max(line_counts) if line_counts else 0,
        "recording_line_1105": stuck,
        "prompt_tokens": sum(u.get("prompt_tokens", 0) for u in usage),
        "completion_tokens": sum(u.get("completion_tokens", 0) for u in usage),
        "n429": sum(r.get("n429", 0) for r in g_rows), "waited": sum(r.get("waited", 0.0) for r in g_rows),
    }


def g_text(record, blocks, items):
    return f.compose_activity_summary(blocks, activity_final(record, blocks), items)


def write_round3_files(data_dir, days, order, facts, marks, results):
    out_dir = os.path.join(data_dir, "results")
    by = {(r["day"], r["arm"], r["run"]): r for r in results if not r.get("error")}
    rng = random.Random(BLIND_SEED + 3)
    key = {}
    for day in test_days(order):
        inputs = day_inputs(days, order, facts, day)
        blocks = f.person_blocks(days[day], marks)
        shown = {"F": f.compose_summary(by[(day, "F", 1)]["content"], inputs["items"]),
                 "G": g_text(by[(day, "G", 1)], blocks, inputs["items"])}
        arms = ["F", "G"]
        rng.shuffle(arms)
        key[day] = {f"X{i + 1}": arm for i, arm in enumerate(arms)}
        lines = [f"# 盲评（第三轮）{day}", "", "下面是同一天的事实（程序统计，准确），然后是两份汇总，顺序已打乱。请排出名次（1 = 最好）。", "",
                 "```", inputs["facts_text"], "```", ""]
        for i, arm in enumerate(arms):
            lines += [f"## X{i + 1}", "", shown[arm], ""]
        with open(os.path.join(out_dir, f"blind3-{day}.md"), "w", encoding="utf-8", newline="\n") as handle:
            handle.write("\n".join(lines))
    with open(os.path.join(out_dir, "blind3-key.json"), "w", encoding="utf-8", newline="\n") as handle:
        json.dump(key, handle, ensure_ascii=False, indent=1)

    lines = ["# side-by-side（第三轮）：F 和 G（第 1 次输出）", "", "日期：" + "、".join(SIDE_BY_SIDE_DAYS) + "。", ""]
    for day in SIDE_BY_SIDE_DAYS:
        inputs = day_inputs(days, order, facts, day)
        blocks = f.person_blocks(days[day], marks)
        lines += [f"## {day}", "", "- **F 重点行由模型写**：" + f.compose_summary(by[(day, "F", 1)]["content"], inputs["items"]).replace("\n", " / "), "",
                  "- **G 按时段写做了什么**：" + g_text(by[(day, "G", 1)], blocks, inputs["items"]).replace("\n", " / "), ""]
    with open(os.path.join(out_dir, "side-by-side3.md"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(lines))

    for run_no in (1, 2):
        lines = [f"# G 的每一行和它那一段的来访描述（第 {run_no} 次输出）", "",
                 "每行：时间标签（代码写）、模型的短语、来源（model = 模型写的；fallback = 退回该段最长来访的原句）、"
                 f"词重叠（≥ {f.GROUNDING_OK} 为初筛通过）。下面缩进的是模型看到的该段每次来访的描述（时间已去掉）。", ""]
        for day in test_days(order):
            record = by.get((day, "G", run_no))
            if not record:
                continue
            blocks = f.person_blocks(days[day], marks)
            final = activity_final(record, blocks)
            note = ("，重写过一次" if record["retried"] else "") + (f"，首次错误：{'；'.join(record['errors_first'])}" if record["errors_first"] else "")
            lines += [f"## {day}{note}", ""]
            for number, (block, (phrase, source)) in enumerate(zip(blocks, final), 1):
                sources = [f.strip_times(f.strip_leading_time(row["summary"])) for row in block["visits"]]
                lines += [f"**{number}. {block['label']}　{phrase}**　[{source}，重叠 {f.grounding_overlap(phrase, sources):.2f}]", ""]
                lines += ["    - " + (text if len(text) <= f.ACTIVITY_SENTENCE_CHARS else text[:f.ACTIVITY_SENTENCE_CHARS] + "…") for text in sources]
                lines += [""]
        with open(os.path.join(out_dir, f"grounding-g-run{run_no}.md"), "w", encoding="utf-8", newline="\n") as handle:
            handle.write("\n".join(lines))


def report3(args) -> int:
    marks = load_marks(args.data_dir)
    days, order, facts = load_days(args.data_dir, marks)
    results = load_results(args.data_dir)
    similarity = load_bigram_similarity()
    g = score_arm_g([r for r in results if r["arm"] == "G"], days, order, facts, marks)
    f_score = score_arm_round2("F", [r for r in results if r["arm"] == "F"], days, order, facts, marks, similarity)
    shown = {}
    lengths = []
    for record in results:
        if record["arm"] == "G" and not record.get("error"):
            inputs = day_inputs(days, order, facts, record["day"])
            lengths.append(f.han_count(g_text(record, f.person_blocks(days[record["day"]], marks), inputs["items"])))
    lines = [
        "| 指标 | F（第二轮） | G |", "|---|---|---|",
        f"| 输出数 / 失败 | {f_score['outputs']} / {f_score['failed']} | {g['outputs']} / {g['failed']} |",
        f"| 模型文字里的事实错误 | {f_score['fact_errors']}（重点行） | 重写前 {g['first_errors']} 处（{g['retried']}/{g['outputs']} 次输出要重写），重写后 {g['retry_errors']} 处 |",
        f"| 虚构的人 | {f_score['invented_people']} | 不适用（G 不写时间，人数由代码按 YOLO 分段） |",
        f"| 段数 p50 / 最大 | - | {g['blocks_p50']} / {g['blocks_max']}（共 {g['blocks']} 段） |",
        f"| 退回原句的段 | - | {g['fallback']}/{g['blocks']} = {g['fallback'] / g['blocks'] * 100:.0f}% |",
        f"| 模型短语有依据（词重叠初筛 ≥ {f.GROUNDING_OK}） | - | {g['grounded']}/{g['model_phrases']} = {g['grounded'] / g['model_phrases'] * 100:.0f}%（待人工逐行核对） |",
        f"| 短语汉字 p50 / 最大 | - | {g['han_p50']} / {g['han_max']} |",
        f"| 读者看到的汉字 p50 / 最大 | {f_score['han_shown_p50']} / {f_score['han_shown_max']} | {percentile50(lengths)} / {max(lengths)} |",
        f"| 11-05 有「录像」那一行（代码写） | {sum(f_score['stuck'])}/{len(f_score['stuck'])} | {sum(g['recording_line_1105'])}/{len(g['recording_line_1105'])} |",
        f"| tokens（prompt + completion） | 沿用第二轮：{f_score['prompt_tokens']} + {f_score['completion_tokens']} | {g['prompt_tokens']} + {g['completion_tokens']}（含重写） |",
        f"| 429 / 等待秒数 | {f_score['n429']} / {f_score['waited']:.0f} | {g['n429']} / {g['waited']:.0f} |",
    ]
    if g["low_overlap"]:
        lines += ["", "词重叠低于初筛线的短语（交给人工核对）：", ""]
        lines += [f"- {day} 第 {run} 次 第 {n} 段「{phrase}」重叠 {overlap}" for day, run, n, phrase, overlap in g["low_overlap"]]
    table = "\n".join(lines)
    os.makedirs(os.path.join(args.data_dir, "results"), exist_ok=True)
    with open(os.path.join(args.data_dir, "results", "metrics-r3.md"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(table + "\n")
    write_round3_files(args.data_dir, days, order, facts, marks, results)
    print(table)
    return 0


# ---------------------------------------------------------------- round 4 report

def h_phrases(record, blocks):
    entries = record["blocks"]
    return [f.block_phrase(block, entry["first"], entry["retry"]) for block, entry in zip(blocks, entries)]


def stock_hits(phrases) -> int:
    """Lines with a stock word; the line code writes itself ("有人出现，...") is not counted."""
    return sum(1 for phrase, source in phrases if source != "code" and any(word in phrase for word in f.ACTIVITY_BANNED_WORDS))


def score_arm_h(rows, days, order, facts, marks):
    ok = [r for r in rows if not r.get("error")]
    total = code = fallback = model = grounded = retried = first_bad = retry_bad = stock = 0
    requests = 0
    lengths, stuck, low = [], [], []
    for record in ok:
        day = record["day"]
        blocks = f.person_blocks(days[day], marks)
        phrases = h_phrases(record, blocks)
        total += len(blocks)
        requests += record["requests"]
        retried += record["retries"]
        stock += stock_hits(phrases)
        for number, (block, entry, (phrase, source)) in enumerate(zip(blocks, record["blocks"], phrases), 1):
            first_bad += 1 if entry["errors_first"] else 0
            retry_bad += 1 if entry["errors_retry"] else 0
            if source == "code":
                code += 1
            elif source == "fallback":
                fallback += 1
            else:
                model += 1
                lengths.append(f.han_count(phrase))
                sources = [f.strip_times(f.strip_leading_time(row["summary"])) for row in block["visits"]]
                overlap = f.grounding_overlap(phrase, sources)
                grounded += 1 if overlap >= f.GROUNDING_OK else 0
                if overlap < f.GROUNDING_OK:
                    low.append((day, record["run"], number, phrase, round(overlap, 2)))
        if day == STUCK_DAY:
            stuck.append(f.recording_line(day_inputs(days, order, facts, day)["items"]) is not None)
    usage = [r.get("usage") or {} for r in ok]
    return {
        "outputs": len(ok), "failed": sum(1 for r in rows if r.get("error")), "blocks": total, "code": code,
        "fallback": fallback, "model": model, "grounded": grounded, "low_overlap": low, "requests": requests,
        "retried": retried, "first_bad": first_bad, "retry_bad": retry_bad, "stock": stock,
        "han_p50": percentile50(lengths), "han_max": max(lengths) if lengths else 0, "recording_line_1105": stuck,
        "prompt_tokens": sum(u.get("prompt_tokens", 0) for u in usage),
        "completion_tokens": sum(u.get("completion_tokens", 0) for u in usage),
        "n429": sum(r.get("n429", 0) for r in ok), "waited": sum(r.get("waited", 0.0) for r in ok),
    }


def h_text(record, blocks, items):
    return f.compose_activity_summary(blocks, h_phrases(record, blocks), items)


def write_round4_files(data_dir, days, order, facts, marks, results):
    out_dir = os.path.join(data_dir, "results")
    by = {(r["day"], r["arm"], r["run"]): r for r in results if not r.get("error")}
    rng = random.Random(BLIND_SEED + 4)
    key = {}
    for day in test_days(order):
        inputs = day_inputs(days, order, facts, day)
        blocks = f.person_blocks(days[day], marks)
        shown = {"G": g_text(by[(day, "G", 1)], blocks, inputs["items"]), "H": h_text(by[(day, "H", 1)], blocks, inputs["items"])}
        arms = ["G", "H"]
        rng.shuffle(arms)
        key[day] = {f"X{i + 1}": arm for i, arm in enumerate(arms)}
        lines = [f"# 盲评（第四轮）{day}", "", "下面是同一天的事实（程序统计，准确），然后是两份汇总，顺序已打乱。请排出名次（1 = 最好）。", "",
                 "```", inputs["facts_text"], "```", ""]
        for i, arm in enumerate(arms):
            lines += [f"## X{i + 1}", "", shown[arm], ""]
        with open(os.path.join(out_dir, f"blind4-{day}.md"), "w", encoding="utf-8", newline="\n") as handle:
            handle.write("\n".join(lines))
    with open(os.path.join(out_dir, "blind4-key.json"), "w", encoding="utf-8", newline="\n") as handle:
        json.dump(key, handle, ensure_ascii=False, indent=1)

    lines = ["# side-by-side（第四轮）：G 和 H（第 1 次输出）", "", "日期：" + "、".join(SIDE_BY_SIDE_DAYS) + "。", ""]
    for day in SIDE_BY_SIDE_DAYS:
        inputs = day_inputs(days, order, facts, day)
        blocks = f.person_blocks(days[day], marks)
        lines += [f"## {day}", "", "- **G 几段写在一次回答里**：" + g_text(by[(day, "G", 1)], blocks, inputs["items"]).replace("\n", " / "), "",
                  "- **H 一段一次请求**：" + h_text(by[(day, "H", 1)], blocks, inputs["items"]).replace("\n", " / "), ""]
    with open(os.path.join(out_dir, "side-by-side4.md"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(lines))

    for run_no in (1, 2):
        lines = [f"# H 的每一行和它那一段的来访描述（第 {run_no} 次输出）", "",
                 "每行：时间标签（代码写）、短语、来源（model = 模型写的；fallback = 退回该段最长来访的原句；code = 代码写的，描述里没有动作词）、"
                 f"词重叠（≥ {f.GROUNDING_OK} 为初筛通过；套话不再有特例）。下面缩进的是模型看到的该段每次来访的描述（时间已去掉，每条最长 {f.ACTIVITY_SENTENCE_CHARS} 字）。", ""]
        for day in test_days(order):
            record = by.get((day, "H", run_no))
            if not record:
                continue
            blocks = f.person_blocks(days[day], marks)
            phrases = h_phrases(record, blocks)
            lines += [f"## {day}", ""]
            for number, (block, entry, (phrase, source)) in enumerate(zip(blocks, record["blocks"], phrases), 1):
                sources = [f.strip_times(f.strip_leading_time(row["summary"])) for row in block["visits"]]
                notes = []
                if entry["errors_first"]:
                    notes.append(f"首次回答「{entry['first']}」不合格：{entry['errors_first']}")
                if entry["errors_retry"]:
                    notes.append(f"重写「{entry['retry']}」仍不合格：{entry['errors_retry']}")
                lines += [f"**{number}. {block['label']}　{phrase}**　[{source}，重叠 {f.grounding_overlap(phrase, sources):.2f}]"
                          + ("　" + "；".join(notes) if notes else ""), ""]
                lines += ["    - " + (t if len(t) <= f.ACTIVITY_SENTENCE_CHARS else t[:f.ACTIVITY_SENTENCE_CHARS] + "…") for t in sources]
                lines += [""]
        with open(os.path.join(out_dir, f"grounding-h-run{run_no}.md"), "w", encoding="utf-8", newline="\n") as handle:
            handle.write("\n".join(lines))


def report4(args) -> int:
    marks = load_marks(args.data_dir)
    days, order, facts = load_days(args.data_dir, marks)
    results = load_results(args.data_dir)
    g = score_arm_g([r for r in results if r["arm"] == "G"], days, order, facts, marks)
    h = score_arm_h([r for r in results if r["arm"] == "H"], days, order, facts, marks)
    g_stock = 0
    for record in results:
        if record["arm"] == "G" and not record.get("error"):
            g_stock += stock_hits(activity_final(record, f.person_blocks(days[record["day"]], marks)))
    lines = [
        "| 指标 | G（第三轮） | H |", "|---|---|---|",
        f"| 输出数 / 失败 | {g['outputs']} / {g['failed']} | {h['outputs']} / {h['failed']} |",
        f"| 段数 | {g['blocks']} | {h['blocks']} |",
        f"| 请求数 | {g['outputs'] + g['retried']}（含 {g['retried']} 次重写） | {h['requests']}（{h['requests'] - h['retried']} 段首次请求 + {h['retried']} 次重写） |",
        f"| 代码写的段 | 0 | {h['code']}/{h['blocks']} |",
        f"| 模型第一次回答不合格的段 | 7 次输出里有错（行数或时间词） | {h['first_bad']} 段 |",
        f"| 重写后仍不合格的段（退回原句） | - | {h['retry_bad']} 段 |",
        f"| 退回原句的段 | {g['fallback']}/{g['blocks']} = {g['fallback'] / g['blocks'] * 100:.0f}% | {h['fallback']}/{h['blocks']} = {h['fallback'] / h['blocks'] * 100:.1f}% |",
        f"| 套话命中（短暂出现 / 有人出现 / 无人） | {g_stock} | {h['stock']} |",
        f"| 模型写的短语：词重叠初筛 ≥ {f.GROUNDING_OK}（同一口径，套话无特例） | {g['grounded']}/{g['model_phrases']} = {g['grounded'] / g['model_phrases'] * 100:.0f}% | {h['grounded']}/{h['model']} = {h['grounded'] / h['model'] * 100:.0f}% |",
        f"| 短语汉字 p50 / 最大 | {g['han_p50']} / {g['han_max']} | {h['han_p50']} / {h['han_max']} |",
        f"| 11-05 有「录像」那一行（代码写） | {sum(g['recording_line_1105'])}/{len(g['recording_line_1105'])} | {sum(h['recording_line_1105'])}/{len(h['recording_line_1105'])} |",
        f"| tokens（prompt + completion） | 沿用第三轮：{g['prompt_tokens']} + {g['completion_tokens']} | {h['prompt_tokens']} + {h['completion_tokens']} |",
        f"| 429 / 等待秒数 | {g['n429']} / {g['waited']:.0f} | {h['n429']} / {h['waited']:.0f} |",
    ]
    if h["low_overlap"]:
        lines += ["", "H 里词重叠低于初筛线的短语（交给人工核对）：", ""]
        lines += [f"- {day} 第 {run} 次 第 {n} 段「{phrase}」重叠 {overlap}" for day, run, n, phrase, overlap in h["low_overlap"]]
    table = "\n".join(lines)
    os.makedirs(os.path.join(args.data_dir, "results"), exist_ok=True)
    with open(os.path.join(args.data_dir, "results", "metrics-r4.md"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(table + "\n")
    write_round4_files(args.data_dir, days, order, facts, marks, results)
    print(table)
    return 0


# ------------------------------------------------- §12 rescore of round 4 (H2)

def h2_phrases(record, blocks):
    return [f.block_phrase_2(block, entry["first"], entry["retry"]) for block, entry in zip(blocks, record["blocks"])]


def report5(args) -> int:
    """§12: H's stored answers, decided again under daily_facts.block_phrase_error_2.
    No request is sent. Writes results-r4b/ next to data_dir/results."""
    marks = load_marks(args.data_dir)
    days, order, _ = load_days(args.data_dir, marks)
    rows = sorted((r for r in load_results(args.data_dir) if r["arm"] == "H" and not r.get("error")),
                  key=lambda r: (r["run"], r["day"]))
    out_dir = os.path.join(args.data_dir, "results-r4b")
    os.makedirs(out_dir, exist_ok=True)
    total = {"h": {"code": 0, "model": 0, "fallback": 0}, "h2": {"code": 0, "model": 0, "fallback": 0}}
    unsent, changed, newly_model, h2_lengths, h2_low = [], [], [], [], []
    h2_grounded = h2_model = 0
    for run_no in (1, 2):
        lines = [f"# H2 的每一行和它那一段的来访描述（第 {run_no} 次输出，按 §12 的校验重新决定）", "",
                 "每行：时间标签、短语、来源（model / fallback / code）、词重叠（≥ "
                 f"{f.GROUNDING_OK} 为初筛通过）。「变」标出和第四轮原结果不同的行。下面缩进的是模型看到的该段每次来访的描述。", ""]
        for record in (r for r in rows if r["run"] == run_no):
            day = record["day"]
            blocks = f.person_blocks(days[day], marks)
            old, new = h_phrases(record, blocks), h2_phrases(record, blocks)
            lines += [f"## {day}", ""]
            for number, (block, entry, o, n) in enumerate(zip(blocks, record["blocks"], old, new), 1):
                total["h"][o[1]] += 1
                total["h2"][n[1]] += 1
                sources = [f.strip_times(f.strip_leading_time(row["summary"])) for row in block["visits"]]
                overlap = f.grounding_overlap(n[0], sources)
                if n[1] == "model":
                    h2_model += 1
                    h2_lengths.append(f.han_count(n[0]))
                    h2_grounded += 1 if overlap >= f.GROUNDING_OK else 0
                    if overlap < f.GROUNDING_OK:
                        h2_low.append((day, run_no, number, n[0], round(overlap, 2)))
                notes = []
                if n[1] != "code" and entry["first"] and f.block_phrase_error_2(entry["first"]) and entry["retry"] is None:
                    # the old check let the first answer through, so no rewrite was ever asked for
                    unsent.append((day, run_no, number, block["label"], entry["first"], f.block_phrase_error_2(entry["first"])))
                    notes.append(f"首次回答「{entry['first']}」新校验下不合格（{f.block_phrase_error_2(entry['first'])}），当时没有重写，按 §12.3 直接退回原句")
                if o != n:
                    changed.append((day, run_no, number, block["label"], o, n))
                    if n[1] == "model":
                        newly_model.append((day, run_no, number, n[0], round(overlap, 2)))
                lines += [f"**{number}. {block['label']}　{n[0]}**　[{n[1]}，重叠 {overlap:.2f}]" + ("　【变】" if o != n else "")
                          + ("　" + "；".join(notes) if notes else ""), ""]
                lines += ["    - " + (t if len(t) <= f.ACTIVITY_SENTENCE_CHARS else t[:f.ACTIVITY_SENTENCE_CHARS] + "…") for t in sources]
                lines += [""]
        with open(os.path.join(out_dir, f"grounding-h2-run{run_no}.md"), "w", encoding="utf-8", newline="\n") as handle:
            handle.write("\n".join(lines))

    blocks_total = sum(total["h"].values())
    pct = lambda n: f"{n}/{blocks_total} = {n / blocks_total * 100:.1f}%"  # noqa: E731
    lines = [
        "# 第四轮 H 按 §12 放宽校验后离线重算（H2）", "",
        "不发请求：用 results-r4/results.jsonl 里已存的首次回答和重写回答，按新校验重新决定每段的最终短语。", "",
        "| 指标 | H | H2 |", "|---|---|---|",
        f"| 段数 | {blocks_total} | {blocks_total} |",
        f"| 代码写的段 | {total['h']['code']} | {total['h2']['code']} |",
        f"| 模型写的段 | {total['h']['model']} | {total['h2']['model']} |",
        f"| 退回原句的段 | {pct(total['h']['fallback'])} | {pct(total['h2']['fallback'])} |",
        f"| 其中：新校验下首次不合格、当时没有重写、不补请求而直接退回原句的段 | - | {len(unsent)} |",
        f"| 改变了结果的段 | - | {len(changed)} |",
        f"| 其中新变成模型写的段 | - | {len(newly_model)} |",
        f"| 模型写的短语：词重叠初筛 ≥ {f.GROUNDING_OK} | 沿用第四轮：85/113 = 75% | {h2_grounded}/{h2_model} = {h2_grounded / h2_model * 100:.0f}%（待人工逐行核对） |",
        f"| 短语汉字 p50 / 最大 | 16 / 20 | {percentile50(h2_lengths)} / {max(h2_lengths)} |",
        "| 请求数 | 143 | 0（离线） |", "",
        "## 退回原句仍然留下的段", "",
    ]
    stays = []
    for run_no in (1, 2):
        for record in (r for r in rows if r["run"] == run_no):
            blocks = f.person_blocks(days[record["day"]], marks)
            for number, (block, entry, n) in enumerate(zip(blocks, record["blocks"], h2_phrases(record, blocks)), 1):
                if n[1] == "fallback":
                    if entry["first"] is None:
                        stays.append(f"- {record['day']} 第 {run_no} 次 第 {number} 段 {block['label']}：没有回答，请求出错 "
                                     f"{entry.get('request_error')}（第四轮当时就退回原句，与校验无关）")
                        continue
                    stays.append(f"- {record['day']} 第 {run_no} 次 第 {number} 段 {block['label']}：首次「{entry['first']}」"
                                 f"（{f.block_phrase_error_2(entry['first'])}）；"
                                 + (f"重写「{entry['retry']}」（{f.block_phrase_error_2(entry['retry'])}）" if entry["retry"] else "没有重写"))
    lines += stays + ["", "## 改变了结果的每一段（前 → 后）", ""]
    for day, run_no, number, label, o, n in changed:
        lines += [f"- {day} 第 {run_no} 次 第 {number} 段 {label}", f"    - 前（H，{o[1]}）：{o[0]}", f"    - 后（H2，{n[1]}）：{n[0]}"]
    if h2_low:
        lines += ["", "H2 里词重叠低于初筛线的短语（交给人工核对）：", ""]
        lines += [f"- {day} 第 {run} 次 第 {n} 段「{phrase}」重叠 {overlap}" for day, run, n, phrase, overlap in h2_low]
    table = "\n".join(lines)
    with open(os.path.join(out_dir, "metrics-r4b.md"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(table + "\n")
    print(table)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=("run", "report"))
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--key-file")
    parser.add_argument("--tpm", type=int, default=20_000)
    parser.add_argument("--runs", type=int, default=2)
    parser.add_argument("--round", type=int, choices=(1, 2, 3, 4, 5), default=1)
    args = parser.parse_args()
    if args.command == "run":
        if not args.key_file:
            parser.error("run needs --key-file")
        return run(args)
    return {1: report, 2: report2, 3: report3, 4: report4, 5: report5}[args.round](args)


if __name__ == "__main__":
    sys.exit(main())
