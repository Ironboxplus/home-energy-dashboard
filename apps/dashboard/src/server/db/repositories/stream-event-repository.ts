import "server-only";

import { streamEnvelopeSchema, streamEventDataSchema, type StreamEnvelope, type StreamEventDataByType, type StreamEventType } from "@/contracts/events";
import type { SqliteDatabase } from "@/server/db/connection";

type StreamEventRow = {
  stream_epoch: string;
  seq: number;
  event_id: string;
  emitted_at: string;
  release_id: string;
  type: StreamEventType;
  payload_json: string;
};

export type StreamRetention = { maxEvents?: number; maxAgeMs?: number };

export class StreamEventRepository {
  readonly #maxEvents: number;
  readonly #maxAgeMs: number;

  constructor(private readonly database: SqliteDatabase, retention: StreamRetention = {}) {
    this.#maxEvents = retention.maxEvents ?? 4_096;
    this.#maxAgeMs = retention.maxAgeMs ?? 60 * 60_000;
  }

  append<T extends Extract<StreamEventType, "measurement.updated" | "source.status" | "sync.status">>(
    epoch: string,
    releaseId: string,
    type: T,
    data: StreamEventDataByType<T>,
    emittedAt = new Date().toISOString(),
  ): StreamEnvelope {
    const checkedData = streamEventDataSchema.parse({ type, data });
    return this.database.transaction(() => {
      const next = (this.database.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM stream_events WHERE stream_epoch = ?").get(epoch) as { seq: number }).seq + 1;
      const envelope = streamEnvelopeSchema.parse({
        stream_protocol: "1.0",
        stream_epoch: epoch,
        seq: next,
        event_id: `${epoch}:${next}`,
        emitted_at: emittedAt,
        release_id: releaseId,
        type: checkedData.type,
        data: checkedData.data,
      });
      this.database.prepare(`
        INSERT INTO stream_events (stream_epoch, seq, event_id, release_id, type, emitted_at, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(epoch, next, envelope.event_id, releaseId, type, emittedAt, JSON.stringify(envelope.data), emittedAt);
      this.prune(epoch, emittedAt);
      return envelope;
    })();
  }

  replayAfter(epoch: string, sequence: number): { gap: boolean; events: StreamEnvelope[] } {
    const bounds = this.database.prepare("SELECT MIN(seq) AS minimum, MAX(seq) AS maximum FROM stream_events WHERE stream_epoch = ?").get(epoch) as { minimum: number | null; maximum: number | null };
    if (bounds.minimum === null || bounds.maximum === null) return { gap: sequence !== 0, events: [] };
    if (sequence < bounds.minimum - 1 || sequence > bounds.maximum) return { gap: true, events: [] };
    const rows = this.database.prepare(`
      SELECT stream_epoch, seq, event_id, emitted_at, release_id, type, payload_json
      FROM stream_events WHERE stream_epoch = ? AND seq > ? ORDER BY seq ASC
    `).all(epoch, sequence) as StreamEventRow[];
    return {
      gap: false,
      events: rows.map((row) => streamEnvelopeSchema.parse({
        stream_protocol: "1.0",
        stream_epoch: row.stream_epoch,
        seq: row.seq,
        event_id: row.event_id,
        emitted_at: row.emitted_at,
        release_id: row.release_id,
        type: row.type,
        data: JSON.parse(row.payload_json),
      })),
    };
  }

  private prune(epoch: string, now: string): void {
    const cutoff = new Date(new Date(now).getTime() - this.#maxAgeMs).toISOString();
    this.database.prepare("DELETE FROM stream_events WHERE created_at < ?").run(cutoff);
    this.database.prepare(`
      DELETE FROM stream_events WHERE stream_epoch = ? AND seq IN (
        SELECT seq FROM stream_events WHERE stream_epoch = ? ORDER BY seq DESC LIMIT -1 OFFSET ?
      )
    `).run(epoch, epoch, this.#maxEvents);
  }
}
