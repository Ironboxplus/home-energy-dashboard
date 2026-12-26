// A scripted MediaSource/SourceBuffer/<video> trio for MseStreamPlayer tests.
// Nothing decodes: the test says what is buffered, when an append finishes,
// and when the video has loaded its first frame.
import { vi } from "vitest";
import type { StreamHandlers, StreamHandle } from "@/features/media/data-session";
import type { StreamPlayRequest } from "@/domain/opera/protocol";

export type Range = readonly [number, number];

class FakeTimeRanges {
  constructor(private readonly env: FakeMseEnv) {}
  get length(): number { return this.env.ranges.length; }
  start(index: number): number { return this.env.ranges[index]![0]; }
  end(index: number): number { return this.env.ranges[index]![1]; }
}

export class FakeSourceBuffer extends EventTarget {
  updating = false;
  mode: AppendMode = "segments";
  readonly appended: Uint8Array[] = [];
  readonly removed: Array<[number, number]> = [];

  constructor(private readonly env: FakeMseEnv) {
    super();
  }

  get buffered(): TimeRanges {
    return new FakeTimeRanges(this.env) as unknown as TimeRanges;
  }

  appendBuffer(bytes: Uint8Array): void {
    if (this.updating) throw new DOMException("still updating", "InvalidStateError");
    if (this.env.quotaFull) throw new DOMException("The SourceBuffer is full", "QuotaExceededError");
    this.appended.push(bytes);
    this.updating = true;
  }

  remove(start: number, end: number): void {
    if (this.updating) throw new DOMException("still updating", "InvalidStateError");
    this.removed.push([start, end]);
    this.updating = true;
  }

  /** The pending append/remove finished; `ranges` is what is buffered afterwards. */
  complete(ranges?: readonly Range[]): void {
    if (ranges) this.env.ranges = [...ranges];
    this.updating = false;
    this.dispatchEvent(new Event("updateend"));
  }
}

export class FakeMediaSource extends EventTarget {
  static env: FakeMseEnv;
  readyState: ReadyState = "closed";
  buffer: FakeSourceBuffer | null = null;
  ended = false;

  constructor() {
    super();
    FakeMediaSource.env.mediaSources.push(this);
  }

  static isTypeSupported(): boolean {
    return true;
  }

  open(): void {
    this.readyState = "open";
    this.dispatchEvent(new Event("sourceopen"));
  }

  addSourceBuffer(): FakeSourceBuffer {
    const error = FakeMediaSource.env.addSourceBufferError;
    if (error) throw error;
    this.buffer = new FakeSourceBuffer(FakeMediaSource.env);
    return this.buffer;
  }

  endOfStream(): void {
    this.readyState = "ended";
    this.ended = true;
  }
}

export class FakeVideo extends EventTarget {
  seeking = false;
  paused = false;
  error: MediaError | null = null;
  srcObject: MediaStream | null = null;
  src = "";
  readonly style = { visibility: "" };
  readonly dataset: Record<string, string> = {};
  /** Every seek the player asked for, in order. */
  readonly seeks: number[] = [];
  private time = 0;

  constructor(private readonly env: FakeMseEnv) {
    super();
  }

  get currentTime(): number {
    return this.time;
  }

  /** A seek: lands at once and reports `seeked`, as a seek into buffered media does. */
  set currentTime(value: number) {
    this.time = value;
    this.seeks.push(value);
    this.dispatchEvent(new Event("seeked"));
  }

  get buffered(): TimeRanges {
    return new FakeTimeRanges(this.env) as unknown as TimeRanges;
  }

  /** Moves the playhead the way playback does: a timeupdate, no seek. */
  playTo(seconds: number): void {
    this.time = seconds;
    this.dispatchEvent(new Event("timeupdate"));
  }

  removeAttribute(name: string): void {
    if (name === "src") this.src = "";
  }

  load(): void {}

  fire(type: string): void {
    this.dispatchEvent(new Event(type));
  }
}

export type FakeStream = {
  readonly request: StreamPlayRequest;
  readonly handlers: StreamHandlers;
  readonly credits: number[];
  stopped: boolean;
};

export class FakeMseEnv {
  ranges: Range[] = [];
  quotaFull = false;
  addSourceBufferError: Error | null = null;
  readonly mediaSources: FakeMediaSource[] = [];
  readonly streams: FakeStream[] = [];
  readonly video = new FakeVideo(this);
  readonly revoked: string[] = [];

  readonly session = {
    play: (request: StreamPlayRequest, handlers: StreamHandlers): StreamHandle => {
      const stream: FakeStream = { request, handlers, credits: [], stopped: false };
      this.streams.push(stream);
      return {
        streamId: this.streams.length,
        credit: (untilMs: number) => { stream.credits.push(untilMs); },
        stop: () => { stream.stopped = true; },
      };
    },
  };

  get mediaSource(): FakeMediaSource {
    const source = this.mediaSources[this.mediaSources.length - 1];
    if (!source) throw new Error("no MediaSource yet");
    return source;
  }

  get buffer(): FakeSourceBuffer {
    const buffer = this.mediaSource.buffer;
    if (!buffer) throw new Error("no SourceBuffer yet");
    return buffer;
  }

  get stream(): FakeStream {
    const stream = this.streams[this.streams.length - 1];
    if (!stream) throw new Error("no PLAY yet");
    return stream;
  }

  install(): void {
    FakeMediaSource.env = this;
    let nextUrl = 0;
    vi.stubGlobal("window", {
      MediaSource: FakeMediaSource,
      setTimeout: (callback: () => void, ms?: number) => setTimeout(callback, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    });
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:fake/${++nextUrl}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => { this.revoked.push(url); });
  }

  /**
   * SINIT + sourceopen + the init append finishing: a SourceBuffer exists and is idle. When the test scripted
   * `addSourceBufferError`, no SourceBuffer is ever made -- the player is expected to have caught that and
   * failed -- so there is no init append to finish.
   */
  attach(mime = 'video/mp4; codecs="avc1.640028"'): void {
    this.mediaSource.open();
    this.stream.handlers.onInit(mime, new Uint8Array([0]));
    if (this.addSourceBufferError) return;
    this.buffer.complete();
  }

  /** One segment appended and finished; `ranges` is what is buffered afterwards. */
  segment(ranges: readonly Range[]): void {
    this.stream.handlers.onSegment(1, new Uint8Array([1]));
    this.buffer.complete(ranges);
  }
}
