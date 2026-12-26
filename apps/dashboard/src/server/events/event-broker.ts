import "server-only";

import { streamEnvelopeSchema, type StreamEnvelope, type StreamEventDataByType, type StreamEventType } from "@/contracts/events";
import type { DashboardSnapshot } from "@/contracts/dashboard";
import type { CollectorStatus } from "@/domain/health";
import { StreamEventRepository } from "@/server/db/repositories/stream-event-repository";
import { recordObservedDurationSince } from "@/server/observability/timing";

const encoder = new TextEncoder();
const MAX_QUEUE_EVENTS = 64;
const MAX_QUEUE_BYTES = 256 * 1024;
const MAX_CONNECTIONS = 32;

type SnapshotProvider = () => DashboardSnapshot | null;
type BrokerOptions = {
  epoch: string;
  releaseId: string;
  snapshot: SnapshotProvider;
  heartbeatMs?: number;
  collectorStatus?: () => CollectorStatus;
};

type Client = {
  controller: ReadableStreamDefaultController<Uint8Array>;
  pending: Uint8Array[];
  pendingBytes: number;
  closed: boolean;
  heartbeat: ReturnType<typeof setInterval>;
  abortListener?: () => void;
  abortSignal?: AbortSignal;
};

export class EventBrokerCapacityError extends Error {
  constructor() {
    super("SSE connection capacity is exhausted");
    this.name = "EventBrokerCapacityError";
  }
}

function encodeEnvelope(envelope: StreamEnvelope, persistId: boolean): Uint8Array {
  const lines = [
    persistId ? `id: ${envelope.event_id}` : "",
    `event: ${envelope.type}`,
    `data: ${JSON.stringify(envelope)}`,
    "",
    "",
  ].filter((line, index) => line !== "" || index >= 3);
  return encoder.encode(lines.join("\n"));
}

function parseLastEventId(value: string | null): { epoch: string; seq: number } | null {
  if (!value) return null;
  const separator = value.lastIndexOf(":");
  if (separator <= 0) return null;
  const seq = Number(value.slice(separator + 1));
  return Number.isSafeInteger(seq) && seq >= 0 ? { epoch: value.slice(0, separator), seq } : null;
}

export class EventBroker {
  readonly #clients = new Set<Client>();
  readonly #heartbeatMs: number;
  readonly #collectorStatus: () => CollectorStatus;

  constructor(
    private readonly events: StreamEventRepository,
    private readonly options: BrokerOptions,
  ) {
    this.#heartbeatMs = options.heartbeatMs ?? 15_000;
    this.#collectorStatus = options.collectorStatus ?? (() => "stopped");
  }

  get activeConnections(): number {
    return this.#clients.size;
  }

