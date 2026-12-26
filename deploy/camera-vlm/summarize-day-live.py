#!/usr/bin/env python3
"""Live mode's daily-summary step (PLAN_LIVE_NARRATION.md §2.6).

run-narrative-batch.ps1's live-mode branch shells out to this instead of
running narrate_visits.py: live_narrator.py already narrated every visit,
all day, so the only thing left for the nightly script to ask the model for
is the one-or-two-sentence day roll-up, over the SAME sentences, against
live_narrator's own already-resident Qwen3.5 server (-LivePort) rather than
starting a second (Qwen3-VL) server of its own.

Reads --visits-json (live_narrator.py's local journal, same shape as
narrate_visits.py's own --output: {"visits": [{event_start, event_end,
segment_count, summary, thumbnail_source}], "daily_summary": null}) and
writes {"daily_summary": str|null} to --output as UTF-8 -- never stdout, for
the identical Windows-console-encoding reason narrate_visits.py's own module
docstring documents at length (Chinese text through a redirected stdout
double-decoded by cp936 on one end and Windows PowerShell 5.1's
[Console]::OutputEncoding on the other).

The day's sentences are never sent to summarize_day() unless they exist
(described visits with summary != null); a day with none produces
daily_summary: null, same as narrate_visits.summarize_day's own "if not
described: return None" rule.
"""
import argparse
import json
import os
import sys
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from narrate_visits import summarize_day  # noqa: E402

if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

# Qwen3.5 (live_narrator.py's model, see PLAN_LIVE_NARRATION.md §0.1) needs
# this on every request or it spends its whole token budget "thinking" and
# returns an empty body -- the same requirement §2.4/§2.5 impose on every
# other request this pipeline sends that server.
EXTRA_BODY = {"chat_template_kwargs": {"enable_thinking": False}}


def described_rows_from_journal(visits: list) -> list:
    """Converts live_narrator.py's journal rows into the {"start_ms",
    "summary"} shape summarize_day expects, keeping only visits that
    actually have a summary -- a null-summary (declined) visit contributes
    nothing to the day's own roll-up, same rule narrate_visits.py's main()
    already applies via its own `described` list."""
    rows = []
    for visit in visits:
        if not visit.get("summary"):
            continue
        start_ms = int(datetime.fromisoformat(visit["event_start"].replace("Z", "+00:00")).timestamp() * 1000)
        rows.append({"start_ms": start_ms, "summary": visit["summary"]})
    return rows


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--visits-json", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()

    with open(args.visits_json, "r", encoding="utf-8") as handle:
        journal = json.load(handle)
    described = described_rows_from_journal(journal.get("visits", []))

    daily_summary = summarize_day(args.port, described, extra_body=EXTRA_BODY)
    # Length only, never the sentence -- same privacy rule as every other
    # stderr line in this pipeline (narrate_visits.py's own equivalent line).
    print(f"daily summary: {'none' if daily_summary is None else str(len(daily_summary)) + ' chars'}"
          f" from {len(described)} described visit(s)", file=sys.stderr)

    with open(args.output, "w", encoding="utf-8") as handle:
        json.dump({"daily_summary": daily_summary}, handle, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
