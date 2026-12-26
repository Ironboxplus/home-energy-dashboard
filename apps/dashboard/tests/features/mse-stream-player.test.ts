import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MseStreamPlayer, type MseStreamHandlers } from "@/features/camera/playback/mse-stream-player";
import type { MediaDataSession } from "@/features/media/data-session";
import type { StreamPlayRequest } from "@/domain/opera/protocol";
import { FakeMseEnv } from "./support/fake-mse";

let env: FakeMseEnv;
let handlers: { [K in keyof MseStreamHandlers]: ReturnType<typeof vi.fn> };

function player(): MseStreamPlayer {
  return new MseStreamPlayer(env.video as unknown as HTMLVideoElement, env.session as unknown as MediaDataSession, handlers as unknown as MseStreamHandlers);
}

function request(overrides: Partial<StreamPlayRequest> = {}): StreamPlayRequest {
  return { key: "rec-1", follow: true, startMs: 0, variant: "h264", speed: 1, ...overrides };
}

beforeEach(() => {
  vi.useFakeTimers();
  env = new FakeMseEnv();
  env.install();
  handlers = { onMime: vi.fn(), onPart: vi.fn(), onFirstFrame: vi.fn(), onEnded: vi.fn(), onError: vi.fn() };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("MseStreamPlayer first frame (H2)", () => {
  it("shows the picture when the first SPART is item 1 (100x / scrubbed past item 0's last keyframe)", async () => {
    player().restart(request({ startMs: 50_000, speed: 100 }));
    env.attach();
    env.segment([[0, 10]]);
    env.video.fire("loadeddata");
    env.stream.handlers.onPart({ index: 1, key: "rec-2", mediaStartMs: 3_000, sourceStartMs: 0 });

    expect(handlers.onFirstFrame).toHaveBeenCalledTimes(1);
    expect(env.video.dataset.startTarget).toBe("3.000");
    await vi.advanceTimersByTimeAsync(21_000);
    expect(handlers.onError).not.toHaveBeenCalled();
  });

  it("lands a non-1x stream on startMs scaled by its speed instead of overshooting by the speed factor", () => {
    player().restart(request({ startMs: 400_000, speed: 100 }));
    env.attach();
    env.segment([[0, 10]]);
    env.video.fire("loadeddata");
    env.stream.handlers.onPart({ index: 0, key: "rec-1", mediaStartMs: 0, sourceStartMs: 0 });

    // 400 source seconds at 100x are 4 media seconds.
    expect(env.video.dataset.startTarget).toBe("4.000");
    expect(handlers.onFirstFrame).toHaveBeenCalledTimes(1);
    expect(env.video.currentTime).toBeCloseTo(4, 3);
  });

  it("only takes the FIRST SPART as the landing reference", () => {
    player().restart(request({ startMs: 2_000 }));
    env.attach();
    env.segment([[0, 10]]);
    env.stream.handlers.onPart({ index: 0, key: "rec-1", mediaStartMs: 0, sourceStartMs: 0 });
    env.stream.handlers.onPart({ index: 1, key: "rec-2", mediaStartMs: 8_000, sourceStartMs: 0 });
    env.video.fire("loadeddata");
    expect(env.video.dataset.startTarget).toBe("2.000");
  });
});

describe("MseStreamPlayer landing (H3)", () => {
  it("credits the server past a far landing target at once, without waiting for the playhead", () => {
    player().restart(request({ startMs: 45_000, variant: "copy" }));
    env.attach();
    env.segment([[0, 10]]);
    env.video.fire("loadeddata");
    env.stream.handlers.onPart({ index: 0, key: "rec-1", mediaStartMs: 0, sourceStartMs: 0 });

    expect(Math.max(0, ...env.stream.credits)).toBeGreaterThanOrEqual(75_000);
  });

  it("shows the last buffered picture when the stream ends before the target", async () => {
    player().restart(request({ startMs: 45_000, variant: "copy" }));
    env.attach();
    env.segment([[0, 10]]);
    env.video.fire("loadeddata");
    env.stream.handlers.onPart({ index: 0, key: "rec-1", mediaStartMs: 0, sourceStartMs: 0 });
    env.segment([[0, 40]]);
    expect(handlers.onFirstFrame).not.toHaveBeenCalled();

    env.stream.handlers.onEnd();
    expect(handlers.onFirstFrame).toHaveBeenCalledTimes(1);
    expect(env.video.currentTime).toBeGreaterThan(39);
    expect(env.video.currentTime).toBeLessThan(40);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(handlers.onError).not.toHaveBeenCalled();
  });

  it("does not settle on the end of what is buffered while segments are still queued", () => {
    player().restart(request({ startMs: 45_000, variant: "copy" }));
    env.attach();
    env.video.fire("loadeddata");
    env.stream.handlers.onPart({ index: 0, key: "rec-1", mediaStartMs: 0, sourceStartMs: 0 });
    env.stream.handlers.onSegment(1, new Uint8Array([1])); // appending
    env.stream.handlers.onSegment(2, new Uint8Array([2])); // queued
    env.stream.handlers.onEnd();
    env.buffer.complete([[0, 40]]);
    expect(handlers.onFirstFrame).not.toHaveBeenCalled();
    env.buffer.complete([[0, 50]]);
    expect(handlers.onFirstFrame).toHaveBeenCalledTimes(1);
    expect(env.video.currentTime).toBeCloseTo(45, 3);
  });

  it("jumps a target that falls in a hole between buffered ranges to the next range", () => {
    player().restart(request({ startMs: 15_000, variant: "copy" }));
    env.attach();
    env.segment([[0, 10], [20, 30]]);
    env.video.fire("loadeddata");
    env.stream.handlers.onPart({ index: 0, key: "rec-1", mediaStartMs: 0, sourceStartMs: 0 });
    expect(handlers.onFirstFrame).toHaveBeenCalledTimes(1);
    expect(env.video.currentTime).toBeCloseTo(20, 3);
  });
});

describe("MseStreamPlayer teardown and attach (M1, M2)", () => {
  it("releases the stream, the MediaSource and its object URL as soon as playback fails", () => {
    player().restart(request());
    env.attach();
    const url = env.video.src;
    env.video.fire("error");

    expect(handlers.onError).toHaveBeenCalledWith("io", undefined);
    expect(env.stream.stopped).toBe(true);
    expect(env.revoked).toContain(url);
    expect(env.video.src).toBe("");
    // A late segment for the dead stream is not held in memory.
    env.stream.handlers.onSegment(2, new Uint8Array(1024));
    expect(env.buffer.appended).toHaveLength(1);
  });

  it("reports one error per failure, not a second one from the video element it just detached", () => {
    player().restart(request());
    env.attach();
    env.stream.handlers.onError("busy");
    env.video.fire("error");
    expect(handlers.onError).toHaveBeenCalledTimes(1);
    expect(handlers.onError).toHaveBeenCalledWith("busy", undefined);
  });

  it("maps addSourceBuffer's NotSupportedError to unsupported", () => {
    env.addSourceBufferError = new DOMException("codec", "NotSupportedError");
    player().restart(request());
    expect(() => env.attach()).not.toThrow();
    expect(env.mediaSource.buffer).toBeNull();
    expect(handlers.onError).toHaveBeenCalledTimes(1);
    expect(handlers.onError).toHaveBeenCalledWith("unsupported", "codec");
    expect(env.stream.stopped).toBe(true);
  });

  it("maps any other addSourceBuffer failure to io", () => {
    env.addSourceBufferError = new DOMException("too many buffers", "QuotaExceededError");
    player().restart(request());
    expect(() => env.attach()).not.toThrow();
    expect(env.mediaSource.buffer).toBeNull();
    expect(handlers.onError).toHaveBeenCalledTimes(1);
    expect(handlers.onError).toHaveBeenCalledWith("io", "too many buffers");
    expect(env.stream.stopped).toBe(true);
  });
});

describe("MseStreamPlayer memory (M3)", () => {
  function playing(): void {
    player().restart(request());
    env.attach();
    env.video.fire("loadeddata");
    env.stream.handlers.onPart({ index: 0, key: "rec-1", mediaStartMs: 0, sourceStartMs: 0 });
    expect(handlers.onFirstFrame).toHaveBeenCalledTimes(1);
  }

  it("drops media far behind the playhead after an append instead of waiting for the quota to run out", () => {
    playing();
    env.video.playTo(30);
    env.segment([[0, 40]]);
    expect(env.buffer.removed).toEqual([[0, 20]]);
  });

  it("falls back to a 2s cushion on QuotaExceededError when the 10s one leaves nothing to drop", () => {
    playing();
    env.segment([[0, 40]]);
    env.video.playTo(5);
    env.quotaFull = true;
    env.stream.handlers.onSegment(2, new Uint8Array(1));
    expect(env.buffer.removed).toEqual([[0, 3]]);
  });

  it("surfaces io instead of waiting for ever when the quota is full and nothing behind the playhead can go", async () => {
    player().restart(request({ startMs: 0 }));
    env.attach();
    env.segment([[0, 40]]);
    env.quotaFull = true;
    env.stream.handlers.onSegment(2, new Uint8Array(1));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(handlers.onError).toHaveBeenCalledWith("io", expect.stringMatching(/QuotaExceeded|内存/));
  });

  it("does not give up on a full quota while the viewer has the picture paused", async () => {
    playing();
    env.segment([[0, 40]]);
    env.video.paused = true;
    env.quotaFull = true;
    env.stream.handlers.onSegment(2, new Uint8Array(1));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(handlers.onError).not.toHaveBeenCalled();
  });
});
