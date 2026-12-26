import { describe, expect, it } from "vitest";
import { readJpegDimensions } from "./jpeg-dimensions";

/**
 * Builds a real, minimal, spec-valid JPEG byte sequence (SOI, APP0/JFIF,
 * SOF0, EOI) with the given dimensions baked into the SOF0 segment -- not a
 * fixture file, so the exact bytes under test are visible right next to the
 * assertions that depend on them.
 */
function buildJpeg(width: number, height: number): Uint8Array {
  return Uint8Array.from([
    // SOI
    0xff, 0xd8,
    // APP0 (JFIF), length 0x0010 = 16 (2 length bytes + 14 payload bytes)
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00, // "JFIF\0"
    0x01, 0x01, // version 1.1
    0x00, // units: none
    0x00, 0x01, // x density
    0x00, 0x01, // y density
    0x00, // thumbnail width
    0x00, // thumbnail height
    // SOF0 (baseline DCT), length 0x0011 = 17 (2 length bytes + 15 payload bytes)
    0xff, 0xc0, 0x00, 0x11,
    0x08, // precision
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, // 3 components (YCbCr)
    0x01, 0x22, 0x00,
    0x02, 0x11, 0x01,
    0x03, 0x11, 0x01,
    // EOI
    0xff, 0xd9,
  ]);
}

describe("readJpegDimensions", () => {
  it("reads width and height out of a real SOF0 segment", () => {
    expect(readJpegDimensions(buildJpeg(1280, 720))).toEqual({ width: 1280, height: 720 });
  });

  it("distinguishes the requested-box case from the source's native size -- the exact defect PLAN_GO2RTC.md §7.3.1 found", () => {
    // Agent DVR's own measured behaviour: `size=3840x2160` came back as
    // 3000x2160 (the per-side cap), not 3000x1688 (what preserving aspect
    // ratio would give). A byte-count-only assertion cannot tell these
    // apart; this can.
    expect(readJpegDimensions(buildJpeg(3000, 2160))).toEqual({ width: 3000, height: 2160 });
    expect(readJpegDimensions(buildJpeg(3000, 2160))).not.toEqual({ width: 3000, height: 1688 });
  });

  it("finds the SOF segment past an arbitrarily large preceding APP0 payload", () => {
    const padding = new Uint8Array(500).fill(0);
    const withPadding = Uint8Array.from([
      0xff, 0xd8,
      0xff, 0xe0, (502 >> 8) & 0xff, 502 & 0xff, // APP0, length 502 = 2 + 500 padding bytes
      ...padding,
      0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xd0, 0x05, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
      0xff, 0xd9,
    ]);
    expect(readJpegDimensions(withPadding)).toEqual({ width: 1280, height: 720 });
  });

  it("throws on a buffer with no SOI marker", () => {
    expect(() => readJpegDimensions(Uint8Array.from([0x00, 0x01, 0x02, 0x03]))).toThrow(/missing SOI marker/);
  });

  it("throws on a buffer with SOI and EOI but no SOF segment", () => {
    expect(() => readJpegDimensions(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]))).toThrow(/no SOF marker found/);
  });

  it("throws on a marker stream that loses sync (no 0xFF prefix where one is expected)", () => {
    expect(() => readJpegDimensions(Uint8Array.from([0xff, 0xd8, 0x00, 0x01, 0x02, 0x03]))).toThrow(/malformed JPEG/);
  });
});
