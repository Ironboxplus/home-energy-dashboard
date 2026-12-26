"""The daily summary's inputs, computed by code (PLAN-2026-11-06-daily-summary-ab.md).

The 4B model is only asked to put facts into words; what the facts ARE (counts,
first/last person, gaps, how the day differs from the last 14) is computed
here, as pure functions pinned byte-for-byte by tests/test_daily_facts.py.
Everything is Shanghai time, same as live_narrator.shanghai_day.

Rows are dicts {"start": aware datetime, "end": aware datetime, "summary": str}
(see rows_from_export). Nothing in this file does I/O or calls a model.
"""

import json
import re
from datetime import datetime, timedelta, timezone

SHANGHAI = timezone(timedelta(hours=8))

# --- §2.1 visit classification -------------------------------------------
# Negated person phrases are removed first: "空无一人" must not count as a
# person just because it contains 人.
NEGATED_PERSON = re.compile(
    r"空无一人|(?:没有出现|没有|并没有|并无|无任何|未发生任何|未出现|未发现|未见|不见|无)"
    r"(?:任何)?(?:明显)?(?:的)?(?:人员|人物|行人|人)"
    r"(?:(?:或|和|及|与|、)(?:任何)?(?:动物|小动物|物体|物品|猫|狗))*"
)
PERSON_WORDS = ("人", "男", "女", "孩", "骑", "驾驶", "身影", "者", "名")
ANIMAL_WORDS = ("猫", "狗", "犬", "鸡", "鸟", "鸭", "鹅", "动物")
QUIET_WORDS = ("静止", "无明显", "没有人", "空无一人", "无人", "没有任何人", "未发生任何",
               "没有任何变化", "无变化", "保持不变")
FAULT_WORDS = ("故障", "干扰", "花屏", "黑屏", "画面异常", "无信号")
VEHICLE_WORDS = ("车", "货")
MULTI_WORDS = ("多名", "两名", "三名", "几名", "数名", "多人", "两人", "三人", "另一名")

# --- §2.2 / §2.3 constants ------------------------------------------------
BUCKETS = ((0, 6), (6, 9), (9, 12), (12, 15), (15, 18), (18, 21), (21, 24))
NIGHT_BUCKETS = (0, 6)  # indices into BUCKETS: 0-6 and 21-24
QUOTE_CHARS = 40
LONGEST_VISITS = 3
BASELINE_DAYS = 14

DIFF_COUNT_RATIO = 0.30
DIFF_COUNT_MIN = 5
DIFF_TIME_MINUTES = 60
DIFF_BUCKET_NEW = 2         # usual median 0, today at least this many
DIFF_NIGHT_BUCKET_NEW = 1   # same, but in the 0-6 / 21-24 buckets
DIFF_BUCKET_GONE = 3        # usual median at least this, today 0
DIFF_LAST_RECORDING_MINUTES = 120  # earlier than the 10th percentile by this much
LONG_GAP_MINUTES = 60

# --- §2.4 key visits ------------------------------------------------------
KEY_VISITS = 8
KEY_DURATION_CAP_MINUTES = 20
KEY_RARE_BUCKET_MEDIAN = 1  # a bucket whose usual median is at most this is "rarely visited"
W_DURATION = 1.0            # times min(minutes / cap, 1)
W_RARE_HOUR = 2.0
W_FIRST_OR_LAST = 1.5
W_VEHICLE_OR_MULTI = 1.0

# --- round 2 (§9): people come from YOLO marks -------------------------------
# camera_detection_mark rows whose patterns include "person". Between 0 and 6 am
# the detector also boxes a static object at the right edge of the yard and a
# garment hanging in the back doorway, at confidence 0.60-0.735; a person walking
# through scores >= 0.87. Sample of 30 night marks (10-23..11-05, seed 20261107)
# looked at frame by frame: 3 real at >= 0.896, 27 false at <= 0.735; of all 592
# night marks none lies between 0.74 and 0.89; and all 46 night marks >= 0.75 were
# checked too and are real people. So at night a mark counts only from this value;
# by day there is no threshold (day marks start at p10 0.816).
NIGHT_PERSON_CONFIDENCE = 0.8
NIGHT_END_HOUR = 6

FORBIDDEN_PHRASES = ("清晨至", "午后至", "傍晚至夜间", "整体", "基本静止", "这是一段", "监控录像", "画面显示")

# --- §3 prompts -----------------------------------------------------------
PRODUCTION_DAILY_PROMPT = (
    "下面是同一天里按时间先后记录的每一次活动的描述。用一到两句简短的中文说清这一天"
    "大致的情况，比如哪些时段有人来、哪些时段一直没有动静。只根据下面列出的内容来说，"
    "不要补充没有提到的事情，不要猜测任何人的身份，不要逐条复述。"
)
PRODUCTION_MAX_TOKENS = 160
TASK_MAX_TOKENS = 200

_TASK_INTRO = (
    "下面是家里院子这一天的监控记录，写给家里人看，让他们读一眼就知道有没有需要注意的事。\n"
    "这个院子的日常是：晾晒和整理蔬菜、搬运货物、骑或开三轮车和电动车、猫狗走动。"
    "这些是平常的事，只用一句话概括，不要展开。\n"
    "只根据下面给出的“事实”和“来访”来写：数字和时间以事实为准，不要自己数，"
    "不要补充没有提到的事情，不要猜测任何人的身份。\n"
)
_TASK_FOCUS = "重点：最值得知道的一两件事；没有就写“没什么特别的”。\n"
_TASK_HEAD = _TASK_INTRO + "按下面的格式写，最多三行，三行合计不超过 90 个汉字：\n" + _TASK_FOCUS
_TASK_COMPARE = (
    "和平时比：只照抄或改写“和平时比”里列出的条目，不要自己推断比平时多或少；没有条目就写“无”。\n"
)
_TASK_RECORDING = "录像：只在事实里说到录像中断或长时间没有录像时才写这一行，否则不要写这一行。\n"
_TASK_FORBID = "不要用这些词：清晨至、午后至、傍晚至夜间、整体、基本静止、这是一段、监控录像、画面显示。"
_TASK_TAIL = _TASK_RECORDING + _TASK_FORBID
TASK_PROMPT = _TASK_HEAD + _TASK_TAIL
TASK_PROMPT_WITH_COMPARE = _TASK_HEAD + _TASK_COMPARE + _TASK_TAIL
# Round 2, arm F: the model writes the 重点 line only; the other two are code's.
TASK_PROMPT_FOCUS_ONLY = (
    _TASK_INTRO + "按下面的格式写，只写“重点”一行，不超过 90 个汉字：\n" + _TASK_FOCUS
    + "“和平时比”和“录像”两项由程序另外写，你不用写。\n" + _TASK_FORBID)


