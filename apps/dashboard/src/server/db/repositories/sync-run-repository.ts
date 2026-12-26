import "server-only";

import type { SqliteDatabase } from "@/server/db/connection";

export type SyncStatus = "running" | "succeeded" | "failed" | "draining";

export class SyncRunRepository {
  constructor(private readonly database: SqliteDatabase) {}

  start(id: string, startedAt: string): void {
    this.database.prepare(`INSERT INTO sync_runs (id, started_at, status) VALUES (?, ?, 'running')`).run(id, startedAt);
  }

  finish(id: string, status: Extract<SyncStatus, "succeeded" | "failed" | "draining">, recordsWritten: number, errorCode: string | null = null): void {
    this.database.prepare(`
      UPDATE sync_runs SET finished_at = ?, status = ?, records_written = ?, error_code = ?, error_message = NULL WHERE id = ?
    `).run(new Date().toISOString(), status, recordsWritten, errorCode, id);
  }

  latest(): { id: string; status: SyncStatus } | null {
    return this.database.prepare(`SELECT id, status FROM sync_runs ORDER BY started_at DESC LIMIT 1`).get() as { id: string; status: SyncStatus } | undefined ?? null;
  }

  /**
   * The real finished_at of the most recent run that actually succeeded
   * (PLAN_UI_FIX_2 §12.4) -- distinct from latest(), which reports the most
   * recent run regardless of outcome and so goes silent (or worse, would
   * have to be synthesized) the moment the pipeline starts failing. This is
   * exactly the "上次成功时间" the status panel's 数据刷新 row needs: it must
   * keep reporting the real last success even while the current run is
   * degraded or failed, never fall back to a guessed/hardcoded interval.
   */
  lastSuccessAt(): string | null {
    const row = this.database.prepare(`SELECT finished_at FROM sync_runs WHERE status = 'succeeded' ORDER BY finished_at DESC LIMIT 1`).get() as { finished_at: string | null } | undefined;
    return row?.finished_at ?? null;
  }
}
