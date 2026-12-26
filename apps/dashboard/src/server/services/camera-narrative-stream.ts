import "server-only";

import type {
  CameraNarrativeStreamIngest,
  CameraNarrativeStreamRequest,
  CameraNarrativeStreamSnapshot,
  CameraNarrativeStreamUpdate,
} from "@/contracts/camera-narrative";
import { applyNarrativeStreamChanges } from "@/domain/camera/narrative-stream";

export type NarrativeStreamListener = (frame: { event: "snapshot"; data: CameraNarrativeStreamSnapshot } | { event: "changes"; data: CameraNarrativeStreamUpdate }) => void;

/**
 * The live Qwen panel's hub: `.11`'s pushes in, every open panel out. Held
 * in memory only -- what a request is doing right now has no value once it
 * is over, and the finished sentences are stored by the narrative-events
 * write anyway. One instance per server process (the dashboard runs as one).
 */
export class NarrativeStreamHub {
  #runId: string | null = null;
  #receivedAt: string | null = null;
  #requests: CameraNarrativeStreamRequest[] = [];
  readonly #listeners = new Set<NarrativeStreamListener>();

  ingest(batch: CameraNarrativeStreamIngest): void {
    this.#receivedAt = new Date().toISOString();
    if (batch.run_id !== this.#runId) {
      // `.11` restarted: its request ids start over, so nothing carries across.
      this.#runId = batch.run_id;
      this.#requests = applyNarrativeStreamChanges([], batch.events);
      this.#emit({ event: "snapshot", data: this.snapshot() });
      return;
    }
    this.#requests = applyNarrativeStreamChanges(this.#requests, batch.events);
    this.#emit({ event: "changes", data: { run_id: batch.run_id, events: batch.events } });
  }

  snapshot(): CameraNarrativeStreamSnapshot {
    return { run_id: this.#runId, received_at: this.#receivedAt, requests: this.#requests };
  }

  subscribe(listener: NarrativeStreamListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get listenerCount(): number {
    return this.#listeners.size;
  }

  #emit(frame: Parameters<NarrativeStreamListener>[0]): void {
    for (const listener of this.#listeners) listener(frame);
  }
}

const hubKey = "__homeEnergyNarrativeStreamHub";

/** The process-wide hub, kept on globalThis so a dev-mode module reload does not split it in two. */
export function getNarrativeStreamHub(): NarrativeStreamHub {
  const holder = globalThis as typeof globalThis & { [hubKey]?: NarrativeStreamHub };
  holder[hubKey] ??= new NarrativeStreamHub();
  return holder[hubKey];
}