# --- rows -------------------------------------------------------------------

def parse_iso(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00")).astimezone(SHANGHAI)


def rows_from_export(records) -> list:
    """camera_event_narrative rows (event_start, event_end, summary) -> rows,
    in start order, rows without a sentence dropped (the live path only sends
    described visits)."""
    rows = [{"start": parse_iso(r["event_start"]), "end": parse_iso(r["event_end"]), "summary": r["summary"]}
            for r in records if r.get("summary")]
    return sorted(rows, key=lambda row: row["start"])


def person_marks_from_export(records) -> list:
    """camera_detection_mark rows -> the marks that count as a person: a
    "person" pattern, and between 0 and NIGHT_END_HOUR only from
    NIGHT_PERSON_CONFIDENCE (see there). Start order."""
    marks = []
    for record in records:
        if "person" not in json.loads(record["patterns"]):
            continue
        start = parse_iso(record["start"])
        if start.hour < NIGHT_END_HOUR and record["confidence"] < NIGHT_PERSON_CONFIDENCE:
            continue
        marks.append({"start": start, "end": parse_iso(record["end"]), "confidence": record["confidence"]})
    return sorted(marks, key=lambda mark: mark["start"])


def marks_of_day(marks, day: str) -> list:
    return [mark for mark in marks if mark["start"].strftime("%Y-%m-%d") == day]


def has_person_mark(row, marks) -> bool:
    """A visit is a person visit when a counting mark overlaps it in time."""
    return any(mark["start"] <= row["end"] and mark["end"] >= row["start"] for mark in marks)


def person_times(row, marks):
    """(first, last) time a counting mark inside this visit starts, clipped to
    the visit. A 20-minute visit with one walker in it is a person visit, and
    the person is there at the mark's time, not at the visit's start."""
    inside = [mark["start"] for mark in marks if mark["start"] <= row["end"] and mark["end"] >= row["start"]]
    return max(min(inside), row["start"]), min(max(inside), row["end"])


def person_mark_starts(row, marks) -> list:
    """Every time a counting mark inside this visit starts, clipped to the visit."""
    return [min(max(mark["start"], row["start"]), row["end"])
            for mark in marks if mark["start"] <= row["end"] and mark["end"] >= row["start"]]


def day_of(row) -> str:
    return row["start"].strftime("%Y-%m-%d")


def rows_by_day(rows) -> dict:
    days = {}
    for row in rows:
        days.setdefault(day_of(row), []).append(row)
    return days


def minutes_of_day(moment: datetime) -> int:
    return moment.hour * 60 + moment.minute


def hhmm(minutes: float) -> str:
    minutes = int(round(minutes))
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def duration_minutes(row) -> int:
    return max(1, int(round((row["end"] - row["start"]).total_seconds() / 60)))


# --- §2.1 -------------------------------------------------------------------

def classify(summary: str, person=None) -> dict:
    """Four flags; a visit is at most one of person / animal_only / quiet (or
    none of them), and may also be a fault. `person` None: the round-1 keyword
    rule decides; True/False: the caller (YOLO marks, round 2) already did."""
    without_negations = NEGATED_PERSON.sub("", summary)
    if person is None:
        person = any(word in without_negations for word in PERSON_WORDS)
    animal = any(word in without_negations for word in ANIMAL_WORDS)
    quiet = any(word in summary for word in QUIET_WORDS)
    return {
        "person": person,
        "animal_only": animal and not person,
        "quiet": quiet and not person and not animal,
        "fault": any(word in summary for word in FAULT_WORDS),
    }


# --- §2.2 -------------------------------------------------------------------

def bucket_index(moment: datetime) -> int:
    for index, (start, end) in enumerate(BUCKETS):
        if start <= moment.hour < end:
            return index
    raise ValueError(moment)


def quote(summary: str) -> str:
    cleaned = strip_leading_time(summary)
    return cleaned if len(cleaned) <= QUOTE_CHARS else cleaned[:QUOTE_CHARS] + "…"


def day_facts(rows, marks=None, first_person_from_hour=None) -> dict:
    """The day's facts from its rows (one Shanghai day, start order).
    `first_person_from_hour`: "first_person" is the earliest person at or after that hour of the day
    (production: PRODUCTION_FIRST_PERSON_FROM_HOUR); None keeps every hour. Only "first_person"
    changes: the buckets and "last_person" still count the night."""
    flags = visit_flags(rows, marks)
    person_rows = [row for row, flag in zip(rows, flags) if flag["person"]]
    if marks is None:
        first_times, last_times = [row["start"] for row in person_rows], [row["start"] for row in person_rows]
        if first_person_from_hour is not None:
            first_times = [t for t in first_times if t.hour >= first_person_from_hour]
    else:
        pairs = [person_times(row, marks) for row in person_rows]
        first_times, last_times = [pair[0] for pair in pairs], [pair[1] for pair in pairs]
        if first_person_from_hour is not None:
            first_times = [t for row in person_rows for t in person_mark_starts(row, marks)
                           if t.hour >= first_person_from_hour]
    buckets = [0] * len(BUCKETS)
    for row in person_rows:
        buckets[bucket_index(row["start"])] += 1
    longest = sorted(person_rows, key=lambda row: (-(row["end"] - row["start"]).total_seconds(), row["start"]))
    longest = sorted(longest[:LONGEST_VISITS], key=lambda row: row["start"])

    day_start = rows[0]["start"].replace(hour=0, minute=0, second=0, microsecond=0)
    midnight = day_start + timedelta(days=1)
    gap_start, gap_end, gap_best = None, None, timedelta(0)
    previous_end = None
    for row in rows:
        if previous_end is not None and row["start"] - previous_end > gap_best:
            gap_start, gap_end, gap_best = previous_end, row["start"], row["start"] - previous_end
        previous_end = row["end"] if previous_end is None else max(previous_end, row["end"])
    if midnight - previous_end > gap_best:
        gap_start, gap_end, gap_best = previous_end, midnight, midnight - previous_end

    return {
        "total": len(rows),
        "person": len(person_rows),
        "animal_only": sum(flag["animal_only"] for flag in flags),
        "quiet": sum(flag["quiet"] for flag in flags),
        "fault": sum(flag["fault"] for flag in flags),
        "first_person": min(first_times) if first_times else None,
        "last_person": max(last_times) if person_rows else None,
        "first_recording": rows[0]["start"],
        # A visit that runs past midnight ends at 24:00 for this day: 1440, not 00:05.
        "last_recording_minutes": int((min(previous_end, midnight) - day_start).total_seconds() // 60),
        "buckets": buckets,
        "longest": longest,
        "gap": (gap_start, gap_end),
    }


def bucket_label(index: int) -> str:
    start, end = BUCKETS[index]
    return f"{start}–{end}"


def facts_block(facts: dict) -> str:
    lines = ["今天的事实（由程序统计，准确）："]
    counts = f"来访 {facts['total']} 次，其中有人 {facts['person']} 次、只有动物 {facts['animal_only']} 次、无动静 {facts['quiet']} 次"
    other = facts["total"] - facts["person"] - facts["animal_only"] - facts["quiet"]
    if other > 0:
        counts += f"、其他 {other} 次"
    counts += f"；另有 {facts['fault']} 条画面故障记录。" if facts["fault"] else "。"
    lines.append("- " + counts)
    if facts["person"] and facts["first_person"] is not None:
        lines.append(f"- 有人：最早 {facts['first_person']:%H:%M}，最晚 {facts['last_person']:%H:%M}。")
    elif facts["person"]:
        lines.append(f"- 有人：{facts['person']} 次，最晚 {facts['last_person']:%H:%M}。")
    else:
        lines.append("- 有人：全天没有。")
    lines.append("- 分时段有人来访：" + "，".join(
        f"{bucket_label(i)} 点 {count} 次" for i, count in enumerate(facts["buckets"])) + "。")
    if facts["longest"]:
        lines.append("- 持续最久：" + "；".join(
            f"{row['start']:%H:%M} 起 {duration_minutes(row)} 分钟「{quote(row['summary'])}」"
            for row in facts["longest"]) + "。")
    gap_start, gap_end = facts["gap"]
    if gap_start is not None:
        gap_minutes = int(round((gap_end - gap_start).total_seconds() / 60))
        lines.append(f"- 最长空档：{gap_start:%H:%M} 到 {'24:00' if gap_end.hour == 0 and gap_end.minute == 0 else format(gap_end, '%H:%M')}"
                     f"（{gap_minutes // 60} 小时 {gap_minutes % 60} 分钟）。")
    last = facts["last_recording_minutes"]
    tail = 24 * 60 - last
    lines.append(f"- 最后一段录像 {hhmm(last)}，之后到 24:00 没有任何录像。" if tail >= LONG_GAP_MINUTES
                 else f"- 最后一段录像 {hhmm(last)}。")
    return "\n".join(lines)


# --- visit lines ------------------------------------------------------------

_LEADING_TIME = re.compile(
    r"^(?:从\s*|约\s*)?(?:(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜间|深夜)\s*)?"
    r"(?:\d{1,2}\s*[:：]\s*\d{2}(?:\s*[:：]\s*\d{2})?|\d{1,2}\s*点(?:\s*\d{1,2}\s*分)?(?:\s*\d{1,2}\s*秒)?)"
    r"(?:\s*(?:至|到|-|~|—)\s*(?:(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜间|深夜)\s*)?"
    r"(?:\d{1,2}\s*[:：]\s*\d{2}(?:\s*[:：]\s*\d{2})?|\d{1,2}\s*点(?:\s*\d{1,2}\s*分)?(?:\s*\d{1,2}\s*秒)?))?"
    r"(?:\s*(?:左右|起|开始|期间|之间))*\s*[，,：:]?\s*"
)


def strip_leading_time(summary: str) -> str:
    """Drops the time a sentence starts with; the code adds its own."""
    stripped = _LEADING_TIME.sub("", summary, count=1).strip()
    return stripped or summary.strip()


def visit_flags(rows, marks=None) -> list:
    """marks None: round-1 keywords. Otherwise a visit is a person when a mark overlaps it."""
    if marks is None:
        return [classify(row["summary"]) for row in rows]
    return [classify(row["summary"], person=has_person_mark(row, marks)) for row in rows]


def is_listed(flag: dict) -> bool:
    """§2.2: quiet visits and picture faults are only counted, not listed
    (a visit that has a person in it stays, even when it also mentions a fault)."""
    return not flag["quiet"] and not (flag["fault"] and not flag["person"])


def visit_line(row) -> str:
    return f"{row['start']:%H:%M}（{duration_minutes(row)} 分钟）{strip_leading_time(row['summary'])}"


def visit_lines(rows, marks=None) -> str:
    return "\n".join(visit_line(row) for row, flag in zip(rows, visit_flags(rows, marks)) if is_listed(flag))


# --- §2.3 baseline and differences ------------------------------------------

def quantile(values, q: float) -> float:
    ordered = sorted(values)
    position = (len(ordered) - 1) * q
    low = int(position)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


def _spread(values) -> dict:
    return {"median": quantile(values, 0.5), "p10": quantile(values, 0.1), "p90": quantile(values, 0.9)}


def baseline(day_facts_list) -> dict:
    """Median / p10 / p90 over the previous days' facts. First/last person
    skip days with nobody; an empty list gives None."""
    if not day_facts_list:
        return None
    result = {"days": len(day_facts_list)}
    result["total"] = _spread([f["total"] for f in day_facts_list])
    result["person"] = _spread([f["person"] for f in day_facts_list])
    for key in ("first_person", "last_person"):
        values = [minutes_of_day(f[key]) for f in day_facts_list if f[key] is not None]
        result[key] = _spread(values) if values else None
    result["buckets"] = [_spread([f["buckets"][i] for f in day_facts_list]) for i in range(len(BUCKETS))]
    result["last_recording"] = _spread([f["last_recording_minutes"] for f in day_facts_list])
    return result


def _count(value: float) -> int:
    return int(value + 0.5)


def delta_text(minutes: int) -> str:
    hours, rest = divmod(int(minutes), 60)
    if hours and rest:
        return f"{hours} 小时 {rest} 分钟"
    return f"{hours} 小时" if hours else f"{rest} 分钟"


def _earlier_later(today_minutes: int, usual_minutes: float, word_early: str, word_late: str) -> str:
    usual = int(round(usual_minutes))
    return f"{word_early if today_minutes < usual else word_late} {delta_text(abs(today_minutes - usual))}"


def differences(facts: dict, base: dict) -> list:
    """Items {"text", "times", "strings"}: only what crosses a threshold.
    `times` are today's HH:MM and `strings` today's counts/labels the line
    names, `words` what a clause must also say for a time to count as being
    about this item (the last recording and the last person can be a minute
    apart); the scorer uses them to see whether the model's line mentions it."""
    items = []
    if base is None:
        return items

    last = facts["last_recording_minutes"]
    if last <= base["last_recording"]["p10"] - DIFF_LAST_RECORDING_MINUTES:
        items.append({"text": f"最后一段录像 {hhmm(last)}，平时通常在 {hhmm(base['last_recording']['median'])} 前后。",
                      "times": [hhmm(last)], "strings": [], "words": ("录像", "录制"), "kind": "recording",
                      "exact": f"最后一段录像 {hhmm(last)}，比平时（约 {hhmm(base['last_recording']['median'])}）"
                               + _earlier_later(last, base["last_recording"]["median"], "早", "晚")})

    usual = base["person"]["median"]
    if abs(facts["person"] - usual) >= DIFF_COUNT_MIN and abs(facts["person"] - usual) >= DIFF_COUNT_RATIO * usual:
        items.append({"text": f"有人来访 {facts['person']} 次，平时约 {_count(usual)} 次。",
                      "times": [], "strings": [str(facts["person"])], "words": (), "kind": "person_count",
                      "exact": f"有人来访 {facts['person']} 次，比平时（约 {_count(usual)} 次）"
                               + ("多 " if facts["person"] > _count(usual) else "少 ")
                               + f"{abs(facts['person'] - _count(usual))} 次"})

    for key, word in (("first_person", "最早"), ("last_person", "最晚")):
        today, usual_spread = facts[key], base[key]
        if today is None or usual_spread is None:
            continue
        if abs(minutes_of_day(today) - usual_spread["median"]) >= DIFF_TIME_MINUTES:
            items.append({"text": f"{word}有人 {today:%H:%M}，平时约 {hhmm(usual_spread['median'])}。",
                          "times": [f"{today:%H:%M}"], "strings": [], "words": (word,), "kind": key,
                          "exact": f"{word}有人 {today:%H:%M}，比平时（约 {hhmm(usual_spread['median'])}）"
                                   + _earlier_later(minutes_of_day(today), usual_spread["median"], "早", "晚")})

    for index, (today, usual_spread) in enumerate(zip(facts["buckets"], base["buckets"])):
        usual = usual_spread["median"]
        need = DIFF_NIGHT_BUCKET_NEW if index in NIGHT_BUCKETS else DIFF_BUCKET_NEW
        if usual == 0 and today >= need:
            items.append({"text": f"{bucket_label(index)} 点有人来访 {today} 次，平时这个时段通常没有。",
                          "times": [], "strings": [bucket_label(index)], "words": (), "kind": "bucket",
                          "exact": f"{bucket_label(index)} 点有人来访 {today} 次，平时这个时段通常没有"})
        elif usual >= DIFF_BUCKET_GONE and today == 0:
            items.append({"text": f"{bucket_label(index)} 点有人来访 0 次，平时约 {_count(usual)} 次。",
                          "times": [], "strings": [bucket_label(index)], "words": (), "kind": "bucket",
                          "exact": f"{bucket_label(index)} 点有人来访 0 次，比平时（约 {_count(usual)} 次）少 {_count(usual)} 次"})
    return items


def compare_line(items: list) -> str:
    """Round 2: the 和平时比 line, written by code with the exact differences."""
    if not items:
        return "和平时比：没有明显不同。"
    return "和平时比：" + "；".join(item["exact"] for item in items) + "。"


def recording_line(items: list):
    """Round 2: the 录像 line, only when the last-recording rule fired."""
    for item in items:
        if item["kind"] == "recording":
            last, usual = item["times"][0], item["exact"].split("（约 ")[1].split("）")[0]
            return f"录像：最后一段录像 {last}，之后到 24:00 没有录像（平时约 {usual}）。"
    return None


def focus_line(text: str) -> str:
    """The 重点 line of a model output (the whole first line when it left the prefix off)."""
    parsed = parse_output(text)
    if "重点" in parsed:
        return parsed["重点"]
    return text.strip().splitlines()[0] if text.strip() else ""


def compose_summary(model_text: str, items: list) -> str:
    """Arm F's summary: the model's 重点 line, then the two lines code wrote."""
    lines = ["重点：" + focus_line(model_text), compare_line(items)]
    recording = recording_line(items)
    if recording:
        lines.append(recording)
    return "\n".join(lines)


def differences_block(items: list) -> str:
    lines = ["和平时比（由程序计算，准确）："]
    lines += ["- " + item["text"] for item in items] or ["- 没有明显不同。"]
    return "\n".join(lines)


# --- §2.4 key visits ----------------------------------------------------------

def key_visit_scores(rows, base: dict, marks=None) -> list:
    """(score, row) for every visit with a person in it."""
    flags = visit_flags(rows, marks)
    person_rows = [row for row, flag in zip(rows, flags) if flag["person"]]
    if not person_rows:
        return []
    first, last = person_rows[0], person_rows[-1]
    scored = []
    for row in person_rows:
        score = W_DURATION * min(duration_minutes(row) / KEY_DURATION_CAP_MINUTES, 1.0)
        if base is not None and base["buckets"][bucket_index(row["start"])]["median"] <= KEY_RARE_BUCKET_MEDIAN:
            score += W_RARE_HOUR
        if row is first or row is last:
            score += W_FIRST_OR_LAST
        if any(word in row["summary"] for word in VEHICLE_WORDS + MULTI_WORDS):
            score += W_VEHICLE_OR_MULTI
        scored.append((score, row))
    return scored


def key_visits(rows, base: dict, marks=None) -> list:
    """The KEY_VISITS highest-scoring person visits (ties: earlier first), back in time order."""
    scored = sorted(key_visit_scores(rows, base, marks), key=lambda pair: (-pair[0], pair[1]["start"]))
    return sorted((row for _, row in scored[:KEY_VISITS]), key=lambda row: row["start"])


# --- request bodies -----------------------------------------------------------

def arm_input(arm: str, rows, base: dict, marks=None):
    """(prompt, user body text after it, max_tokens) for an arm. A-E: round 1
    (marks None) or round 1's prompts over mark-based facts; E2 and F: round 2."""
    facts = day_facts(rows, marks)
    if arm == "A":
        lines = "\n".join(f"{row['start']:%H:%M} {row['summary']}" for row in rows)
        return PRODUCTION_DAILY_PROMPT, lines, PRODUCTION_MAX_TOKENS
    fact_text = facts_block(facts)
    diff_text = differences_block(differences(facts, base))
    listed = "来访（按时间先后）：\n" + visit_lines(rows, marks)
    if arm == "B":
        return PRODUCTION_DAILY_PROMPT, fact_text + "\n\n" + listed, PRODUCTION_MAX_TOKENS
    if arm == "C":
        return TASK_PROMPT, fact_text + "\n\n" + listed, TASK_MAX_TOKENS
    if arm == "D":
        return TASK_PROMPT_WITH_COMPARE, fact_text + "\n\n" + diff_text + "\n\n" + listed, TASK_MAX_TOKENS
    if arm in ("E", "E2", "F"):
        chosen = key_visits(rows, base, marks)
        rest = (fact_text + "\n\n" + diff_text + "\n\n重点来访（按时间先后）：\n"
                + "\n".join(visit_line(row) for row in chosen))
        return (TASK_PROMPT_FOCUS_ONLY if arm == "F" else TASK_PROMPT_WITH_COMPARE), rest, TASK_MAX_TOKENS
    raise ValueError(arm)


def build_request_body(model: str, prompt: str, rest: str, max_tokens: int) -> dict:
    """Same shape live_narrator.CloudClient.summarize_day sends."""
    return {
        "model": model,
        "messages": [{"role": "user", "content": prompt + "\n\n" + rest}],
        "temperature": 0.2,
        "max_tokens": max_tokens,
        "enable_thinking": False,
    }


# --- scoring ------------------------------------------------------------------

_TIME_COLON = re.compile(r"(\d{1,2})\s*[:：]\s*(\d{2})")
_TIME_CN = re.compile(r"(\d{1,2})\s*点(?:\s*(\d{1,2})\s*分|(半))?")
_COUNT_UNIT = re.compile(r"(\d+)\s*(?:次|条|个|人|只|辆|段|分钟|小时|处)")
_LINE = re.compile(r"^[\s*#>\-]*(重点|和平时比|录像)\s*[:：]\s*(.*)$", re.MULTILINE)
_TREND = re.compile(r"平时|多了|少了|更早|更晚|偏多|偏少|较多|较少|较早|较晚|增加|减少|早于|晚于|多于|少于")
_DIFF_WORDS = ("中断", "没有录像", "没有任何录像", "无录像", "停止", "卡死", "之后没有", "以后没有", "没有记录")


def han_count(text: str) -> int:
    return sum(1 for ch in text if "一" <= ch <= "鿿")


def forbidden_hits(text: str) -> int:
    return sum(text.count(phrase) for phrase in FORBIDDEN_PHRASES)


_PM_WORDS = ("下午", "晚上", "傍晚", "夜间", "深夜")
_TIME_CN_PREFIXED = re.compile(r"(下午|晚上|傍晚|夜间|深夜|凌晨|清晨|早上|上午|中午)?\s*(\d{1,2})\s*点(?:\s*(\d{1,2})\s*分|(半))?")


def output_candidates(text: str) -> list:
    """Every time the text mentions, as a list of readings in minutes of the
    day: HH:MM has one; 'N 点 [M 分]' has one when a 下午/晚上... word says
    which half of the day, else both (7 点 is 07:00 or 19:00)."""
    found = [[int(h) * 60 + int(m)] for h, m in _TIME_COLON.findall(text)]
    stripped = _TIME_COLON.sub(" ", text)
    for prefix, h, m, half in _TIME_CN_PREFIXED.findall(stripped):
        minutes = int(m) if m else 30 if half else 0
        hour = int(h)
        if prefix in _PM_WORDS:
            readings = [(hour + 12 if hour < 12 else hour) * 60 + minutes]
        elif prefix or hour >= 12:
            readings = [hour * 60 + minutes]
        else:
            readings = [hour * 60 + minutes, (hour + 12) * 60 + minutes]
        found.append(readings)
    return found


def output_times(text: str) -> list:
    """First reading of each mentioned time (see output_candidates)."""
    return [readings[0] for readings in output_candidates(text)]


def reference_times(*blocks: str) -> list:
    """HH:MM in the blocks, plus the bucket boundaries (a 'N 点' that names one is not an error)."""
    found = []
    for block in blocks:
        found += [int(h) * 60 + int(m) for h, m in _TIME_COLON.findall(block)]
    found += [hour * 60 for hour in (0, 6, 9, 12, 15, 18, 21, 24)]
    return found


def fact_errors(text: str, *blocks: str) -> int:
    """§5: a time more than 30 minutes from every time in the blocks, or a
    counted number (N 次 / N 人 / N 分钟 ...) that no block contains."""
    times = reference_times(*blocks)
    errors = sum(1 for readings in output_candidates(text)
                 if all(abs(t - ref) > 30 for t in readings for ref in times))
    allowed = {int(n) for block in blocks for n in re.findall(r"\d+", block)}
    errors += sum(1 for n in _COUNT_UNIT.findall(text) if int(n) not in allowed)
    return errors


def parse_output(text: str) -> dict:
    return {key: value.strip() for key, value in _LINE.findall(text)}


def normalize_for_match(text: str) -> str:
    text = _TIME_COLON.sub(lambda m: f"{int(m.group(1)):02d}:{m.group(2)}", text)
    text = _TIME_CN.sub(lambda m: f"{int(m.group(1)):02d}:{int(m.group(2)) if m.group(2) else 30 if m.group(3) else 0:02d}", text)
    text = re.sub(r"\s+", "", text)
    return re.sub(r"(?<=\d)[至到\-~—－]+(?=\d)", "–", text)


COVER_TIME_MINUTES = 5


def item_covered(item: dict, text: str, strict: bool = False) -> bool:
    """Some clause of `text` mentions the item. Strict: it names the item's
    count/label, or names its time (within COVER_TIME_MINUTES) and says one of
    its words. Not strict (default): it also counts when the clause only says
    one of the item's words (最早 / 最晚 / 录像), i.e. paraphrases it without the
    figure. The last recording and the last person can be a minute apart, which
    is why a time alone never covers an item: the word has to be there."""
    for clause in re.split(r"[。；;，,]", text):
        normal = normalize_for_match(clause)
        if any(s in normal for s in item["strings"]):
            return True
        says_word = any(word in clause for word in item["words"])
        if says_word and not strict:
            return True
        if item["times"] and says_word:
            wanted = [int(ref[:2]) * 60 + int(ref[3:]) for ref in item["times"]]
            if any(abs(t - w) <= COVER_TIME_MINUTES for readings in output_candidates(clause) for t in readings for w in wanted):
                return True
    return False


def diff_line_scores(items: list, text: str) -> dict:
    """Coverage and inventions for the 和平时比 line of one output. `covered`
    counts mentions, `covered_strict` only mentions that carry the figure."""
    line = parse_output(text).get("和平时比", "")
    invented = 0
    for clause in re.split(r"[。；;]", line):
        if _TREND.search(clause) and not any(item_covered(item, clause) for item in items):
            invented += 1
    return {"covered": sum(1 for item in items if item_covered(item, line)),
            "covered_strict": sum(1 for item in items if item_covered(item, line, strict=True)),
            "total": len(items), "invented": invented}


def says_recording_stopped(text: str, last_recording_minutes: int) -> bool:
    """11-05 check: the output names a time within 30 minutes of the last
    recording and says something stopped / is missing after it."""
    near = any(abs(t - last_recording_minutes) <= 30 for t in output_times(text))
    return near and any(word in text for word in _DIFF_WORDS)


_PERSON_CLAUSE_WORDS = ("有人", "人员", "男", "女", "老人", "孩", "者", "一人", "人影", "行人", "人")
MARK_NEAR_MINUTES = 30


def invented_people(focus: str, marks) -> int:
    """§9.3: clauses of the 重点 line that say a person was there when no
    counting mark was. A clause with a time needs a mark within
    MARK_NEAR_MINUTES of it; a clause without one needs the day to have a mark."""
    count = 0
    for clause in re.split(r"[。；;，,]", focus):
        text = NEGATED_PERSON.sub("", clause)
        if not any(word in text for word in _PERSON_CLAUSE_WORDS):
            continue
        readings = output_candidates(clause)
        if not readings:
            count += 0 if marks else 1
            continue
        near = False
        for candidates in readings:
            for minutes in candidates:
                for mark in marks:
                    start, end = minutes_of_day(mark["start"]), minutes_of_day(mark["end"])
                    if start - MARK_NEAR_MINUTES <= minutes <= end + MARK_NEAR_MINUTES:
                        near = True
        count += 0 if near else 1
    return count


# --- round 3 (§10): what people did, per time block -----------------------------

BLOCK_GAP_MINUTES = 45      # person visits closer than this run into one block
MAX_BLOCKS = 6
ACTIVITY_SENTENCE_CHARS = 150   # per visit sentence in the request, so one busy block cannot swamp it
ACTIVITY_MAX_HAN = 20
GROUNDING_OK = 0.5          # share of a phrase's character pairs found in its block's sentences

ACTIVITY_PROMPT = (
    "下面是家里院子这一天里有人的几个时间段，每段列出了那段时间里每次来访的描述。\n"
    "给每一段写一句话，说清楚那段时间人在做什么，不超过 20 个汉字。\n"
    "只根据描述写具体的动作和物品，例如“清扫院子、整理蔬菜”“搬运货物上三轮车”；"
    "不要写时间、数字，也不要做任何比较（比平时、提前、推迟、增多、减少）。\n"
    "描述里只有“人影”“模糊”而没有具体动作的段，写“有人短暂出现”。\n"
    "不要猜测任何人的身份。按“1. …”“2. …”逐行输出，一段一行，段数和给出的一致，不要写别的。\n"
    "不要用这些词：清晨至、午后至、傍晚至夜间、整体、基本静止、这是一段、监控录像、画面显示。"
)
ACTIVITY_TIME_WORDS = ("凌晨", "清晨", "早上", "上午", "中午", "下午", "傍晚", "晚上", "夜间", "深夜")
ACTIVITY_COMPARISON_WORDS = ("比平时", "平时", "提前", "推迟", "增多", "减少", "更早", "更晚", "较多", "较少",
                             "偏多", "偏少", "多于", "少于", "早于", "晚于", "增加", "比往常")


def _block_label(visits) -> str:
    day_start = visits[0]["start"].replace(hour=0, minute=0, second=0, microsecond=0)
    midnight = day_start + timedelta(days=1)
    start = hhmm(minutes_of_day(visits[0]["start"]))
    if len(visits) == 1:
        return start
    end = min(max(row["end"] for row in visits), midnight)
    return f"{start}–{hhmm(int((end - day_start).total_seconds() // 60))}"


def person_blocks(rows, marks, max_block_minutes=None, max_blocks: int = MAX_BLOCKS) -> list:
    """Person visits (YOLO-confirmed) in at most `max_blocks` time blocks: visits
    closer than BLOCK_GAP_MINUTES run together; then the two closest
    neighbouring blocks (earliest first on a tie) are merged until few enough.
    With `max_block_minutes` (production: PRODUCTION_BLOCK_MINUTES) a visit that
    would make its block run longer than that, first start to last end, starts
    a new block, and the merging only joins blocks whose union stays within it
    (more than `max_blocks` blocks are left rather than one that is too long).
    The defaults are rounds 3 to 5 exactly.
    Each block: {"visits", "start", "end", "label"}."""
    visits = [row for row, flag in zip(rows, visit_flags(rows, marks)) if flag["person"]]
    limit = None if max_block_minutes is None else timedelta(minutes=max_block_minutes)
    groups = []
    for row in sorted(visits, key=lambda r: r["start"]):
        if groups and row["start"] - max(r["end"] for r in groups[-1]) <= timedelta(minutes=BLOCK_GAP_MINUTES)                 and (limit is None or max(r["end"] for r in groups[-1] + [row]) - groups[-1][0]["start"] <= limit):
            groups[-1].append(row)
        else:
            groups.append([row])
    while len(groups) > max_blocks:
        gaps = [(groups[i + 1][0]["start"] - max(r["end"] for r in groups[i]), i) for i in range(len(groups) - 1)
                if limit is None or max(r["end"] for r in groups[i] + groups[i + 1]) - groups[i][0]["start"] <= limit]
        if not gaps:
            break
        closest = min(gaps)[1]
        groups[closest:closest + 2] = [groups[closest] + groups[closest + 1]]
    return [{"visits": g, "start": g[0]["start"], "end": max(r["end"] for r in g), "label": _block_label(g)} for g in groups]


_CLOCK = re.compile(r"\d{1,2}\s*[:：]\s*\d{2}(?:\s*[:：]\s*\d{2})?")
_CLOCK_CN = re.compile(
    r"(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜间|深夜)?\s*\d{1,2}\s*点(?:\s*\d{1,2}\s*分)?(?:\s*\d{1,2}\s*秒)?(?:多|半|左右)?")


def strip_times(text: str) -> str:
    """The sentence with every clock time taken out, so the model has none to copy."""
    text = _CLOCK.sub("", text)
    text = _CLOCK_CN.sub("", text)
    text = re.sub(r"从\s*(?:至|到)?\s*(?=[，,])", "", text)
    text = re.sub(r"(?:至|到|-|~)\s*(?=[，,；;。]|$)", "", text)
    text = re.sub(r"(?<=[一-鿿，。；、：])\s+|\s+(?=[一-鿿，。；、：])", "", text)
    text = re.sub(r"([，,；;])[，,；;]+", r"\1", text)
    return text.lstrip("，,；;。 ").strip()


def _cap(text: str, limit: int = ACTIVITY_SENTENCE_CHARS) -> str:
    return text if len(text) <= limit else text[:limit] + "…"


def activity_request_text(blocks: list) -> str:
    parts = []
    for number, block in enumerate(blocks, 1):
        lines = [f"第 {number} 段："]
        lines += ["- " + _cap(strip_times(strip_leading_time(row["summary"]))) for row in block["visits"]]
        parts.append("\n".join(lines))
    return "\n\n".join(parts)


_ACTIVITY_LINE = re.compile(r"^\s*(\d+)\s*[.．、)）]\s*(.*\S)\s*$")


def parse_activity(text: str) -> dict:
    found = {}
    for line in text.splitlines():
        match = _ACTIVITY_LINE.match(line)
        if match:
            found[int(match.group(1))] = match.group(2)
    return found


def _phrase_error(phrase: str, max_han: int = ACTIVITY_MAX_HAN):
    for word in ACTIVITY_TIME_WORDS:
        if word in phrase:
            return f"写了时间词“{word}”"
    if re.search(r"\d", phrase):
        return "写了数字"
    for word in ACTIVITY_COMPARISON_WORDS:
        if word in phrase:
            return f"写了比较词“{word}”"
    if han_count(phrase) > max_han:
        return f"超过 {max_han} 个汉字"
    return None


def validate_activity(text: str, count: int) -> list:
    """What is wrong with the model's answer, in words it can act on; [] if nothing."""
    lines = [line for line in text.splitlines() if _ACTIVITY_LINE.match(line)]
    if len(lines) != count:
        return [f"只有 {len(lines)} 行，需要 {count} 行，每段一行"]
    parsed = parse_activity(text)
    if sorted(parsed) != list(range(1, count + 1)):
        return [f"编号不是 1 到 {count}"]
    errors = []
    for number in range(1, count + 1):
        problem = _phrase_error(parsed[number])
        if problem:
            errors.append(f"第 {number} 行{problem}")
    return errors


def activity_retry_note(errors: list) -> str:
    return "上一次的回答有这些问题：" + "；".join(errors) + "。请重写，仍按同样的格式，只输出重写后的几行。"


def fallback_phrase(block: dict, max_han: int = ACTIVITY_MAX_HAN) -> str:
    """The block's longest visit's own sentence, cut to max_han characters."""
    longest = max(block["visits"], key=lambda row: ((row["end"] - row["start"]).total_seconds(), -row["start"].timestamp()))
    sentence = strip_leading_time(longest["summary"])
    return sentence[:max_han] + ("…" if len(sentence) > max_han else "")


def final_phrases(text: str, blocks: list) -> list:
    """(phrase, "model" | "fallback") per block: the model's line when it is
    valid, otherwise the block's own sentence (for every block when the line
    count or numbering is wrong)."""
    parsed = parse_activity(text)
    # Wrong number of lines (the model wrote one per visit) or wrong numbering:
    # no line can be tied to a block, so every block falls back.
    line_count = len([line for line in text.splitlines() if _ACTIVITY_LINE.match(line)])
    structural = line_count != len(blocks) or sorted(parsed) != list(range(1, len(blocks) + 1))
    result = []
    for number, block in enumerate(blocks, 1):
        phrase = parsed.get(number)
        if not structural and phrase and _phrase_error(phrase) is None:
            result.append((phrase, "model"))
        else:
            result.append((fallback_phrase(block), "fallback"))
    return result


def compose_activity_summary(blocks: list, phrases: list, items: list) -> str:
    """Arm G's summary: 做了什么 per block (labels by code), then the two code lines."""
    if blocks:
        lines = ["做了什么："] + [f"{block['label']} {phrase}" for block, (phrase, _) in zip(blocks, phrases)]
    else:
        lines = ["做了什么：全天没有人来过。"]
    lines.append(compare_line(items))
    recording = recording_line(items)
    if recording:
        lines.append(recording)
    return "\n".join(lines)


def grounding_overlap(phrase: str, sources: list) -> float:
    """Share of the phrase's character pairs that occur in the block's sentences
    (a first sieve before a person checks each line)."""
    keep = lambda text: "".join(ch for ch in text if "一" <= ch <= "鿿")  # noqa: E731
    cleaned = keep(phrase)
    pairs = {cleaned[i:i + 2] for i in range(len(cleaned) - 1)}
    if not pairs:
        return 1.0
    haystack = keep("".join(sources))
    return sum(1 for pair in pairs if pair in haystack) / len(pairs)


# --- round 4 (§11): one request per block, no examples, no stock phrase --------

ACTIVITY_BLOCK_PROMPT = (
    "下面是家里院子里一段时间内每次来访的描述。\n"
    "用一句话说清楚这段时间里人具体做了哪些事，写动作和东西，不超过 20 个汉字。\n"
    "不要写时间、数字，不要做任何比较（比平时、提前、推迟、增多、减少），不要猜测任何人的身份。\n"
    "只输出这一句，不要编号，不要换行。\n"
    "不要用这些词：清晨至、午后至、傍晚至夜间、整体、基本静止、这是一段、监控录像、画面显示。"
)
ACTIVITY_CODE_PHRASE = "有人出现，描述里没写在做什么"
ACTIVITY_BANNED_WORDS = ("短暂出现", "有人出现", "无人")
ACTIVITY_HINT = "请写这段里具体的动作和东西"
# Words for what a person does with the hands or feet. Chosen against real
# sentences: bare 出 (出现), 放 (停放), 扫 (扫帚), 晒 (晾晒蔬菜 is the yard's name),
# 走 (走廊), 载 (满载) and 离开 alone for animals would each match a still scene,
# so they are not here; 离开 is, because a person leaving is the commonest action.
ACTION_WORDS = (
    "走动", "走向", "走出", "走进", "走过", "走入", "走到", "走开", "进入", "进出", "进屋", "出屋", "出门", "穿过", "穿行",
    "离开", "搬", "拿", "端", "提着", "提起", "清扫", "打扫", "扫地", "整理", "处理", "清洗", "洗", "骑", "驾驶", "驾车",
    "开车", "修理", "修", "坐", "蹲", "弯腰", "站立", "站着", "交谈", "说话", "推", "拉", "装车", "装入", "装进", "卸",
    "放置", "放入", "放在",
)
_NEGATION_MARKERS = ("没有", "无", "未", "并无", "不见", "没人", "空无")
_PROMPT_PHRASES = [part for part in re.split(r"[，。；、：“”（）\s]+", ACTIVITY_BLOCK_PROMPT)
                   if han_count(part) >= 4]


def text_has_action(text: str) -> bool:
    """Some clause that is not a negation names something a person does."""
    for clause in re.split(r"[，。；;]", text):
        if any(marker in clause for marker in _NEGATION_MARKERS):
            continue
        if any(word in clause for word in ACTION_WORDS):
            return True
    return False


def block_has_action(block: dict) -> bool:
    return any(text_has_action(row["summary"]) for row in block["visits"])


def block_request_text(block: dict, total_chars=None) -> str:
    """One line per visit. Each is cut to ACTIVITY_SENTENCE_CHARS (§11 and §12 used only this). With
    `total_chars` (production, §2.3 of the rollout plan) the block gets that many characters shared
    equally by its visits, and no visit gets fewer than ACTIVITY_SENTENCE_CHARS: a block of one visit
    keeps up to 3000 characters, a block of twenty or more is cut exactly as before."""
    limit = ACTIVITY_SENTENCE_CHARS if total_chars is None else max(ACTIVITY_SENTENCE_CHARS, total_chars // len(block["visits"]))
    return "\n".join("- " + _cap(strip_times(strip_leading_time(row["summary"])), limit) for row in block["visits"])


def block_phrase_error(text: str):
    """What is wrong with the model's one-line answer for a block; None if nothing."""
    text = text.strip()
    if "\n" in text:
        return "写了不止一行，只能写一句"
    for word in ACTIVITY_BANNED_WORDS:
        if word in text:
            return f"含“{word}”，{ACTIVITY_HINT}"
    if text.strip("。.，, ") in _PROMPT_PHRASES:
        return f"和提示词里的一个词组完全相同，{ACTIVITY_HINT}"
    return _phrase_error(text)


def block_retry_note(error: str) -> str:
    return f"上一次的回答有这个问题：{error}。请重写，仍只写一句，只输出这一句。"


def block_phrase(block: dict, first, retry) -> tuple:
    """(phrase, "code" | "model" | "fallback"): code writes a block whose
    sentences say nobody did anything; otherwise the first valid answer, then the
    retry's, then the block's own longest sentence."""
    if not block_has_action(block):
        return ACTIVITY_CODE_PHRASE, "code"
    for answer in (first, retry):
        if answer and block_phrase_error(answer) is None:
            return answer.strip(), "model"
    return fallback_phrase(block), "fallback"


# --- §12: H2, the same prompt with a looser check (rescored offline) -----------

ACTIVITY_ACCEPT_MAX_HAN = 30    # the prompt asks for 20; the check tolerates up to 30
ACTIVITY_MIN_HAN = 4            # a one-word answer such as "无" says nothing
ACTIVITY_BANNED_WORDS_2 = ("人短暂出现", "有人出现", "无人")   # "猫短暂出现" is a fine sentence


def block_phrase_error_2(text: str):
    """block_phrase_error with the §12 limits; None if nothing is wrong."""
    text = text.strip()
    if "\n" in text:
        return "写了不止一行，只能写一句"
    for word in ACTIVITY_BANNED_WORDS_2:
        if word in text:
            return f"含“{word}”，{ACTIVITY_HINT}"
    if text.strip("。.，, ") in _PROMPT_PHRASES:
        return f"和提示词里的一个词组完全相同，{ACTIVITY_HINT}"
    if han_count(text) < ACTIVITY_MIN_HAN:
        return f"少于 {ACTIVITY_MIN_HAN} 个汉字，{ACTIVITY_HINT}"
    return _phrase_error(text, ACTIVITY_ACCEPT_MAX_HAN)


def block_phrase_2(block: dict, first, retry) -> tuple:
    """block_phrase under the §12 check; the fallback is cut to 30 characters."""
    if not block_has_action(block):
        return ACTIVITY_CODE_PHRASE, "code"
    for answer in (first, retry):
        if answer and block_phrase_error_2(answer) is None:
            return answer.strip(), "model"
    return fallback_phrase(block, ACTIVITY_ACCEPT_MAX_HAN), "fallback"


# --- production (docs/plans/PLAN-2026-11-07-daily-summary-h2-rollout.md §2.2) --------

PRODUCTION_BLOCK_MINUTES = 120  # production: a block is at most this long (first start to last end)
PRODUCTION_MAX_BLOCKS = 12      # production: at most this many blocks
BLOCK_INPUT_CHARS = 3000        # production's share of characters per block, see block_request_text
PRODUCTION_FIRST_PERSON_FROM_HOUR = 5  # production: "最早有人" counts from 05:00, a night visitor is not "the first"
DAILY_REQUEST_ERRORS_MAX = 3    # roll-up attempts that met a request error before a block falls back instead


def activity_roll_up(rows, previous_days, marks, ask, errors_so_far: int = 0) -> dict:
    """The H2 day summary, from the day's rows, the previous days' rows ({day: rows}, only days that
    count towards the usual), the person marks of all those days and `ask(text) -> str | None`
    (one model request; None = the request itself failed).

    A request that fails is not a verdict on the block: the result is {"request_error": True} and the
    day is tried again later. Only once `errors_so_far` attempts of this day have already failed
    (DAILY_REQUEST_ERRORS_MAX) does a block whose request fails again fall back to its own sentence.
    Otherwise: {"summary", "blocks": [{label, phrase, source, first, retry, error}], "counts"}."""
    facts = day_facts(rows, marks, PRODUCTION_FIRST_PERSON_FROM_HOUR)
    base = baseline([day_facts(previous_days[day], marks, PRODUCTION_FIRST_PERSON_FROM_HOUR) for day in sorted(previous_days)])
    items = differences(facts, base)
    blocks = person_blocks(rows, marks, PRODUCTION_BLOCK_MINUTES, PRODUCTION_MAX_BLOCKS)
    give_up = errors_so_far >= DAILY_REQUEST_ERRORS_MAX
    phrases, details = [], []
    for block in blocks:
        detail = {"label": block["label"], "first": None, "retry": None, "error": None}
        details.append(detail)
        if not block_has_action(block):
            phrases.append((ACTIVITY_CODE_PHRASE, "code"))
            continue
        text = block_request_text(block, BLOCK_INPUT_CHARS)
        detail["first"] = ask(text)
        if detail["first"] is None:
            if not give_up:
                return {"request_error": True}
            detail["error"] = "request failed"
        else:
            problem = block_phrase_error_2(detail["first"])
            if problem:
                detail["retry"] = ask(text + "\n\n" + block_retry_note(problem))
                if detail["retry"] is None and not give_up:
                    return {"request_error": True}
        phrases.append(block_phrase_2(block, detail["first"], detail["retry"]))
    counts = {source: sum(1 for _, s in phrases if s == source) for source in ("model", "code", "fallback")}
    return {"request_error": False, "summary": compose_activity_summary(blocks, phrases, items),
            "blocks": [dict(detail, phrase=phrase, source=source) for detail, (phrase, source) in zip(details, phrases)],
            "counts": counts, "differences": len(items)}
