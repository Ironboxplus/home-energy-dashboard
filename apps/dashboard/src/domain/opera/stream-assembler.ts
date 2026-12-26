import type { OperaControl, OperaMediaFrame } from "@/domain/opera/protocol";
import { acceptSegmentChunk, createSegmentAssembly, isSegmentComplete, type SegmentAssembly } from "@/domain/opera/reassembly";

/** SPART: item `index` of the PLAY begins at `mediaStartMs` on the stream's clock, `sourceStartMs` into the file. */
export type StreamPart = {
  readonly index: number;
  readonly key: string;
  readonly mediaStartMs: number;
  readonly sourceStartMs: number;
};

export type StreamSink = {
  /** The init segment (`ftyp+moov`) with the SINIT mime; always first. */
  onInit(mime: string, init: Uint8Array): void;
  /** One media segment (whole `moof+mdat`s), in stream order with no gap. */
  onSegment(index: number, bytes: Uint8Array): void;
  onPart(part: StreamPart): void;
  /** SEND, and every segment it counted has been handed over. */
  onEnd(): void;
};

/**
 * Puts one stream back in order (PLAN_ONDEMAND_PLAYBACK.md §2). The control channel is ordered but the media
 * channel is not, and they are separate channels, so SINIT, SEND and the segments' frames may reach the browser
 * in any relative order, and a segment's chunks arrive shuffled. The sink sees: init, then segments 1..N in
 * order, then the end -- each exactly once.
 */
export class StreamAssembler {
  private readonly segments = new Map<number, SegmentAssembly>();
  private mime: string | null = null;
  private next = 0;
  private lastIndex: number | null = null;
  private ended = false;

  constructor(private readonly sink: StreamSink) {}

  /** SINIT / SPART / SEND for this stream; anything else is not the assembler's. */
  acceptControl(message: OperaControl): void {
    if (this.ended) return;
    if (message.type === "SINIT") {
      this.mime ??= message.mime ?? null;
    } else if (message.type === "SPART") {
      this.sink.onPart({ index: message.index!, key: message.key!, mediaStartMs: message.mediaStartMs!, sourceStartMs: message.sourceStartMs! });
    } else if (message.type === "SEND") {
      this.lastIndex = message.segments!;
    }
    this.drain();
  }

  /** One frame of the stream's `opra-media` traffic. Throws on a frame that contradicts the stream. */
  acceptFrame(frame: OperaMediaFrame): void {
    if (this.ended) return;
    if (frame.absoluteOffset > BigInt(0xffff_ffff)) throw new Error("stream segment index out of range");
    const index = Number(frame.absoluteOffset);
    // A retransmission of a segment already handed over.
    if (index < this.next) return;
    let assembly = this.segments.get(index);
    if (!assembly) {
      assembly = createSegmentAssembly(frame.totalLength);
      this.segments.set(index, assembly);
    }
    acceptSegmentChunk(assembly, frame);
    this.drain();
  }

  get done(): boolean { return this.ended; }

  private drain(): void {
    for (;;) {
      if (this.ended) return;
      if (this.next === 0 && this.mime === null) return;
      const assembly = this.segments.get(this.next);
      if (assembly && isSegmentComplete(assembly)) {
        this.segments.delete(this.next);
        const index = this.next;
        this.next += 1;
        if (index === 0) this.sink.onInit(this.mime!, assembly.bytes);
        else this.sink.onSegment(index, assembly.bytes);
        continue;
      }
      if (this.lastIndex !== null && this.next > this.lastIndex) {
        this.ended = true;
        this.segments.clear();
        this.sink.onEnd();
      }
      return;
    }
  }
}
