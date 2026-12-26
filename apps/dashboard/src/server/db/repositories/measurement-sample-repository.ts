import "server-only";

import type { EnergySource } from "@/domain/energy";
import type { PersistedQuality } from "@/domain/freshness";
import type { PublicRealtimeMetric } from "@/domain/metric-catalog";
import type { SqliteDatabase } from "@/server/db/connection";

export type MeasurementSample = {
  source: EnergySource;
  subjectId: string;
  metric: PublicRealtimeMetric;
  observedAt: string;
  valueInteger: number;
  unit: "wh" | "w" | "cents";
  sourceUpdatedAt: string;
  collectedAt: string;
  quality: PersistedQuality;
};

type MeasurementSampleRow = {
  source: EnergySource;
  subject_id: string;
  metric: PublicRealtimeMetric;
  observed_at: string;
  value_integer: number;
  unit: MeasurementSample["unit"];
  source_updated_at: string;
  collected_at: string;
  quality: PersistedQuality;
};

export class MeasurementSampleRepository {
  constructor(private readonly database: SqliteDatabase) {}

  append(samples: MeasurementSample[]): void {
    const insert = this.database.prepare(`
      INSERT INTO measurement_samples (source, subject_id, metric, observed_at, value_integer, unit, source_updated_at, collected_at, quality)
      VALUES (@source, @subject_id, @metric, @observed_at, @value_integer, @unit, @source_updated_at, @collected_at, @quality)
      ON CONFLICT(source, subject_id, metric, observed_at, source_updated_at) DO NOTHING
    `);
    this.database.transaction((items: MeasurementSample[]) => {
      for (const item of items) {
        if (!Number.isSafeInteger(item.valueInteger)) throw new Error("Measurement sample value must be a safe integer");
        insert.run({ source: item.source, subject_id: item.subjectId, metric: item.metric, observed_at: item.observedAt, value_integer: item.valueInteger, unit: item.unit, source_updated_at: item.sourceUpdatedAt, collected_at: item.collectedAt, quality: item.quality });
      }
    })(samples);
  }

  listRecent(source: EnergySource, subjectId: string, metric: PublicRealtimeMetric, limit: number): MeasurementSample[] {
    const safeLimit = Math.max(1, Math.min(4_096, Math.floor(limit)));
    const rows = this.database.prepare(`
      SELECT source, subject_id, metric, observed_at, value_integer, unit, source_updated_at, collected_at, quality
      FROM (SELECT source, subject_id, metric, observed_at, value_integer, unit, source_updated_at, collected_at, quality
            FROM measurement_samples WHERE source = ? AND subject_id = ? AND metric = ?
            ORDER BY observed_at DESC LIMIT ?)
      ORDER BY observed_at ASC
    `).all(source, subjectId, metric, safeLimit) as MeasurementSampleRow[];
    return rows.map((row) => ({ source: row.source, subjectId: row.subject_id, metric: row.metric, observedAt: row.observed_at, valueInteger: row.value_integer, unit: row.unit, sourceUpdatedAt: row.source_updated_at, collectedAt: row.collected_at, quality: row.quality }));
  }

  /**
   * Every sample at or after `since`, oldest first.
   *
   * The power chart asks by time rather than by count because a count-bounded
   * slice covers however long the inverter happened to be quiet for — the very
   * drift that made its heading a moving "近n小时". `limit` is a safety valve
   * on how much a single request may load, not the window: a 24-hour window
   * holds roughly 3.4k rows in practice, and the caller downsamples.
   */
  listSince(source: EnergySource, subjectId: string, metric: PublicRealtimeMetric, since: string, limit: number): MeasurementSample[] {
    const safeLimit = Math.max(1, Math.min(16_384, Math.floor(limit)));
    const rows = this.database.prepare(`
      SELECT source, subject_id, metric, observed_at, value_integer, unit, source_updated_at, collected_at, quality
      FROM (SELECT source, subject_id, metric, observed_at, value_integer, unit, source_updated_at, collected_at, quality
            FROM measurement_samples WHERE source = ? AND subject_id = ? AND metric = ? AND observed_at >= ?
            ORDER BY observed_at DESC LIMIT ?)
      ORDER BY observed_at ASC
    `).all(source, subjectId, metric, since, safeLimit) as MeasurementSampleRow[];
    return rows.map((row) => ({ source: row.source, subjectId: row.subject_id, metric: row.metric, observedAt: row.observed_at, valueInteger: row.value_integer, unit: row.unit, sourceUpdatedAt: row.source_updated_at, collectedAt: row.collected_at, quality: row.quality }));
  }

  pruneBefore(cutoff: string): number {
    return this.database.prepare("DELETE FROM measurement_samples WHERE observed_at < ?").run(cutoff).changes;
  }
}
