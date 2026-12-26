"""remerge_cut_visits.py against a real fileDB-shaped SQLite file and a real
SegmentQueue: the dry run decides from the recording index with the narrator's
own grouping, touches nothing, and never prints a sentence. No mocks."""
import contextlib
import io
import os
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import remerge_cut_visits  # noqa: E402
from live_narrator import iso_from_ms, iso_to_ms  # noqa: E402
from segment_queue import SegmentQueue  # noqa: E402

DOTNET_EPOCH_OFFSET_TICKS = 621_355_968_000_000_000
T0_MS = iso_to_ms("2026-09-26T11:00:00.000Z")
SECRET_SENTENCE = "院子里有人搬着箱子来回走动"


def ticks(ms):
    return ms * 10_000 + DOTNET_EPOCH_OFFSET_TICKS


class RemergeCutVisitsTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.mkdtemp(prefix="remerge-")
        self.file_db = os.path.join(self.directory, "fileDB.db3")
        self.queue_db = os.path.join(self.directory, "queue.db3")
        connection = sqlite3.connect(self.file_db)
        connection.execute("""CREATE TABLE AgentFile (ObjectId INTEGER, Filename TEXT, CreatedDateTicksUTC INTEGER,
            DurationSeconds INTEGER, ContainsAlert INTEGER, ContainsAIAlert INTEGER, SizeBytes INTEGER)""")
        self.queue = SegmentQueue(self.queue_db)
        self.addCleanup(self.queue.close)
        self.rows = []
        # A lone clip half an hour before: the real break grouping is anchored on.
        self.add(connection, T0_MS - 1800_000, 16)
        # 6 recorder-cut files, then a short tail; two hours later a night of 16 s clips.
        for index in range(6):
            self.add(connection, T0_MS + index * 901_000, 900)
        self.add(connection, T0_MS + 6 * 901_000 + 2_000, 30)
        night = T0_MS + 4 * 3600_000
        for index in range(200):
            self.add(connection, night + index * 27_000, 16)
        connection.commit()
        connection.close()
        self.until = iso_from_ms(night + 3600_000)

    def add(self, connection, start_ms, seconds):
        name = f"2_{start_ms}.mkv"
        connection.execute("INSERT INTO AgentFile VALUES (2,?,?,?,0,0,1000)", (name, ticks(start_ms), seconds))
        row = {"event_start": iso_from_ms(start_ms), "event_end": iso_from_ms(start_ms + seconds * 1000),
               "filename": name, "source_id": start_ms, "size_bytes": 1000}
        self.rows.append(row)

    def seed(self, done_count):  # the lone clip comes first in self.rows
        seed = {row["event_start"]: {"status": "done", "sentences": [SECRET_SENTENCE], "backends": ["cloud"]}
                for row in self.rows[:done_count]}
        self.queue.enqueue(self.rows, seed)

    def run_main(self, *extra):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = remerge_cut_visits.main(["--from", iso_from_ms(T0_MS - 1000), "--until", self.until,
                                            "--file-db", self.file_db, "--queue-db", self.queue_db, *extra])
        return code, out.getvalue()

    def test_dry_run_finds_only_the_cut_chain_and_never_a_sentence(self):
        self.seed(8)
        code, output = self.run_main()
        self.assertEqual(code, 0)
        self.assertIn("1 visit(s) longer than the span cap: {'ready': 1}", output)
        self.assertIn("7 recordings, 7 done, 7 sentences: ready", output)
        self.assertIn("dry run: nothing posted", output)
        self.assertNotIn(SECRET_SENTENCE, output)  # counts and spans only
        self.assertNotIn("2_", output)  # and no filename

    def test_a_recording_without_a_stored_sentence_makes_the_visit_incomplete(self):
        self.seed(7)
        _, output = self.run_main()
        self.assertIn("6 done, 6 sentences: incomplete", output)

    def test_a_visit_touching_the_window_edge_is_skipped_not_cut(self):
        self.seed(8)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            remerge_cut_visits.main(["--from", iso_from_ms(T0_MS + 2 * 901_000), "--until", self.until,
                                     "--file-db", self.file_db, "--queue-db", self.queue_db])
        self.assertIn(": edge", out.getvalue())

    def test_all_visits_mode_plans_the_night_too_and_emits_one_delete_for_the_stretch(self):
        self.seed(len(self.rows))
        target = os.path.join(self.directory, "clear.sql")
        code, output = self.run_main("--all-visits", "--emit-delete-sql", target)
        self.assertEqual(code, 0)
        self.assertNotIn(SECRET_SENTENCE, output)
        self.assertNotIn(": incomplete", output)
        with open(target, encoding="utf-8") as handle:
            sql = handle.read()
        self.assertEqual(sql.count("DELETE FROM camera_event_narrative"), 1)
        self.assertIn("object_id = 2", sql)
        self.assertIn(f"event_start >= '{self.rows[1]['event_start']}'", sql)  # the chain, not the lone clip

    def test_the_delete_is_refused_while_a_visit_cannot_be_reposted(self):
        self.seed(8)  # the night has no stored sentences
        target = os.path.join(self.directory, "clear.sql")
        code, output = self.run_main("--all-visits", "--emit-delete-sql", target)
        self.assertEqual(code, 1)
        self.assertFalse(os.path.exists(target))
        self.assertIn("not writing the DELETE", output)

    def test_grouping_is_anchored_at_the_last_real_break_before_from(self):
        # A continuous stretch cut by the span cap depends on where grouping
        # starts; the anchor must be a break, never an arbitrary recording.
        rows = [{"event_start": iso_from_ms(T0_MS + i * 27_000), "event_end": iso_from_ms(T0_MS + i * 27_000 + 16_000),
                 "filename": f"c{i}", "size_bytes": 1} for i in range(100)]
        before = [{"event_start": iso_from_ms(T0_MS - 3600_000 + i * 27_000),
                   "event_end": iso_from_ms(T0_MS - 3600_000 + i * 27_000 + 16_000), "filename": f"b{i}", "size_bytes": 1}
                  for i in range(10)]
        mid = T0_MS + 50 * 27_000
        anchored = remerge_cut_visits.anchor_rows(before + rows, mid)
        self.assertEqual(anchored[0]["filename"], "c0")  # the break between the two streams
        self.assertIsNone(remerge_cut_visits.anchor_rows(rows, mid))  # no break at all: refuse to guess

    def test_allow_incomplete_posts_the_sentences_that_exist_and_says_so(self):
        self.seed(7)  # the lone clip + 6 of the 7 chain files done: the last chain file has none
        target = os.path.join(self.directory, "clear.sql")
        code, output = self.run_main("--allow-incomplete", "--emit-delete-sql", target)
        self.assertEqual(code, 0)
        self.assertIn("incomplete (partial, 6 of 7)", output)
        self.assertTrue(os.path.exists(target))
        # Without the flag the same stretch is refused.
        os.remove(target)
        code, _ = self.run_main("--emit-delete-sql", target)
        self.assertEqual(code, 1)
        self.assertFalse(os.path.exists(target))

    def test_a_visit_with_no_stored_sentence_at_all_is_never_partial(self):
        self.seed(1)  # only the lone clip
        _, output = self.run_main("--allow-incomplete")
        self.assertIn("0 done, 0 sentences: empty", output)

    def test_apply_without_a_dashboard_url_is_refused(self):
        self.seed(8)
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            self.run_main("--apply")


if __name__ == "__main__":
    unittest.main()
