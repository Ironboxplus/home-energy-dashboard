"use client";

// One PeerConnection, three DataChannels, a whole day's (or a whole opera
// page's) worth of recordings/thumbnails/posters served over it
// (PLAN_GO2RTC_DATA.md §0.3②/§2.1). Where LiveWhepSession negotiates a
// media track for a live camera, and the old (now retired)
// features/opera/player/peer-session.ts negotiated one file's worth of OPRA
// data channels, MediaDataSession negotiates a session whose scope --
// which keys exist, and what kind each one is -- the SERVER decides at
// signal time (`.88`'s /api/v1/camera/data/signal, /api/v1/opera/signal) and
// announces over `opra-control` the instant the channel opens (HELLO). The
// browser never learns a filename or path; it only ever sees the opaque
// keys HELLO names.
//
// Reuses the exact same WHEP resource lifecycle live preview does
// (features/media/whep-signaling.ts): the browser is still the offerer,
// still POSTs its offer, still gets back a Location/ETag resource it
// trickles ICE against and DELETEs on close -- the only difference is what
// travels inside the channels once they are open.
import { browserIceConfiguration, connectionRouteHeaders, type CameraConnectionRoute } from "@/domain/camera/connection-route";
import { creditMessage, decodeOperaControl, decodeOperaMediaFrame, playMessage, stopMessage, type OperaEntry, type StreamPlayRequest } from "@/domain/opera/protocol";
import { StreamAssembler, type StreamSink } from "@/domain/opera/stream-assembler";
import { ImageRequestQueue, type ImageRequestPriority } from "@/features/media/image-request-queue";
import { describeTrickleEnd } from "@/domain/camera/trickle-delivery";
import { isPeerConnectionGone, peerConnectionState, watchPeerConnectionState } from "@/domain/camera/peer-connection-state";
import { nextPeerGeneration } from "@/features/media/peer-generation";
import { WhepSignaling, WhepSignalingClosedError, WhepSignalingNegotiationError } from "@/features/media/whep-signaling";

const CONTROL_LABEL = "opra-control";
const MEDIA_LABEL = "opra-media";
const IMAGE_LABEL = "opra-image";

/** From the answer being applied to all three channels open and HELLO in. */
const READY_TIMEOUT_MS = 8_000;
const IMAGE_CONCURRENCY = 4;
const IMAGE_TIMEOUT_MS = 8_000;

export type MediaDataSessionEntry = OperaEntry;

export type MediaDataSessionPhase = "signaling" | "answered" | "hello";

/** How one IMAGE request ended -- see MediaDataSession.onImageSettled. */
export type ImageSettled = { readonly ok: true; readonly durationMs: number } | { readonly ok: false };

export type MediaDataSessionOptions = {
  /** `.88` route this session signals through (e.g. /api/v1/camera/data/signal?...). */
  readonly signalUrl: string;
  /** Per-tab/per-page stable id, same role as LiveWhepSession's -- reused for the ICE downgrade ladder. */
  readonly sessionId?: string;
  readonly route?: CameraConnectionRoute;
  readonly iceServers?: readonly RTCIceServer[];
  readonly onPhase?: (phase: MediaDataSessionPhase) => void;
  /** Budget for the offer POST; defaults to whep-signaling.ts's OFFER_TIMEOUT_MS. */
  readonly offerTimeoutMs?: number;
};

/** Thrown when the signal route answered but refused the offer. */
export class MediaDataSessionRefused extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
  ) {
    super(message);
    this.name = "MediaDataSessionRefused";
  }
}

/** What `play()` hands back a stream's events to. `code` is the server's ERROR code, or "closed" when the session went away. */
export type StreamHandlers = StreamSink & { onError(code: string, message?: string): void };

export type StreamHandle = {
  readonly streamId: number;
  /** Lets the server run until media time `untilMs`. */
  credit(untilMs: number): void;
  /** Ends the stream; no further handler is called. */
  stop(): void;
};

/** Image request ids count up from 1; stream ids live far above them because ERROR carries either as `requestId`. */
const FIRST_STREAM_ID = 0x4000_0000;

type ActiveStream = { readonly assembler: StreamAssembler; readonly handlers: StreamHandlers };

