import "server-only";

import { cameraGpuSampleSchema, type CameraGpuSample } from "@/contracts/camera-gpu";
import { SseDataLines } from "@/domain/camera/gpu-load";
import { getServerEnvironment } from "@/server/env";

export type GpuStreamEvent = { readonly kind: "sample"; readonly sample: CameraGpuSample } | { readonly kind: "unavailable" };
export type GpuStreamListener = (event: GpuStreamEvent) => void;

export type GpuStreamHubOptions = {
  /** go2rtc's `/api/gpu/stream`, or null where no go2rtc is configured. */
  readonly upstreamUrl: () => string | null;
  readonly fetchImpl?: typeof fetch;
  readonly firstRetryMs?: number;
  readonly maxRetryMs?: number;
  /** go2rtc sends one event a second; this long without a byte and the upstream is treated as dead. */
  readonly silenceMs?: number;
};

/**
 * One streaming fetch to go2rtc shared by every browser. It opens when the
 * first browser subscribes and is aborted when the last one leaves, so a
 * dashboard nobody is looking at holds nothing open on the home computer.
 * Lost or silent upstreams are re-opened with a growing delay; listeners are
 * told `unavailable` meanwhile and get `sample` again when readings resume.
 */
export class GpuStreamHub {
  readonly #listeners = new Set<GpuStreamListener>();
  readonly #options: Required<Omit<GpuStreamHubOptions, "upstreamUrl" | "fetchImpl">> & Pick<GpuStreamHubOptions, "upstreamUrl" | "fetchImpl">;
  #abort: AbortController | null = null;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #last: GpuStreamEvent = { kind: "unavailable" };
  #opens = 0;

  constructor(options: GpuStreamHubOptions) {
    this.#options = { firstRetryMs: 1_000, maxRetryMs: 30_000, silenceMs: 5_000, ...options };
  }

  get listenerCount(): number {
    return this.#listeners.size;
  }

  /** How many upstream connections have been started since this hub was made. */
  get upstreamOpens(): number {
    return this.#opens;
  }

  /** Whether an upstream fetch is in flight right now. */
  get upstreamOpen(): boolean {
    return this.#abort !== null;
  }

  /** What a browser that has just arrived should be told first. */
  get latest(): GpuStreamEvent {
    return this.#last;
  }

  subscribe(listener: GpuStreamListener): () => void {
    this.#listeners.add(listener);
    if (this.#listeners.size === 1) this.#open(this.#options.firstRetryMs);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) this.#close();
    };
  }

  #emit(event: GpuStreamEvent): void {
    this.#last = event;
    for (const listener of this.#listeners) listener(event);
  }

  #close(): void {
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#abort?.abort();
    this.#abort = null;
    this.#last = { kind: "unavailable" };
  }

  #open(retryMs: number): void {
    const url = this.#options.upstreamUrl();
    if (!url) {
      this.#emit({ kind: "unavailable" });
      return;
    }
    const abort = new AbortController();
    this.#abort = abort;
    this.#opens += 1;
    void this.#read(url, abort, retryMs);
  }

  async #read(url: string, abort: AbortController, retryMs: number): Promise<void> {
    let nextRetryMs = retryMs;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const feed = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => abort.abort(), this.#options.silenceMs);
    };
    try {
      feed();
      const response = await (this.#options.fetchImpl ?? fetch)(url, {
        headers: { Accept: "text/event-stream" },
        cache: "no-store",
        signal: abort.signal,
      });
      if (!response.ok || !response.body) throw new Error(`go2rtc gpu stream returned ${response.status}`);
      const lines = new SseDataLines();
      const decoder = new TextDecoder();
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        feed();
        for (const line of lines.push(decoder.decode(value, { stream: true }))) {
          let parsed: ReturnType<typeof cameraGpuSampleSchema.safeParse>;
          try {
            parsed = cameraGpuSampleSchema.safeParse(JSON.parse(line));
          } catch {
            continue; // a damaged line is dropped; the next second carries a fresh reading
          }
          if (!parsed.success) continue;
          nextRetryMs = this.#options.firstRetryMs;
          this.#emit({ kind: "sample", sample: parsed.data });
        }
      }
    } catch {
      // fall through to the retry below unless the last browser already left
    } finally {
      clearTimeout(watchdog);
    }
    if (this.#abort !== abort) return; // closed on purpose (or replaced)
    this.#abort = null;
    this.#emit({ kind: "unavailable" });
    if (this.#listeners.size === 0) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      if (this.#listeners.size > 0 && this.#abort === null) this.#open(Math.min(nextRetryMs * 2, this.#options.maxRetryMs));
    }, nextRetryMs);
  }
}

/** go2rtc's gpu stream, at the origin of the live signalling URL. */
export function gpuUpstreamUrl(go2rtcUrl: string): string | null {
  if (!go2rtcUrl) return null;
  const url = new URL(go2rtcUrl);
  url.pathname = "/api/gpu/stream";
  url.search = "";
  return url.toString();
}

const hubKey = "__homeEnergyGpuStreamHub";

/** The process-wide hub, kept on globalThis so a dev-mode module reload does not split it in two. */
export function getGpuStreamHub(): GpuStreamHub {
  const holder = globalThis as typeof globalThis & { [hubKey]?: GpuStreamHub };
  holder[hubKey] ??= new GpuStreamHub({
    upstreamUrl: () => gpuUpstreamUrl(getServerEnvironment().CAMERA_SIGNAL_RUNG0_URL ?? ""),
  });
  return holder[hubKey];
}
