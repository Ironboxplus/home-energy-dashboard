import "server-only";

import type { EnergySource } from "@/domain/energy";
import type { SourceRuntimeState } from "@/domain/health";
import type { SqliteDatabase } from "@/server/db/connection";

export class SourceRuntimeStatusRepository {
  constructor(private readonly database: SqliteDatabase) {}

  upsert(state: SourceRuntimeState): void {
    this.database.prepare(`
      INSERT INTO source_runtime_status (source, status, observed_at, last_success_at, safe_error_code)
      VALUES (@source, @status, @observed_at, @last_success_at, @safe_error_code)
      ON CONFLICT(source) DO UPDATE SET status = excluded.status, observed_at = excluded.observed_at,
        last_success_at = excluded.last_success_at, safe_error_code = excluded.safe_error_code
    `).run({ source: state.source, status: state.status, observed_at: state.observedAt, last_success_at: state.lastSuccessAt, safe_error_code: state.safeErrorCode });
  }

  get(source: EnergySource): SourceRuntimeState | null {
    const row = this.database.prepare("SELECT source, status, observed_at, last_success_at, safe_error_code FROM source_runtime_status WHERE source = ?").get(source) as { source: EnergySource; status: SourceRuntimeState["status"]; observed_at: string; last_success_at: string | null; safe_error_code: string | null } | undefined;
    return row ? { source: row.source, status: row.status, observedAt: row.observed_at, lastSuccessAt: row.last_success_at, safeErrorCode: row.safe_error_code } : null;
  }

  list(): SourceRuntimeState[] {
    return (["state_grid", "xiaomi_home"] as const).flatMap((source) => {
      const state = this.get(source);
      return state ? [state] : [];
    });
  }
}