/**
 * One IMAGE request on the wire. `succeed`/`fail` settle it exactly once, whichever path gets there first (END,
 * an ERROR on either channel, the timeout, close()): the timer is cleared, the queue slot released and the
 * settled listeners told once -- a second path finds it already settled and does nothing.
 */
type ImageWaiter = { readonly chunks: Uint8Array[]; totalLength: number | null; succeed(blob: Blob): void; fail(error: Error): void };

/**
 * Hands one channel's binary messages on in arrival order. An ArrayBuffer (binaryType "arraybuffer", the normal
 * case) is handled synchronously inside its message event; only a Blob needs an async read, and while one is
 * being read every later message queues behind it, so a reliable ordered channel (opra-image) is never reordered.
 */
class OrderedBinaryInbox {
  private pending: Promise<void> | null = null;

  constructor(private readonly handle: (bytes: ArrayBuffer) => void) {}

  push(data: ArrayBuffer | Blob): void {
    if (!(data instanceof Blob) && this.pending === null) {
      this.handle(data);
      return;
    }
    const read: Promise<ArrayBuffer> = data instanceof Blob ? data.arrayBuffer() : Promise.resolve(data);
    const tail = (this.pending ?? Promise.resolve()).then(() => read).then(this.handle, () => undefined);
    this.pending = tail;
    void tail.then(() => { if (this.pending === tail) this.pending = null; });
  }
}

/**
 * Exported so a caller that needs its own stable id (day-session.tsx's
 * per-mount id, so a reconnect within one viewing session still carries the
 * same route decision) uses the exact generator connect() itself falls back
 * to, rather than a second, slightly different one -- same reasoning as
 * live-whep-session.ts's randomSessionId, this is just its own copy so this
 * module has no import-time dependency on the camera feature.
 */
