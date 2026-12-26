"use client";

import { gapJumpTarget, landingTarget } from "@/domain/camera/buffer-gap";
import { isHardwareDecode, RECORDING_HEVC_MIME, recordingDecodingConfiguration } from "@/domain/camera/recording-decode";
import type { StreamPlayRequest, StreamVariant } from "@/domain/opera/protocol";
import type { StreamPart } from "@/domain/opera/stream-assembler";
import type { MediaDataSession, StreamHandle } from "@/features/media/data-session";

/** The server runs this far past the playhead, and is told again once that moves by CREDIT_STEP_SECONDS. */
const CREDIT_AHEAD_SECONDS = 30;
const CREDIT_STEP_SECONDS = 5;
const KEEP_BEHIND_SECONDS = 10;
/** Media further behind the playhead than KEEP_BEHIND_SECONDS + this is dropped after an append, before the quota runs out. */
const EVICT_SLACK_SECONDS = 5;
/** The cushion a full quota falls back to when KEEP_BEHIND_SECONDS leaves nothing to drop. */
const QUOTA_FALLBACK_KEEP_SECONDS = 2;
/** A full quota with nothing droppable is retried this often, at most QUOTA_STALL_RETRIES times without the playhead moving. */
const QUOTA_RETRY_MS = 500;
const QUOTA_STALL_RETRIES = 6;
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
  /** Source ms per media ms of the current stream (its PLAY speed). */
  private speed = 1;
  private landing: (() => void) | null = null;
  /**
   * The stream's FIRST SPART. Usually item 0's, where a copy stream begins at the keyframe before startMs, so the
   * picture is moved on to startMs before it is shown. At 100x, or when startMs lies past item 0's last keyframe,
   * the server skips item 0 and the first SPART is a later item's, which begins after startMs.
   */
  private startPart: StreamPart | null = null;
  private firstFrameTimer = 0;
  /** This attempt already reported its error: later echoes (the detached <video>'s own error) stay quiet. */
  private failed = false;
  /** Counts restart()s; a stream's handlers only act while theirs is the current one. */
  private attempt = 0;
  private quotaRetryTimer = 0;
  private quotaStalls = 0;
  private quotaStallAt = -1;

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
    this.failed = false;
    this.startMs = request.startMs;
    this.speed = request.speed > 0 ? request.speed : 1;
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
    // Events of a stream this player has since released (failed, replaced) are dropped, never queued.
    const attempt = ++this.attempt;
    const current = () => this.attempt === attempt && !this.failed;
    this.stream = this.session.play(request, {
      onInit: (mime, init) => { if (!current()) return; this.mime = mime; this.handlers.onMime(mime); this.queue.push(init); this.attach(); },
      onSegment: (_index, bytes) => { if (!current()) return; this.queue.push(bytes); this.pump(); },
      onPart: (part) => {
        if (!current()) return;
        if (!this.startPart) { this.startPart = part; this.reveal(); }
        this.handlers.onPart(part);
      },
      // The stream is complete: a landing still waiting for its target now settles on what there is.
      onEnd: () => { if (!current()) return; this.streamEnded = true; this.pump(); this.landing?.(); },
      onError: (code, message) => { if (current()) this.fail(code, message); },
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

  /**
   * An error ends this attempt for good: the server stream is stopped, the MediaSource detached and its URL
   * revoked, and nothing more is queued -- an errored stream must not keep holding segments in memory, and the
   * first-frame timer must not turn the error into a "timeout" afterwards. Released BEFORE the handler runs: the
   * handler may restart() straight away (CameraPlaybackPlayer's copy -> h264 fallback).
   */
  private fail(code: string, message?: string): void {
    if (this.failed) return;
    this.failed = true;
    const attached = this.url !== null;
    this.release();
    if (attached) {
      this.video.removeAttribute("src");
      this.video.load();
    }
    this.handlers.onError(code, message);
  }

  private release(): void {
    this.stream?.stop();
    this.stream = null;
    window.clearTimeout(this.firstFrameTimer);
    window.clearTimeout(this.quotaRetryTimer);
    this.quotaStalls = 0;
    this.quotaStallAt = -1;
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
    // isTypeSupported() is a promise the browser may still break: a codec it lists but has no decoder slot
    // for, or too many SourceBuffers, throws here -- inside a data channel handler, where an uncaught throw
    // would leave the viewer on 「正在等待第一帧」 until the 20s timeout.
    let buffer: SourceBuffer;
    try {
      buffer = mediaSource.addSourceBuffer(this.mime);
    } catch (error) {
      this.fail((error as DOMException).name === "NotSupportedError" ? "unsupported" : "io", (error as Error).message);
      return;
    }
    buffer.mode = "segments";
    buffer.addEventListener("updateend", () => { if (this.buffer === buffer) { this.pump(); this.landing?.(); } });
    this.buffer = buffer;
    this.pump();
  }

  private pump(): void {
    const buffer = this.buffer;
    if (!buffer || buffer.updating || this.failed) return;
    // Keep the buffer lean as playback moves on, rather than only once the quota is already exhausted.
    if (this.evictBehind(buffer, KEEP_BEHIND_SECONDS + EVICT_SLACK_SECONDS, KEEP_BEHIND_SECONDS)) return;
    const next = this.queue[0];
    if (!next) {
      if (this.streamEnded && this.mediaSource?.readyState === "open") {
        // endOfStream() throws InvalidStateError when any SourceBuffer is still updating -- possible here when
        // a remove() started elsewhere between the checks above, and seen on some WebViews right after
        // updateend. Thrown inside an updateend handler it would be an uncaught error; caught, the buffer's own
        // updateend (if one is pending) runs pump() again and retries, and otherwise playback still runs to the
        // end of what is buffered.
        try {
          this.mediaSource.endOfStream();
        } catch {
          // See above: nothing to recover, nothing to report.
        }
      }
      return;
    }
    try {
      buffer.appendBuffer(next as BufferSource);
      this.queue.shift();
      this.quotaStalls = 0;
    } catch (error) {
      if ((error as DOMException).name !== "QuotaExceededError") {
        this.fail("io", (error as Error).message);
        return;
      }
      this.onQuotaExceeded(buffer);
    }
  }

  /** Starts removing media from the buffer's start up to `keep` seconds behind the playhead, when more than `threshold` seconds lie behind it. */
  private evictBehind(buffer: SourceBuffer, threshold: number, keep: number): boolean {
    if (buffer.buffered.length === 0) return false;
    const start = buffer.buffered.start(0);
    const now = this.video.currentTime;
    if (now - start <= threshold) return false;
    try {
      buffer.remove(start, now - keep);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The browser's buffer is full (a low-memory phone holds far less than CREDIT_AHEAD_SECONDS). Room is made
   * behind the playhead -- with the usual cushion, else a tighter one. If nothing at all can go, a paused picture
   * simply waits (playing again pumps), but a playhead that does not move while the quota stays full will never
   * make room: that is reported as an error instead of a player stuck loading for ever.
   */
  private onQuotaExceeded(buffer: SourceBuffer): void {
    if (this.evictBehind(buffer, KEEP_BEHIND_SECONDS, KEEP_BEHIND_SECONDS) || this.evictBehind(buffer, QUOTA_FALLBACK_KEEP_SECONDS, QUOTA_FALLBACK_KEEP_SECONDS)) {
      this.quotaStalls = 0;
      return;
    }
    if (this.revealed && this.video.paused) return;
    const now = this.video.currentTime;
    if (now !== this.quotaStallAt) {
      this.quotaStallAt = now;
      this.quotaStalls = 0;
    }
    this.quotaStalls += 1;
    if (this.quotaStalls > QUOTA_STALL_RETRIES) {
      this.fail("io", "手机内存不足，无法继续缓冲这段录像。");
      return;
    }
    window.clearTimeout(this.quotaRetryTimer);
    this.quotaRetryTimer = window.setTimeout(() => this.pump(), QUOTA_RETRY_MS);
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

  /** Media seconds where the picture should first appear, from the stream's first SPART. */
  private landingSeconds(part: StreamPart): number {
    // A later item than the one asked for (item 0 skipped): it begins after startMs, so land where it begins.
    if (part.index > 0) return part.mediaStartMs / 1000;
    // Item 0 began at the keyframe before startMs. The gap is source time; at speed N it is N times shorter in media time.
    return (part.mediaStartMs + (this.startMs - part.sourceStartMs) / this.speed) / 1000;
  }

  /** Shows the picture once the first SPART is known and, if a stream began before startMs, the video has landed on startMs. */
  private reveal(): void {
    if (this.revealed || !this.loaded || !this.startPart) return;
    this.revealed = true;
    // B-frames make the first picture later than media 0, so the stream cannot be landed before where it begins.
    const first = this.video.buffered.length > 0 ? this.video.buffered.start(0) : 0;
    const target = Math.max(first, this.landingSeconds(this.startPart));
    this.video.dataset.startTarget = target.toFixed(3);
    // The playhead stays at the start until the picture lands, so timeupdate's credit (playhead + 30s) would
    // stall the server short of a target further in than its initial credit. Credit past the target now.
    const untilMs = Math.round(Math.max(CREDIT_AHEAD_SECONDS, target + CREDIT_AHEAD_SECONDS) * 1000);
    if (untilMs > this.creditedMs) {
      this.creditedMs = untilMs;
      this.stream?.credit(untilMs);
    }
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
    // The browser clamps a seek to what is buffered, so it is retried as more arrives (updateend), after each seek
    // (seeked) and once the stream has ended. A target in a hole moves on to the media after it; once everything
    // is buffered, a target past the end settles on the last picture (domain/camera/buffer-gap.ts).
    this.landing = () => {
      if (this.stream !== stream) {
        this.landing = null;
        return;
      }
      if (this.video.seeking) return;
      const allBuffered = this.streamEnded && this.queue.length === 0 && !this.buffer?.updating;
      const landAt = landingTarget(this.bufferedRanges(), target, allBuffered);
      if (landAt === null) return;
      if (Math.abs(this.video.currentTime - landAt) <= 0.25) {
        this.landing = null;
        show();
        return;
      }
      this.video.currentTime = landAt;
    };
    this.landing();
  }

  private bufferedRanges(): Array<[number, number]> {
    return Array.from({ length: this.video.buffered.length }, (_, i): [number, number] => [this.video.buffered.start(i), this.video.buffered.end(i)]);
  }

  /** A recording with a gap keeps it in media time, and the browser waits at a hole for ever. */
  private onWaiting = () => {
    const target = gapJumpTarget(this.bufferedRanges(), this.video.currentTime);
    if (target !== null) this.video.currentTime = target;
  };

  private onSeeked = () => this.landing?.();

  private onVideoEnded = () => this.handlers.onEnded();

  private onVideoError = () => this.fail("io", this.video.error?.message);
}
