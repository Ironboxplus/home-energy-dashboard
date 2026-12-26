import type { OperaMediaFrame } from "@/domain/opera/protocol";

export type SegmentAssembly = { bytes: Uint8Array; covered: Array<[number, number]> };

export function createSegmentAssembly(length: number): SegmentAssembly { return { bytes: new Uint8Array(length), covered: [] }; }

// The media channel is unordered, so chunks arrive in any order. An identical overlap is a harmless
// retransmission; a conflicting one would hand corrupt bytes to the decoder, so every covered byte is compared first.
export function acceptSegmentChunk(assembly: SegmentAssembly, frame: OperaMediaFrame): void {
  if (frame.type !== "STREAM") throw new Error("not a stream frame");
  if (frame.totalLength !== assembly.bytes.byteLength) throw new Error("stream segment changed length");
  const end = frame.chunkOffset + frame.payload.byteLength;
  if (frame.payload.byteLength === 0 || end > assembly.bytes.byteLength) throw new Error("media frame exceeds segment boundary");
  for (const [coveredStart, coveredEnd] of assembly.covered) {
    const overlapStart = Math.max(coveredStart, frame.chunkOffset);
    const overlapEnd = Math.min(coveredEnd, end);
    for (let index = overlapStart; index < overlapEnd; index += 1) {
      if (assembly.bytes[index] !== frame.payload[index - frame.chunkOffset]) throw new Error("media frame has conflicting overlap");
    }
  }
  assembly.bytes.set(frame.payload, frame.chunkOffset);
  mergeCoverage(assembly.covered, frame.chunkOffset, end);
}

export function isSegmentComplete(assembly: SegmentAssembly): boolean { return assembly.covered.length === 1 && assembly.covered[0]?.[0] === 0 && assembly.covered[0]?.[1] === assembly.bytes.byteLength; }

function mergeCoverage(ranges: Array<[number, number]>, start: number, end: number): void {
  let nextStart = start; let nextEnd = end; let index = 0;
  while (index < ranges.length && ranges[index]![1] < nextStart) index += 1;
  while (index < ranges.length && ranges[index]![0] <= nextEnd) {
    nextStart = Math.min(nextStart, ranges[index]![0]); nextEnd = Math.max(nextEnd, ranges[index]![1]); ranges.splice(index, 1);
  }
  ranges.splice(index, 0, [nextStart, nextEnd]);
}