export function randomDataSessionId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `mds-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export class MediaDataSession {
  readonly pc: RTCPeerConnection;
  private readonly controlChannel: RTCDataChannel;
  private readonly mediaChannel: RTCDataChannel;
  private readonly imageChannel: RTCDataChannel;
  private signaling: WhepSignaling | null = null;
  /** Why our candidate delivery stopped early; carried into a HELLO timeout so the failure names its cause. */
  private trickleEnded: string | null = null;
  private closed = false;
  private readonly closeCallbacks = new Set<() => void>();
  private helloEntries: MediaDataSessionEntry[] = [];
  /** connect() waiting for isReady(): HELLO in AND all three channels open. */
  private readyWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  private helloReceived = false;
  private nextImageRequestId = 1;
  private nextStreamId = FIRST_STREAM_ID;
  private readonly streams = new Map<number, ActiveStream>();
  private readonly imageWaiters = new Map<number, ImageWaiter>();
  private readonly imageInFlight = new Map<string, Promise<Blob>>();
  private readonly imageQueue = new ImageRequestQueue(IMAGE_CONCURRENCY);
  private readonly imageSettledListeners = new Set<(result: ImageSettled) => void>();
  private readonly mediaInbox = new OrderedBinaryInbox((bytes) => this.onMediaBytes(bytes));
  private readonly imageInbox = new OrderedBinaryInbox((bytes) => this.onImageBytes(bytes));

  private constructor(iceServers: readonly RTCIceServer[], route: CameraConnectionRoute) {
    this.pc = new RTCPeerConnection(browserIceConfiguration(route, iceServers));
    // Created before createOffer() so the SCTP m-line advertises all three
    // from the start -- go2rtc (the answerer) matches them by label on its
    // own pc.OnDataChannel (PLAN_GO2RTC_DATA.md §1.4).
    this.controlChannel = this.pc.createDataChannel(CONTROL_LABEL, { ordered: true });
    this.mediaChannel = this.pc.createDataChannel(MEDIA_LABEL, { ordered: false });
    this.mediaChannel.binaryType = "arraybuffer";
    this.imageChannel = this.pc.createDataChannel(IMAGE_LABEL, { ordered: true });
    this.imageChannel.binaryType = "arraybuffer";

    this.controlChannel.addEventListener("message", this.onControlMessage);
    this.mediaChannel.addEventListener("message", (event: MessageEvent<ArrayBuffer | Blob>) => this.mediaInbox.push(event.data));
    this.imageChannel.addEventListener("message", (event: MessageEvent<ArrayBuffer | Blob>) => this.imageInbox.push(event.data));
    // Losing any one of the three leaves the session unable to do part of its job; it closes as a whole.
    const onTransportGone = () => this.close();
    for (const channel of [this.controlChannel, this.mediaChannel, this.imageChannel]) {
      channel.addEventListener("open", this.checkReady);
      channel.addEventListener("close", onTransportGone);
    }
    // Both state events: Chrome 74 (荣耀 9X) has no connectionState and only fires iceconnectionstatechange.
    watchPeerConnectionState(this.pc, () => {
      if (isPeerConnectionGone(this.pc)) this.close();
    });
  }

  static async connect(options: MediaDataSessionOptions): Promise<MediaDataSession> {
    const session = new MediaDataSession(options.iceServers ?? [], options.route ?? "auto");
    try {
      await session.negotiate(options);
      return session;
    } catch (error) {
      session.close();
      throw error;
    }
  }

  private async negotiate(options: MediaDataSessionOptions): Promise<void> {
    const offer = await this.pc.createOffer();
    if (this.closed) throw new WhepSignalingClosedError();

    const sessionId = options.sessionId ?? randomDataSessionId();
    // Same contract as the live preview: a strictly increasing generation per
    // session id, so a reconnect on a caller's stable id replaces the old
    // resource instead of being refused as a repeat.
    const headers: Record<string, string> = {
      "X-Camera-Session-ID": sessionId,
      "X-Camera-Peer-Generation": nextPeerGeneration(sessionId),
    };
    Object.assign(headers, connectionRouteHeaders(options.route ?? "auto"));
    // Listener first, local description second: gathering starts inside
    // setLocalDescription, and its first candidates must already have a home.
    // The only section is SCTP, so trickle fragments say m=application.
    const signaling = new WhepSignaling(this.pc, options.signalUrl, headers, { "X-Camera-Session-ID": sessionId }, "application/sdp", {
      onTrickleEnded: (reason) => { this.trickleEnded = describeTrickleEnd(reason); },
      mediaType: "application",
      offerTimeoutMs: options.offerTimeoutMs,
    });
    this.signaling = signaling;
    await this.pc.setLocalDescription(offer);

    let result;
    try {
      result = await signaling.negotiate((phase) => options.onPhase?.(phase));
    } catch (error) {
      if (error instanceof WhepSignalingNegotiationError) {
        throw new MediaDataSessionRefused(error.message, error.httpStatus);
      }
      throw error;
    }
    await this.pc.setRemoteDescription({ type: "answer", sdp: result.answerSdp });

    await this.waitForReady();
    options.onPhase?.("hello");
  }

  /**
   * Usable means HELLO is in AND all three channels are open. HELLO only proves opra-control is; a PLAY or IMAGE
   * sent the moment connect() resolved would otherwise race opra-media/opra-image still opening, and the reply
   * would have nowhere to arrive (the intermittent first-frame timeout).
   */
  private isReady(): boolean {
    return this.helloReceived && this.controlChannel.readyState === "open" && this.mediaChannel.readyState === "open" && this.imageChannel.readyState === "open";
  }

  private checkReady = () => {
    if (this.closed || !this.isReady()) return;
    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    for (const waiter of waiters) waiter.resolve();
  };

  private waitForReady(): Promise<void> {
    if (this.isReady()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter((waiter) => waiter.resolve !== settleResolve);
        // Carries the transport's own state into the error message on
        // purpose -- a bare "timed out" conflates "ICE never connected" with
        // "ICE connected but go2rtc never wired (all) the channels", very
        // different failures that must be told apart without a server log.
        reject(new Error(`data session not ready after ${READY_TIMEOUT_MS}ms (HELLO ${this.helloReceived ? "received" : "missing"}; ${CONTROL_LABEL}=${this.controlChannel.readyState}, ${MEDIA_LABEL}=${this.mediaChannel.readyState}, ${IMAGE_LABEL}=${this.imageChannel.readyState}; pc.connectionState=${this.pc.connectionState}, iceConnectionState=${this.pc.iceConnectionState}, iceGatheringState=${this.pc.iceGatheringState})${this.trickleEnded ? `; ${this.trickleEnded}` : ""}`));
      }, READY_TIMEOUT_MS);
      const settleResolve = () => { clearTimeout(timer); resolve(); };
      this.readyWaiters.push({
        resolve: settleResolve,
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
    });
  }

  /** The catalog HELLO announced. Empty until connect() resolves. */
  get entries(): readonly MediaDataSessionEntry[] {
    return this.helloEntries;
  }

  /** connectionState, or what ICE implies where the browser lacks it (Chrome 74). */
  get connectionState(): RTCPeerConnectionState {
    return peerConnectionState(this.pc);
  }

  /** Registers a close listener; returns an unsubscribe function. */
  onClose(callback: () => void): () => void {
    if (this.closed) {
      callback();
      return () => {};
    }
    this.closeCallbacks.add(callback);
    return () => this.closeCallbacks.delete(callback);
  }

  /**
   * Starts one continuous fMP4 stream over `request.items` (PLAN_ONDEMAND_PLAYBACK.md §2). A session has one
   * stream at a time: a new play() replaces the previous one, whose handlers are not called again. The server
   * only runs as far as the credit it has been given; the caller feeds it with `credit()`.
   */
  play(request: StreamPlayRequest, handlers: StreamHandlers): StreamHandle {
    this.ensureOpen();
    this.streams.clear();
    const streamId = this.nextStreamId;
    this.nextStreamId = this.nextStreamId >= 0xffff_fffe ? FIRST_STREAM_ID : this.nextStreamId + 1;
    this.streams.set(streamId, { assembler: new StreamAssembler(handlers), handlers });
    try {
      this.sendControl(playMessage(streamId, request));
    } catch (error) {
      this.streams.delete(streamId);
      throw error;
    }
    return {
      streamId,
      credit: (untilMs) => {
        if (!this.streams.has(streamId)) return;
        try { this.sendControl(creditMessage(streamId, untilMs)); } catch { /* the session is going away; close() reports it */ }
      },
      stop: () => {
        if (!this.streams.delete(streamId)) return;
        try { this.sendControl(stopMessage(streamId)); } catch { /* already closed */ }
      },
    };
  }

  private failStream(streamId: number, code: string, message?: string): void {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    this.streams.delete(streamId);
    stream.handlers.onError(code, message);
  }

  /**
   * Fetches `key` (must be a `kind: "image"` entry) scaled to `width`,
   * bounded to at most IMAGE_CONCURRENCY in-flight decodes and deduplicated
   * so two callers asking for the same (key, width) before either resolves
   * share one round trip. `priority` orders the waiting ones -- see
   * image-request-queue.ts: what is on screen now first, newest first,
   * prefetch last.
   */
  async image(key: string, width: number, priority: ImageRequestPriority = "visible"): Promise<Blob> {
    this.ensureOpen();
    const cacheKey = `${key}@${width}`;
    const existing = this.imageInFlight.get(cacheKey);
    if (existing) {
      if (priority === "visible") this.imageQueue.promote(cacheKey);
      return existing;
    }
    const promise = new Promise<Blob>((resolve, reject) => {
      this.imageQueue.enqueue(cacheKey, () => this.sendImageRequest(key, width, resolve, reject), priority);
    });
    // A failed frame may succeed later (a reconnect, a busy moment on
    // `.11`); forget it so the next ask retries instead of caching "no".
    promise.catch(() => undefined).finally(() => this.imageInFlight.delete(cacheKey));
    this.imageInFlight.set(cacheKey, promise);
    return promise;
  }

  /**
   * Registers a listener told how each IMAGE request ended: its time from
   * being sent to the whole picture arriving, or that it failed (timed out,
   * refused by `.11`). Queue wait is not in the time -- that is this
   * browser's own ordering, not the link. A request cut off because the
   * session itself closed is not reported at all. Returns an unsubscribe.
   */
  onImageSettled(listener: (result: ImageSettled) => void): () => void {
    this.imageSettledListeners.add(listener);
    return () => this.imageSettledListeners.delete(listener);
  }

  private sendImageRequest(key: string, width: number, resolve: (blob: Blob) => void, reject: (error: Error) => void): void {
    // A queued request whose turn comes after close(): its slot goes straight on (draining the queue), unreported.
    if (this.closed) {
      this.imageQueue.release();
      reject(new Error("media data session closed"));
      return;
    }
    const requestId = this.nextImageRequestId++ >>> 0;
    const sentAt = performance.now();
    let settled = false;
    // `timer` (below) exists before anything can settle this request.
    const settle = (result: ImageSettled, invoke: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.imageWaiters.delete(requestId);
      this.imageQueue.release();
      if (!this.closed) for (const listener of this.imageSettledListeners) listener(result);
      invoke();
    };
    const waiter: ImageWaiter = {
      chunks: [],
      totalLength: null,
      succeed: (blob) => settle({ ok: true, durationMs: performance.now() - sentAt }, () => resolve(blob)),
      fail: (error) => settle({ ok: false }, () => reject(error)),
    };
    const timer = setTimeout(() => waiter.fail(new Error("image request timed out")), IMAGE_TIMEOUT_MS);
    this.imageWaiters.set(requestId, waiter);
    try {
      this.sendControl({ v: 2, type: "IMAGE", requestId, key, width });
    } catch (error) {
      waiter.fail(error instanceof Error ? error : new Error("control channel send failed"));
    }
  }

  private sendControl(message: Record<string, unknown>): void {
    if (this.controlChannel.readyState !== "open") throw new Error("control channel is not open");
    this.controlChannel.send(JSON.stringify(message));
  }

  private onControlMessage = (event: MessageEvent<string>) => {
    let message;
    try {
      message = decodeOperaControl(event.data);
    } catch {
      return; // malformed control frame: ignore, do not tear down the whole session over it
    }
    if (message.type === "HELLO") {
      this.helloEntries = message.entries ?? [];
      this.helloReceived = true;
      this.checkReady();
      return;
    }
    if (message.streamId !== undefined) {
      const stream = this.streams.get(message.streamId);
      if (!stream) return; // a stream that was replaced or stopped
      try {
        stream.assembler.acceptControl(message);
      } catch {
        this.failStream(message.streamId, "io");
      }
      if (stream.assembler.done) this.streams.delete(message.streamId);
      return;
    }
    if (message.type === "ERROR" && message.requestId !== undefined && this.streams.has(message.requestId)) {
      this.failStream(message.requestId, message.code ?? "io", message.message);
      return;
    }
    if (message.type === "ERROR" && message.requestId !== undefined) {
      this.imageWaiters.get(message.requestId)?.fail(new Error(`image error: ${message.code}`));
      return;
    }
  };

  private onMediaBytes(bytes: ArrayBuffer): void {
    let frame;
    try {
      frame = decodeOperaMediaFrame(bytes);
    } catch {
      return;
    }
    const stream = this.streams.get(frame.requestId);
    if (!stream) return;
    try {
      stream.assembler.acceptFrame(frame);
    } catch {
      this.failStream(frame.requestId, "io");
      return;
    }
    if (stream.assembler.done) this.streams.delete(frame.requestId);
  }

  private onImageBytes(bytes: ArrayBuffer): void {
    let frame;
    try {
      frame = decodeOperaMediaFrame(bytes);
    } catch {
      return;
    }
    const waiter = this.imageWaiters.get(frame.requestId);
    if (!waiter) return;
    if (frame.type === "ERROR") {
      waiter.fail(new Error("agent returned an image error frame"));
      return;
    }
    if (frame.type === "DATA") {
      waiter.totalLength = frame.totalLength;
      waiter.chunks.push(frame.payload);
      return;
    }
    // END: opra-image is ordered+reliable, so chunks arrived in the order
    // they were pushed above -- a plain concatenation is exact, no
    // offset-based reassembly needed the way media reads (unordered) do.
    const size = waiter.chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
    const merged = new Uint8Array(size);
    let offset = 0;
    for (const chunk of waiter.chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
    waiter.succeed(new Blob([merged], { type: "image/jpeg" }));
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error("media data session is closed");
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.readyWaiters) waiter.reject(new Error("media data session closed"));
    this.readyWaiters = [];
    // Each fail() clears its own timer and frees its slot; the requests still queued then reach
    // sendImageRequest, see `closed`, and are rejected in turn -- none is left hanging.
    for (const waiter of [...this.imageWaiters.values()]) waiter.fail(new Error("media data session closed"));
    this.imageWaiters.clear();
    this.imageInFlight.clear();
    for (const streamId of [...this.streams.keys()]) this.failStream(streamId, "closed");
    this.signaling?.close();
    this.pc.close();
    const callbacks = [...this.closeCallbacks];
    this.closeCallbacks.clear();
    for (const callback of callbacks) callback();
  }
}
