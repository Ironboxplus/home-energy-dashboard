/**
 * Reads a JPEG's actual decoded pixel dimensions from its SOF (Start Of
 * Frame) segment -- the only place the real width/height live. Agent DVR's
 * `size=WxH` request parameter names the requested BOX (PLAN_GO2RTC.md
 * §7.3.1); this is what proves what the server actually returned. That
 * distinction is exactly what let §7.3.1's measurement catch Agent DVR
 * silently stretching a 16:9 frame into whatever box it was asked for
 * instead of preserving aspect ratio -- a byte-count or SOI-marker check
 * alone cannot tell a correctly-shaped frame from a squashed one.
 *
 * Deliberately not a dependency on a full JPEG-parsing library: the handful
 * of markers this needs to walk past is small and fixed, and pulling in a
 * dependency for a test-only assertion would be a strange trade.
 */

export interface JpegDimensions {
  readonly width: number;
  readonly height: number;
}

// The 13 SOF (Start Of Frame) markers that actually carry dimensions.
// 0xC4 (DHT), 0xC8 (JPG, reserved/unused), and 0xCC (DAC) sit inside this
// numeric range but are not SOF markers and must not be treated as one.
const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

// Markers with no length-prefixed payload to skip over: SOI, EOI, TEM, and
// the eight restart markers.
const STANDALONE_MARKERS = new Set([0xd8, 0xd9, 0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7]);

/**
 * Throws rather than returning a sentinel on anything malformed -- a test
 * asserting on dimensions should fail loudly if the bytes were never a real
 * JPEG in the first place, not silently compare against {width: 0, height: 0}.
 */
export function readJpegDimensions(bytes: Uint8Array): JpegDimensions {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error("not a JPEG: missing SOI marker (0xFFD8) at the start of the buffer");
  }

  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw new Error(`malformed JPEG: expected a 0xFF marker prefix at offset ${offset}, saw 0x${bytes[offset].toString(16)}`);
    }
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      // A run of fill bytes before the real marker byte -- keep scanning.
      offset += 1;
      continue;
    }
    if (STANDALONE_MARKERS.has(marker)) {
      offset += 2;
      continue;
    }
    if (offset + 3 >= bytes.length) break;
    const segmentLength = (bytes[offset + 2] << 8) | bytes[offset + 3]; // includes these 2 length bytes themselves
    if (SOF_MARKERS.has(marker)) {
      if (offset + 8 >= bytes.length) break;
      const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
      const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
      return { width, height };
    }
    offset += 2 + segmentLength;
  }

  throw new Error("no SOF marker found -- not a valid JPEG, or truncated before the frame header");
}
