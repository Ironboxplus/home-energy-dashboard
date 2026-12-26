// A raw `opra-media` stream frame (PLAN_ONDEMAND_PLAYBACK.md §2): RequestID = stream, AbsoluteOffset = segment index.
export function streamFrame(input: { streamId?: number; segment?: number; total?: number; chunkOffset?: number; payload?: number[] }): ArrayBuffer {
  const payload = new Uint8Array(input.payload ?? []); const buffer = new ArrayBuffer(36 + payload.length); const view = new DataView(buffer);
  for (const [index, char] of [..."OPRA"].entries()) view.setUint8(index, char.charCodeAt(0));
  view.setUint8(4, 2); view.setUint8(5, 4); view.setUint32(8, input.streamId ?? 0x4000_0000, false);
  view.setBigUint64(16, BigInt(input.segment ?? 1), false); view.setUint32(24, input.total ?? 6, false); view.setUint32(28, input.chunkOffset ?? 0, false); view.setUint32(32, payload.length, false); new Uint8Array(buffer, 36).set(payload); return buffer;
}
