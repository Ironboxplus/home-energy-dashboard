"use client";

import { gapJumpTarget } from "@/domain/camera/buffer-gap";
import { isHardwareDecode, RECORDING_HEVC_MIME, recordingDecodingConfiguration } from "@/domain/camera/recording-decode";
import type { StreamPlayRequest, StreamVariant } from "@/domain/opera/protocol";
import type { StreamPart } from "@/domain/opera/stream-assembler";
import type { MediaDataSession, StreamHandle } from "@/features/media/data-session";

/** The server runs this far past the playhead, and is told again once that moves by CREDIT_STEP_SECONDS. */
const CREDIT_AHEAD_SECONDS = 30;
const CREDIT_STEP_SECONDS = 5;
const KEEP_BEHIND_SECONDS = 10;
const FIRST_FRAME_TIMEOUT_MS = 20_000;

type MediaSourceCtor = { new (): MediaSource; isTypeSupported(type: string): boolean };

/** iOS Safari only has ManagedMediaSource (17.1+). */
function mediaSourceCtor(): MediaSourceCtor | null {
  const managed = (window as unknown as { ManagedMediaSource?: MediaSourceCtor }).ManagedMediaSource;
  return managed ?? (typeof window.MediaSource === "function" ? window.MediaSource : null);
}

/** `copy` only where the browser decodes the camera's HEVC in hardware; every device decodes `h264` in hardware. */
export async function preferredVariant(): Promise<StreamVariant> {
  const configuration = recordingDecodingConfiguration(RECORDING_HEVC_MIME);
  const capabilities = navigator.mediaCapabilities;
  if (!mediaSourceCtor()?.isTypeSupported(RECORDING_HEVC_MIME) || !configuration || typeof capabilities?.decodingInfo !== "function") return "h264";
  try {
    return isHardwareDecode(await capabilities.decodingInfo(configuration)) ? "copy" : "h264";
  } catch {
    return "h264";
  }
}

export type MseStreamHandlers = {
  /** The stream's mime, from SINIT. */
  onMime(mime: string): void;
  onPart(part: StreamPart): void;
  onFirstFrame(): void;
  /** Playback reached the end of the stream. */
  onEnded(): void;
  /** The server's ERROR code ("unsupported" also when this browser cannot take the stream's mime), "closed", "timeout", or "io". */
  onError(code: string, message?: string): void;
};

/** One fMP4 stream from the data session, played in `video` through one MediaSource; a seek or speed change is a new PLAY. */
export class MseStreamPlayer {
  private stream: StreamHandle | null = null;
  private mediaSource: MediaSource | null = null;
  private buffer: SourceBuffer | null = null;
  private url: string | null = null;
  private mime: string | null = null;
  private queue: Uint8Array[] = [];
  private streamEnded = false;
  private creditedMs = 0;
  private loaded = false;
  private revealed = false;
  private startMs = 0;
  private landing: (() => void) | null = null;
  /** Item 0's SPART: a copy stream begins at the keyframe before startMs, so the picture is moved on to startMs before it is shown. */
  private startPart: StreamPart | null = null;
  private firstFrameTimer = 0;

  constructor(private readonly video: HTMLVideoElement, private readonly session: MediaDataSession, private readonly handlers: MseStreamHandlers) {
    video.addEventListener("timeupdate", this.onTimeUpdate);
    video.addEventListener("loadeddata", this.onLoadedData);
    video.addEventListener("ended", this.onVideoEnded);
    video.addEventListener("error", this.onVideoError);
    video.addEventListener("waiting", this.onWaiting);
    video.addEventListener("seeked", this.onSeeked);
  }

  /** Media seconds played: the stream's own clock, from 0. */
  mediaSeconds(): number {
    return this.video.currentTime;
  }

  restart(request: StreamPlayRequest): void {
    this.release();
    this.startMs = request.startMs;
    this.video.style.visibility = "hidden";
    const Ctor = mediaSourceCtor();
    if (!Ctor) {
      this.fail("unsupported");
      return;
    }
    const mediaSource = new Ctor();
    mediaSource.addEventListener("sourceopen", () => this.attach(), { once: true });
    this.mediaSource = mediaSource;
    this.url = URL.createObjectURL(mediaSource);
    // ManagedMediaSource refuses to open unless AirPlay is off for the element.
    (this.video as HTMLVideoElement & { disableRemotePlayback?: boolean }).disableRemotePlayback = true;
    this.video.srcObject = null;
    this.video.src = this.url;
    this.firstFrameTimer = window.setTimeout(() => this.fail("timeout"), FIRST_FRAME_TIMEOUT_MS);
    this.stream = this.session.play(request, {
      onInit: (mime, init) => { this.mime = mime; this.handlers.onMime(mime); this.queue.push(init); this.attach(); },
      onSegment: (_index, bytes) => { this.queue.push(bytes); this.pump(); },
      onPart: (part) => {
        if (part.index === 0) { this.startPart = part; this.reveal(); }
        this.handlers.onPart(part);
      },
      onEnd: () => { this.streamEnded = true; this.pump(); },
      onError: (code, message) => this.fail(code, message),
    });
  }

