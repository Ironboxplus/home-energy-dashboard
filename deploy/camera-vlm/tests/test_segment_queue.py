import os
import sys
import tempfile
import unittest
import sqlite3

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from segment_queue import SegmentQueue
from query_events import discover_queue_segments, ticks_from_iso
from live_narrator import should_preempt_after_chunk


def segment(start, source_id=1, size=100):
    return {"event_start": start, "event_end": start, "source_id": source_id,
            "filename": "clip.mkv", "size_bytes": size, "contains_alert": False, "contains_ai_alert": False}


class QueueTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.temp.name, "queue.db")
        self.queue = SegmentQueue(self.path)

    def tearDown(self):
        self.queue.close()
        self.temp.cleanup()

    def test_latest_wins_and_old_pending_survives_restart(self):
        old = segment("2026-09-27T00:00:00.000Z")
        new = segment("2026-10-06T00:00:00.000Z", 2)
        self.queue.enqueue([new, old])
        self.assertEqual(self.queue.next_task(0), new)
        self.queue.close()
        self.queue = SegmentQueue(self.path)
        self.queue.finish_attempt(new["event_start"], {"status": "done", "sentences": ["done"]}, 0)
        self.assertEqual(self.queue.next_task(0), old)

    def test_done_is_not_requeued_by_reconciliation(self):
        row = segment("2026-10-06T00:00:00.000Z")
        self.queue.enqueue([row])
        self.queue.finish_attempt(row["event_start"], {"status": "done"}, 0)
        self.queue.enqueue([row])
        self.assertIsNone(self.queue.next_task(1000000))

    def test_failure_keeps_task_with_backoff(self):
        row = segment("2026-10-06T00:00:00.000Z")
        self.queue.enqueue([row])
        self.queue.finish_attempt(row["event_start"], {"status": "failed", "attempts": 3}, 1000)
        self.assertIsNone(self.queue.next_task(1001))
        self.assertEqual(self.queue.next_task(31000), row)
        self.assertEqual(self.queue.counts(), {"retry": 1})

    def test_a_recording_missing_three_times_in_a_row_is_gone_and_leaves_every_count(self):
        row = segment("2026-10-06T04:06:07.230Z")
        other = segment("2026-10-07T00:00:00.000Z")
        self.queue.enqueue([row, other])
        for _ in (1, 2):
            self.assertFalse(self.queue.finish_missing(row["event_start"], {"status": "pending"}, 1000, 3))
            self.assertEqual(self.queue.counts().get("retry"), 1)
        self.assertTrue(self.queue.finish_missing(row["event_start"], {"status": "pending"}, 1000, 3))
        self.assertEqual(self.queue.counts(), {"gone": 1, "pending": 1})
        self.assertEqual(self.queue.next_task(10 ** 15), other)
        self.queue.finish_attempt(other["event_start"], {"status": "done"}, 0)
        self.assertIsNone(self.queue.next_task(10 ** 15))
        self.assertEqual(self.queue.outstanding(), [])
        self.assertEqual(self.queue.unsettled_between("2026-10-01T00:00:00.000Z", "2026-10-31T00:00:00.000Z", 3), 0)
        # Still catalogued (its visit can be reported), and an enqueue does not revive it.
        self.assertEqual(self.queue.catalog("2026-10-06T00:00:00.000Z", "2026-10-07T00:00:00.000Z"), [row])
        self.queue.enqueue([row])
        self.assertEqual(self.queue.counts().get("gone"), 1)

    def test_gone_survives_restart_and_an_old_retry_with_many_attempts_still_needs_three_misses(self):
        row = segment("2026-10-06T04:06:07.230Z")
        self.queue.enqueue([row])
        self.queue.db.execute("UPDATE tasks SET status='retry',attempts=2640 WHERE event_start=?", (row["event_start"],))
        self.queue.db.commit()
        self.assertFalse(self.queue.finish_missing(row["event_start"], {}, 0, 3))
        self.assertFalse(self.queue.finish_missing(row["event_start"], {}, 0, 3))
        self.assertTrue(self.queue.finish_missing(row["event_start"], {}, 0, 3))
        self.queue.close()
        self.queue = SegmentQueue(self.path)
        self.assertEqual(self.queue.counts(), {"gone": 1})

    def test_a_recording_that_reappears_breaks_the_run_of_misses(self):
        row = segment("2026-10-06T04:06:07.230Z")
        self.queue.enqueue([row])
        self.queue.finish_missing(row["event_start"], {}, 0, 3)
        self.queue.finish_missing(row["event_start"], {}, 0, 3)
        # Found this time, but the cloud failed: an ordinary retry, not a miss.
        self.queue.finish_attempt(row["event_start"], {"status": "pending", "missing": 2}, 0)
        self.assertFalse(self.queue.finish_missing(row["event_start"], {}, 0, 3))
        self.assertEqual(self.queue.counts(), {"retry": 1})

    def test_transient_failures_never_make_a_task_gone(self):
        row = segment("2026-10-06T04:06:07.230Z")
        self.queue.enqueue([row])
        for _ in range(10):
            self.queue.finish_attempt(row["event_start"], {"status": "failed"}, 0)
        self.assertEqual(self.queue.counts(), {"retry": 1})

    def test_chunk_checkpoint_is_preserved_when_new_task_arrives(self):
        row = segment("2026-10-05T00:00:00.000Z")
        self.queue.enqueue([row])
        self.queue.finish_attempt(row["event_start"], {"status": "pending", "completed_chunks": {"0": "cached"}}, 0, checkpoint=True)
        state = {"segments": {}}
        self.queue.hydrate(state, [row])
        self.assertEqual(state["segments"][row["event_start"]]["completed_chunks"], {"0": "cached"})
        self.queue.enqueue([segment("2026-10-06T00:00:00.000Z", 2)])
        self.assertEqual(self.queue.next_task(0)["source_id"], 2)

    def test_finished_segment_is_published_despite_newer_arrival(self):
        newer = segment("2026-10-06T00:00:00.000Z", 2)
        old = "2026-10-05T00:00:00.000Z"
        self.assertFalse(should_preempt_after_chunk(old, newer, [{"index": 0}], {"0": "ready"}))
        self.assertTrue(should_preempt_after_chunk(old, newer, [{"index": 0}, {"index": 1}], {"0": "ready"}))

    def test_published_visit_outbox_replace_and_delivery_survive_restart(self):
        key, path = "2026-10-21T09:00:00.000Z", "/api/v1/x"
        self.queue.record_visit(key, {"signature": "a", "summary": "一"}, "t.jpg", (path, {"summary": "一"}))
        self.queue.record_visit(key, {"signature": "b", "summary": "二"}, "t.jpg", (path, {"summary": "二"}))
        self.queue.close()
        self.queue = SegmentQueue(self.path)
        self.assertEqual(self.queue.outbox(), [(key, path, {"summary": "二"})])  # one row per visit, newest body
        state = {"posted": {}, "thumbnails": {}}
        self.queue.load_visits(state, [key])
        self.assertEqual((state["posted"][key]["signature"], state["thumbnails"][key]), ("b", "t.jpg"))
        self.queue.delivered(key)
        self.assertEqual(self.queue.outbox(), [])
        self.queue.record_visit(key, {"signature": "c"}, "t.jpg", (path, {"summary": "三"}))
        self.queue.record_visit(key, {"signature": "d"}, "t.jpg")  # published fine: the unsent body is dropped
        self.assertEqual(self.queue.outbox(), [])

    def test_open_file_is_revisited_after_cursor_advances(self):
        source = os.path.join(self.temp.name, "source.db")
        db = sqlite3.connect(source)
        db.execute("CREATE TABLE AgentFile(ID INTEGER PRIMARY KEY, ObjectId INTEGER, Filename TEXT, CreatedDateTicksUTC INTEGER, DurationSeconds INTEGER, ContainsAlert INTEGER, ContainsAIAlert INTEGER, SizeBytes INTEGER)")
        for identity, size in [(1, 0), (2, 100)]:
            db.execute("INSERT INTO AgentFile VALUES (?,2,'clip.mkv',?,10,0,0,?)", (identity, ticks_from_iso(f"2026-10-06T00:00:0{identity}Z"), size))
        db.commit()
        rows, cursor = discover_queue_segments(source, 2, "2026-09-27T00:00:00Z", 0, [])
        self.queue.enqueue(rows)
        self.assertEqual(cursor, 2)
        db.execute("UPDATE AgentFile SET SizeBytes=100 WHERE ID=1")
        db.commit()
        rows, _ = discover_queue_segments(source, 2, "2026-09-27T00:00:00Z", cursor, self.queue.waiting_ids())
        self.queue.enqueue(rows)
        self.assertEqual(self.queue.counts(), {"pending": 2})
        db.close()


if __name__ == "__main__":
    unittest.main()
