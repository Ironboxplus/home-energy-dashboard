#!/usr/bin/env python3
"""Real temp-SQLite tests for query_events.py -- no mocks, a real AgentFile-
shaped database file, matching apps/dashboard/tests/integration's own
convention of using real temporary SQLite files rather than an in-memory
fake schema.
"""
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime, timezone

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from query_events import DOTNET_EPOCH_OFFSET_TICKS, TICKS_PER_MS, list_segments, query_events  # noqa: E402


def ticks_for(unix_ms: int) -> int:
    return DOTNET_EPOCH_OFFSET_TICKS + unix_ms * TICKS_PER_MS


# Computed, never hand-guessed -- a wrong hardcoded literal here silently
# inserts the fixture row outside the query window under test and the test
# passes for the wrong reason (or fails confusingly), exactly the mistake
# already made and fixed once in tests/domain/camera-dotnet-ticks.test.ts.
def unix_ms_for(iso: str) -> int:
    return int(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000)


class QueryEventsTest(unittest.TestCase):
    def setUp(self):
        self._temp = tempfile.NamedTemporaryFile(suffix=".db3", delete=False)
        self._temp.close()
        self.db_path = self._temp.name
        connection = sqlite3.connect(self.db_path)
        connection.execute(
            "CREATE TABLE AgentFile (Filename TEXT, CreatedDateTicksUTC INTEGER, DurationSeconds INTEGER, "
            "ObjectId INTEGER, ObjectTypeId INTEGER, ContainsAlert INTEGER, ContainsAIAlert INTEGER, SizeBytes INTEGER)"
        )
        connection.commit()
        connection.close()

    def tearDown(self):
        os.unlink(self.db_path)

    def insert(self, filename, start_unix_ms, duration_seconds, object_id=2, contains_alert=0, contains_ai_alert=0, size_bytes=0):
        connection = sqlite3.connect(self.db_path)
        connection.execute(
            "INSERT INTO AgentFile (Filename, CreatedDateTicksUTC, DurationSeconds, ObjectId, ObjectTypeId, ContainsAlert, ContainsAIAlert, SizeBytes) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (filename, ticks_for(start_unix_ms), duration_seconds, object_id, object_id, contains_alert, contains_ai_alert, size_bytes),
        )
        connection.commit()
        connection.close()

    def test_returns_real_filename_for_locating_the_mkv_on_disk(self):
        anchor = unix_ms_for("2026-09-08T01:00:00Z")
        self.insert("2_2026-09-08_01-00-00_000.mkv", anchor, 600, contains_alert=1)
        rows = query_events(self.db_path, 2, "2026-09-08T00:00:00Z", "2026-09-09T00:00:00Z")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["filename"], "2_2026-09-08_01-00-00_000.mkv")
        self.assertTrue(rows[0]["contains_alert"])
        self.assertFalse(rows[0]["contains_ai_alert"])

    def test_ticks_round_trip_matches_a_real_observed_agent_dvr_value(self):
        # Cross-checked against the TypeScript side's own test fixture
        # (tests/domain/camera-dotnet-ticks.test.ts): the same real observed
        # ticks magnitude must decode to the same wall-clock instant here as
        # it does in apps/dashboard, since both read the identical column.
        real_ticks = 639_243_129_436_871_581
        expected_unix_ms = (real_ticks - DOTNET_EPOCH_OFFSET_TICKS) // TICKS_PER_MS
        self.insert("probe.mkv", expected_unix_ms, 0)
        rows = query_events(self.db_path, 2, "2020-01-01T00:00:00Z", "2030-01-01T00:00:00Z")
        self.assertEqual(len(rows), 1)
        # No fabricated tolerance window: this must be exact, since it is a
        # pure integer conversion, not a measurement.
        from datetime import datetime, timezone
        expected_iso = datetime.fromtimestamp(expected_unix_ms / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
        self.assertEqual(rows[0]["event_start"], expected_iso)

    def test_excludes_rows_for_a_different_object_id(self):
        anchor = unix_ms_for("2026-09-08T01:00:00Z")
        self.insert("2_x.mkv", anchor, 60, object_id=2)
        self.insert("1_x.mkv", anchor, 60, object_id=1)
        rows = query_events(self.db_path, 2, "2026-09-08T00:00:00Z", "2026-09-09T00:00:00Z")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["filename"], "2_x.mkv")

    def test_a_day_with_zero_rows_returns_an_empty_list_not_an_error(self):
        rows = query_events(self.db_path, 2, "2026-09-08T00:00:00Z", "2026-09-09T00:00:00Z")
        self.assertEqual(rows, [])

    # PLAN_LIVE_NARRATION.md §2.3: live_narrator.py needs SizeBytes (0 means
    # "Agent DVR is still writing this file") to decide which segments are
    # even eligible to describe. list_segments is the one place both this
    # file's CLI and that poller read AgentFile from.
    def test_list_segments_include_size_true_surfaces_size_bytes_as_the_last_key(self):
        anchor = unix_ms_for("2026-09-08T01:00:00Z")
        self.insert("2_x.mkv", anchor, 16, size_bytes=123456)
        rows = list_segments(self.db_path, 2, "2026-09-08T00:00:00Z", "2026-09-09T00:00:00Z", include_size=True)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["size_bytes"], 123456)
        self.assertEqual(list(rows[0].keys())[-1], "size_bytes")

    def test_list_segments_include_size_true_reports_zero_for_a_still_writing_file(self):
        anchor = unix_ms_for("2026-09-08T01:00:00Z")
        self.insert("2_still_writing.mkv", anchor, 16, size_bytes=0)
        rows = list_segments(self.db_path, 2, "2026-09-08T00:00:00Z", "2026-09-09T00:00:00Z", include_size=True)
        self.assertEqual(rows[0]["size_bytes"], 0)

    # The CLI's own output (query_events(), include_size defaulted False)
    # must stay byte-for-byte what it always was -- no size_bytes key, same
    # key order -- since run-narrative-batch.ps1's JSON handoff depends on
    # this exact shape (see that script's ConvertFrom-Json comments).
    def test_query_events_default_output_is_unchanged_by_the_list_segments_refactor(self):
        anchor = unix_ms_for("2026-09-08T01:00:00Z")
        self.insert("2_2026-09-08_01-00-00_000.mkv", anchor, 600, contains_alert=1, size_bytes=999)
        rows = query_events(self.db_path, 2, "2026-09-08T00:00:00Z", "2026-09-09T00:00:00Z")
        self.assertEqual(len(rows), 1)
        self.assertEqual(
            list(rows[0].keys()),
            ["filename", "event_start", "event_end", "contains_alert", "contains_ai_alert"],
        )
        self.assertNotIn("size_bytes", rows[0])
        # What main()'s json.dump(..., ensure_ascii=False) actually puts on
        # stdout -- pinned as a literal string, not just a key-order check.
        self.assertEqual(
            json.dumps(rows, ensure_ascii=False),
            '[{"filename": "2_2026-09-08_01-00-00_000.mkv", "event_start": "2026-09-08T01:00:00.000Z", '
            '"event_end": "2026-09-08T01:10:00.000Z", "contains_alert": true, "contains_ai_alert": false}]',
        )


if __name__ == "__main__":
    unittest.main()