  destroy(): void {
    this.release();
    this.video.removeEventListener("timeupdate", this.onTimeUpdate);
    this.video.removeEventListener("loadeddata", this.onLoadedData);
    this.video.removeEventListener("ended", this.onVideoEnded);
    this.video.removeEventListener("error", this.onVideoError);
    this.video.removeEventListener("waiting", this.onWaiting);
    this.video.removeEventListener("seeked", this.onSeeked);
    this.video.removeAttribute("src");
    this.video.style.visibility = "";
    this.video.load();
  }

  /** An error ends the wait for a first frame; the timer must not turn it into a "timeout" afterwards. */
  private fail(code: string, message?: string): void {
    window.clearTimeout(this.firstFrameTimer);
    this.handlers.onError(code, message);
  }

  private release(): void {
    this.stream?.stop();
    this.stream = null;
    window.clearTimeout(this.firstFrameTimer);
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.mediaSource = null;
    this.buffer = null;
    this.mime = null;
    this.queue = [];
    this.streamEnded = false;
    this.creditedMs = 0;
    this.loaded = false;
    this.revealed = false;
    this.landing = null;
    this.startPart = null;
  }

  /** Needs both the init segment (the mime) and an open MediaSource, in either order. */
  private attach(): void {
    const mediaSource = this.mediaSource;
    if (!mediaSource || this.buffer || !this.mime || mediaSource.readyState !== "open") return;
    if (!mediaSourceCtor()?.isTypeSupported(this.mime)) {
      this.fail("unsupported");
      return;
    }
    const buffer = mediaSource.addSourceBuffer(this.mime);
    buffer.mode = "segments";
    buffer.addEventListener("updateend", () => { if (this.buffer === buffer) { this.pump(); this.landing?.(); } });
    this.buffer = buffer;
    this.pump();
  }

  private pump(): void {
    const buffer = this.buffer;
    if (!buffer || buffer.updating) return;
    const next = this.queue[0];
    if (!next) {
      if (this.streamEnded && this.mediaSource?.readyState === "open") this.mediaSource.endOfStream();
      return;
    }
    try {
      buffer.appendBuffer(next as BufferSource);
      this.queue.shift();
    } catch (error) {
      if ((error as DOMException).name !== "QuotaExceededError") {
        this.fail("io", (error as Error).message);
        return;
      }
      // Room is made behind the playhead; with nothing to drop yet, the next timeupdate tries again.
      const cutoff = this.video.currentTime - KEEP_BEHIND_SECONDS;
      if (buffer.buffered.length > 0 && cutoff > buffer.buffered.start(0)) buffer.remove(buffer.buffered.start(0), cutoff);
    }
  }

  private onTimeUpdate = () => {
    const untilMs = Math.round((this.video.currentTime + CREDIT_AHEAD_SECONDS) * 1000);
    if (untilMs - this.creditedMs >= CREDIT_STEP_SECONDS * 1000) {
      this.creditedMs = untilMs;
      this.stream?.credit(untilMs);
    }
    this.pump();
  };

  private onLoadedData = () => {
    if (this.loaded || !this.stream) return;
    this.loaded = true;
    this.reveal();
  };

  /** Shows the picture once item 0's SPART is known and, if a stream began before startMs, the video has landed on startMs. */
  private reveal(): void {
    if (this.revealed || !this.loaded || !this.startPart) return;
    this.revealed = true;
    // B-frames make the first picture later than media 0, so the stream cannot be landed before where it begins.
    const first = this.video.buffered.length > 0 ? this.video.buffered.start(0) : 0;
    const target = Math.max(first, (this.startPart.mediaStartMs + this.startMs - this.startPart.sourceStartMs) / 1000);
    this.video.dataset.startTarget = target.toFixed(3);
    const stream = this.stream;
    const show = () => {
      if (this.stream !== stream) return;
      window.clearTimeout(this.firstFrameTimer);
      this.video.style.visibility = "visible";
      this.handlers.onFirstFrame();
    };
    if (target <= first + 0.05 && this.video.currentTime >= first - 0.05) {
      show();
      return;
    }
    // The browser clamps a seek to what is buffered, so it is retried as more arrives (updateend) and after each seek (seeked).
    this.landing = () => {
      if (this.stream !== stream) {
        this.landing = null;
      } else if (Math.abs(this.video.currentTime - target) <= 0.25 && !this.video.seeking) {
        this.landing = null;
        show();
      } else if (!this.video.seeking && Array.from({ length: this.video.buffered.length }, (_, i) => i).some((i) => this.video.buffered.start(i) <= target && target < this.video.buffered.end(i))) {
        this.video.currentTime = target;
      }
    };
    this.landing();
  }

  /** A recording with a gap keeps it in media time, and the browser waits at a hole for ever. */
  private onWaiting = () => {
    const ranges = Array.from({ length: this.video.buffered.length }, (_, i): [number, number] => [this.video.buffered.start(i), this.video.buffered.end(i)]);
    const target = gapJumpTarget(ranges, this.video.currentTime);
    if (target !== null) this.video.currentTime = target;
  };

  private onSeeked = () => this.landing?.();

  private onVideoEnded = () => this.handlers.onEnded();

  private onVideoError = () => this.fail("io", this.video.error?.message);
}