  async open(lastEventId: string | null = null, abortSignal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    if (this.#clients.size >= MAX_CONNECTIONS) throw new EventBrokerCapacityError();
    let client: Client | undefined;
    const opening = this.initialFrames(lastEventId);
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        client = {
          controller,
          pending: [],
          pendingBytes: 0,
          closed: false,
          heartbeat: setInterval(() => this.heartbeat(client!), this.#heartbeatMs),
        };
        this.#clients.add(client);
        controller.enqueue(encoder.encode(`retry: 3000\n\n${opening}`));
        if (abortSignal) {
          client.abortListener = () => this.close(client!);
          client.abortSignal = abortSignal;
          abortSignal.addEventListener("abort", client.abortListener, { once: true });
        }
      },
      pull: () => {
        if (client) this.drain(client);
      },
      cancel: () => {
        if (client) this.close(client);
      },
    });
  }

  publish<T extends Extract<StreamEventType, "measurement.updated" | "source.status" | "sync.status">>(type: T, data: StreamEventDataByType<T>): StreamEnvelope {
    const startedAt = Date.now();
    const envelope = this.events.append(this.options.epoch, this.options.releaseId, type, data);
    const chunk = encodeEnvelope(envelope, true);
    for (const client of this.#clients) this.deliver(client, chunk, envelope);
    recordObservedDurationSince("sse", "success", startedAt);
    return envelope;
  }

  private initialFrames(lastEventId: string | null): string {
    const frames: Uint8Array[] = [encodeEnvelope(this.ephemeral("hello", { release_id: this.options.releaseId, schema_version: "1.0" }), false)];
    const requested = parseLastEventId(lastEventId);
    if (!requested) {
      frames.push(encodeEnvelope(this.ephemeral("snapshot", { dashboard: this.options.snapshot() }), false));
    } else if (requested.epoch !== this.options.epoch) {
      frames.push(encodeEnvelope(this.ephemeral("reset", { reason: "epoch_changed" }), false));
      frames.push(encodeEnvelope(this.ephemeral("snapshot", { dashboard: this.options.snapshot() }), false));
    } else {
      const replay = this.events.replayAfter(requested.epoch, requested.seq);
      if (replay.gap) {
        frames.push(encodeEnvelope(this.ephemeral("reset", { reason: "replay_gap" }), false));
        frames.push(encodeEnvelope(this.ephemeral("snapshot", { dashboard: this.options.snapshot() }), false));
      } else {
        frames.push(...replay.events.map((event) => encodeEnvelope(event, true)));
      }
    }
    // §12.6: a client that has to wait out the full heartbeat interval
    // (#heartbeatMs, default 15s) for its first collector_status cannot tell
    // "Home Assistant is genuinely down" from "we simply haven't asked yet"
    // -- and the panel used to guess the former. Folding one heartbeat into
    // this same opening burst answers the question before the client can
    // render its first frame, on every connect and reconnect, without
    // touching hello's own shape (still required so an old tab can always
    // parse it and reload on a release mismatch).
    frames.push(encodeEnvelope(this.ephemeral("heartbeat", { server_time: new Date().toISOString(), collector_status: this.#collectorStatus() }), false));
    return Buffer.concat(frames.map((frame) => Buffer.from(frame))).toString("utf8");
  }

  private ephemeral<T extends Exclude<StreamEventType, "measurement.updated" | "source.status" | "sync.status">>(type: T, data: StreamEventDataByType<T>): StreamEnvelope {
    return streamEnvelopeSchema.parse({
      stream_protocol: "1.0",
      stream_epoch: this.options.epoch,
      seq: 0,
      event_id: `${this.options.epoch}:0`,
      emitted_at: new Date().toISOString(),
      release_id: this.options.releaseId,
      type,
      data,
    });
  }

  private heartbeat(client: Client): void {
    if (client.closed) return;
    const startedAt = Date.now();
    const envelope = this.ephemeral("heartbeat", { server_time: new Date().toISOString(), collector_status: this.#collectorStatus() });
    this.deliver(client, encodeEnvelope(envelope, false));
    recordObservedDurationSince("sse", "success", startedAt);
  }

  private deliver(client: Client, chunk: Uint8Array, envelope?: StreamEnvelope): void {
    if (client.closed) return;
    if (client.controller.desiredSize !== null && client.controller.desiredSize > 0 && client.pending.length === 0) {
      client.controller.enqueue(chunk);
      return;
    }
    if (envelope?.type === "measurement.updated") this.coalesceMeasurement(client, chunk, envelope);
    else {
      client.pending.push(chunk);
      client.pendingBytes += chunk.byteLength;
    }
    if (client.pending.length > MAX_QUEUE_EVENTS || client.pendingBytes > MAX_QUEUE_BYTES) this.close(client);
  }

  private coalesceMeasurement(client: Client, chunk: Uint8Array, envelope: StreamEnvelope): void {
    if (envelope.type !== "measurement.updated") return;
    const key = `${envelope.data.source}:${envelope.data.metric}`;
    for (let index = client.pending.length - 1; index >= 0; index -= 1) {
      const text = new TextDecoder().decode(client.pending[index]);
      if (text.includes(`"source":"${key.split(":")[0]}"`) && text.includes(`"metric":"${key.split(":")[1]}"`)) {
        client.pendingBytes -= client.pending[index]!.byteLength;
        client.pending[index] = chunk;
        client.pendingBytes += chunk.byteLength;
        return;
      }
    }
    client.pending.push(chunk);
    client.pendingBytes += chunk.byteLength;
  }

  private drain(client: Client): void {
    while (!client.closed && client.pending.length > 0 && client.controller.desiredSize !== null && client.controller.desiredSize > 0) {
      const item = client.pending.shift()!;
      client.pendingBytes -= item.byteLength;
      client.controller.enqueue(item);
    }
  }

  private close(client: Client): void {
    if (client.closed) return;
    client.closed = true;
    clearInterval(client.heartbeat);
    if (client.abortListener) client.abortSignal?.removeEventListener("abort", client.abortListener);
    this.#clients.delete(client);
    try { client.controller.close(); } catch { /* an already-errored stream is already terminal */ }
  }
}
