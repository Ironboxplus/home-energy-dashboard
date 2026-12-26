import { describe, expect, it } from "vitest";
import { decodeOperaMediaFrame, OPRA_HEADER_BYTES, OPRA_MAX_READ } from "@/domain/opera/protocol";

/** A DATA frame header claiming `totalLength`, carrying a 4-byte chunk. */
function frameClaiming(totalLength: number): ArrayBuffer {
  const buffer = new ArrayBuffer(OPRA_HEADER_BYTES + 4);
  const view = new DataView(buffer);
  for (const [index, char] of [..."OPRA"].entries()) view.setUint8(index, char.charCodeAt(0));
  view.setUint8(4, 2);
  view.setUint8(5, 1);
  view.setUint32(24, totalLength, false);
  view.setUint32(28, 0, false);
  view.setUint32(32, 4, false);
  return buffer;
}

describe("OPRA read cap (M9, mirrors apps/go2rtc/pkg/opra/protocol.go MaxRead)", () => {
  it("is 4 MiB on both ends", () => {
    expect(OPRA_MAX_READ).toBe(4 * 1024 * 1024);
  });

  it("accepts a 2 MiB segment that the old 1 MiB cap rejected", () => {
    expect(decodeOperaMediaFrame(frameClaiming(2 * 1024 * 1024)).totalLength).toBe(2 * 1024 * 1024);
    expect(decodeOperaMediaFrame(frameClaiming(4 * 1024 * 1024)).totalLength).toBe(4 * 1024 * 1024);
  });

  it("still refuses anything larger than 4 MiB", () => {
    expect(() => decodeOperaMediaFrame(frameClaiming(4 * 1024 * 1024 + 1))).toThrow(/bounds/);
  });
});
