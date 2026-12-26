"""Durable newest-first work queue. Pending tasks have no age cutoff."""
import json
import os
import sqlite3
import threading


class SegmentQueue:
    def __init__(self, path):
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self.lock = threading.RLock()
        self.db = sqlite3.connect(path, timeout=10, check_same_thread=False)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS tasks (
                event_start TEXT PRIMARY KEY, source_id INTEGER, payload TEXT NOT NULL,
                status TEXT NOT NULL, result TEXT, attempts INTEGER NOT NULL DEFAULT 0,
                retry_at INTEGER NOT NULL DEFAULT 0);
            CREATE INDEX IF NOT EXISTS task_priority ON tasks(status,event_start DESC);
            CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY,value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS visits (event_start TEXT PRIMARY KEY,payload TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS outbox (
                event_start TEXT PRIMARY KEY, path TEXT NOT NULL, body TEXT NOT NULL);
        """)

    def meta(self, key, default=None):
        with self.lock:
            row = self.db.execute("SELECT value FROM metadata WHERE key=?", (key,)).fetchone()
            return row[0] if row else default

    def set_meta(self, key, value):
        with self.lock, self.db:
            self.db.execute("INSERT OR REPLACE INTO metadata VALUES (?,?)", (key, str(value)))

    def waiting_ids(self):
        with self.lock:
            return [r[0] for r in self.db.execute("SELECT source_id FROM tasks WHERE status='waiting'")]

    def enqueue(self, rows, seed=None):
        seed = seed or {}
        with self.lock, self.db:
            for row in rows:
                record = seed.get(row["event_start"])
                status = "done" if record and record.get("status") == "done" else ("pending" if row.get("size_bytes", 0) > 0 else "waiting")
                self.db.execute("""INSERT INTO tasks(event_start,source_id,payload,status,result)
                    VALUES (?,?,?,?,?) ON CONFLICT(event_start) DO UPDATE SET
                    source_id=excluded.source_id,payload=excluded.payload,
                    status=CASE WHEN tasks.status='waiting' AND excluded.status='pending'
                        THEN 'pending' ELSE tasks.status END
                    WHERE tasks.payload<>excluded.payload OR tasks.source_id<>excluded.source_id""",
                    (row["event_start"], row.get("source_id"), json.dumps(row), status, json.dumps(record) if record else None))

    def next_task(self, now_ms, exclude=()):
        """Newest runnable task, skipping the event_starts in `exclude` (the
        ones already being described)."""
        exclude = list(exclude)
        skip = f" AND event_start NOT IN ({','.join('?' * len(exclude))})" if exclude else ""
        with self.lock:
            row = self.db.execute(f"""SELECT payload FROM tasks
                WHERE status IN ('pending','retry') AND retry_at<=?{skip}
                ORDER BY event_start DESC LIMIT 1""", (now_ms, *exclude)).fetchone()
            return json.loads(row[0]) if row else None

    def outstanding(self, start=None, end=None, limit=None):
        sql = "SELECT payload FROM tasks WHERE status IN ('pending','retry')"
        values = []
        if start is not None:
            sql += " AND event_start>=? AND event_start<?"
            values += [start, end]
        sql += " ORDER BY event_start DESC"
        if limit is not None:
            sql += " LIMIT ?"
            values.append(limit)
        with self.lock:
            return [json.loads(r[0]) for r in self.db.execute(sql, values)]

    def catalog(self, start, end):
        with self.lock:
            return [json.loads(r[0]) for r in self.db.execute("SELECT payload FROM tasks WHERE event_start>=? AND event_start<? AND status<>'waiting' ORDER BY event_start", (start, end))]

    def hydrate(self, state, rows):
        with self.lock:
            for row in rows:
                record = self.db.execute("SELECT result FROM tasks WHERE event_start=?", (row["event_start"],)).fetchone()
                if record and record[0]:
                    state["segments"][row["event_start"]] = json.loads(record[0])

    def finish_attempt(self, key, record, now_ms, checkpoint=False):
        with self.lock, self.db:
            previous = self.db.execute("SELECT attempts FROM tasks WHERE event_start=?", (key,)).fetchone()
            if not previous:
                raise KeyError(key)
            done = record.get("status") == "done"
            attempts = previous[0] + (0 if done or checkpoint else 1)
            retry_at = 0 if done or checkpoint else now_ms + min(600_000, 30_000 * 2 ** min(attempts - 1, 5))
            if done or not checkpoint:
                record.pop("missing", None)  # whatever else this was, the recording was there
            self.db.execute("UPDATE tasks SET status=?,result=?,attempts=?,retry_at=? WHERE event_start=?",
                            ("done" if done else ("pending" if checkpoint else "retry"), json.dumps(record), attempts, retry_at, key))

    def finish_missing(self, key, record, now_ms, limit):
        """An attempt that found no recording to read (not in the media index,
        or ffmpeg got no frames from it). It is retried like any failure, but
        `limit` of these in a row end it: status 'gone', a terminal state --
        never selected again, not pending, not retrying, not counted in
        `unsettled_between`. The run is counted in the task's own result so it
        survives a restart; any other kind of finished attempt breaks it
        (finish_attempt), so a recording that is only briefly missing from
        the index is never given up on."""
        with self.lock, self.db:
            previous = self.db.execute("SELECT attempts,result FROM tasks WHERE event_start=?", (key,)).fetchone()
            if not previous:
                raise KeyError(key)
            missing = (json.loads(previous[1]).get("missing", 0) if previous[1] else 0) + 1
            gone = missing >= limit
            record["missing"] = missing
            if gone:
                record["status"] = "gone"
            attempts = previous[0] + 1
            retry_at = now_ms + min(600_000, 30_000 * 2 ** min(attempts - 1, 5))
            self.db.execute("UPDATE tasks SET status=?,result=?,attempts=?,retry_at=? WHERE event_start=?",
                            ("gone" if gone else "retry", json.dumps(record), attempts, retry_at, key))
            return gone

    def load_visits(self, state, keys):
        with self.lock:
            for key in keys:
                row = self.db.execute("SELECT payload FROM visits WHERE event_start=?", (key,)).fetchone()
                if row:
                    cached = json.loads(row[0])
                    state["posted"][key] = cached["posted"]
                    if cached.get("thumbnail"):
                        state["thumbnails"][key] = cached["thumbnail"]

    def record_visit(self, key, posted, thumbnail, undelivered=None):
        """One visit's published record, written the moment it is published. The
        outbox row for the same visit is replaced by `undelivered` (a (path,
        body) pair for a POST that did not go through) or removed, in the same
        transaction, so an older unsent body can never outlive a newer record."""
        payload = json.dumps({"posted": posted, "thumbnail": thumbnail})
        with self.lock, self.db:
            self.db.execute("INSERT INTO visits VALUES (?,?) ON CONFLICT(event_start) DO UPDATE SET payload=excluded.payload",
                            (key, payload))
            if undelivered is None:
                self.db.execute("DELETE FROM outbox WHERE event_start=?", (key,))
            else:
                path, body = undelivered
                self.db.execute("INSERT OR REPLACE INTO outbox VALUES (?,?,?)", (key, path, json.dumps(body)))

    def outbox(self):
        """[(visit event_start, path, body)] still to be delivered, oldest first."""
        with self.lock:
            return [(key, path, json.loads(body)) for key, path, body in
                    self.db.execute("SELECT event_start,path,body FROM outbox ORDER BY event_start")]

    def delivered(self, key):
        with self.lock, self.db:
            self.db.execute("DELETE FROM outbox WHERE event_start=?", (key,))

    def import_legacy_state(self, posted, thumbnails, unsent):
        """Upgrade from the retired state.json (2026-10-21; see
        migrate_state_file): adds what SQLite does not have, replaces nothing.
        `unsent` is [(path, body)], oldest first; a body is kept only if it is
        still the visit's published summary, and the newest per visit wins."""
        with self.lock, self.db:
            known = {key: json.loads(payload).get("posted") or {} for key, payload in
                     self.db.execute("SELECT event_start,payload FROM visits")}
            for key, record in posted.items():
                self.db.execute("INSERT OR IGNORE INTO visits VALUES (?,?)",
                                (key, json.dumps({"posted": record, "thumbnail": thumbnails.get(key)})))
            for path, body in unsent:
                key = body["event_start"]
                if key in known and known[key].get("summary") != body.get("summary"):
                    continue
                self.db.execute("INSERT OR REPLACE INTO outbox VALUES (?,?,?)", (key, path, json.dumps(body)))

    def unsettled_between(self, start, end, max_attempts):
        """Recordings in [start, end) still to describe. Not 'waiting' ones: a
        past day's recording still at 0 bytes is never coming (2026-10-07:
        28 of them would have held 2026-10-06's roll-up forever). Nor one that
        has failed `max_attempts` times already: it is retried forever, and
        one did have 143 failed attempts that day."""
        with self.lock:
            return self.db.execute("""SELECT count(*) FROM tasks WHERE (status='pending' OR (status='retry' AND attempts<?))
                AND event_start>=? AND event_start<?""", (max_attempts, start, end)).fetchone()[0]

    def visits_between(self, start, end):
        """[(visit event_start, posted record)] in time order, from the durable visit cache."""
        with self.lock:
            rows = self.db.execute("SELECT event_start,payload FROM visits WHERE event_start>=? AND event_start<? ORDER BY event_start",
                                   (start, end)).fetchall()
        return [(key, json.loads(payload).get("posted") or {}) for key, payload in rows]

    def segments_between(self, start, end):
        with self.lock:
            return self.db.execute("SELECT count(*) FROM tasks WHERE event_start>=? AND event_start<?", (start, end)).fetchone()[0]

    def counts(self):
        with self.lock:
            return dict(self.db.execute("SELECT status,count(*) FROM tasks GROUP BY status"))

    def close(self):
        with self.lock:
            self.db.close()
