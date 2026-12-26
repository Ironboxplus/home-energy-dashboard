package mkv

import (
	"encoding/binary"
	"fmt"
	"math/bits"
)

// lacing bits inside a SimpleBlock/Block flags byte (mask 0x06).
const (
	lacingNone  = 0x00
	lacingXiph  = 0x02
	lacingFixed = 0x06
	lacingEBML  = 0x04
)

// vintFromBytes reads one EBML vint from the start of b (used for the
// track-number vint at the head of a block, and for EBML-laced frame
// sizes), returning its stripped value and byte length.
func vintFromBytes(b []byte) (value uint64, length int, err error) {
	if len(b) == 0 {
		return 0, 0, errTruncatedBlock
	}
	length = bits.LeadingZeros8(b[0]) + 1
	if length > 8 || length > len(b) {
		return 0, 0, errTruncatedBlock
	}
	mask := byte(0xFF) >> uint(length)
	value = uint64(b[0] & mask)
	for i := 1; i < length; i++ {
		value = value<<8 | uint64(b[i])
	}
	return value, length, nil
}

// signedVintFromBytes reads one EBML "signed" vint (used for EBML lacing's
// per-frame size deltas): the same bit layout as an ordinary vint, but the
// value is offset so the all-zero-data-bits encoding represents 0 rather
// than the smallest representable magnitude.
func signedVintFromBytes(b []byte) (value int64, length int, err error) {
	raw, length, err := vintFromBytes(b)
	if err != nil {
		return 0, 0, err
	}
	bias := int64(1)<<uint(7*length-1) - 1
	return int64(raw) - bias, length, nil
}

// parseBlockPayload delaces one SimpleBlock/Block's raw payload (the bytes
// inside the element, after its own id+size header has already been
// consumed) into individual frames, per the Matroska block structure:
// track-number vint, 2-byte signed relative timecode, 1 flags byte, then
// (if laced) a frame count and per-frame sizes, then the frame bytes
// themselves back to back.
func parseBlockPayload(b []byte) (trackNumber uint64, timecodeDelta int16, keyframe bool, frames [][]byte, err error) {
	trackNumber, n, err := vintFromBytes(b)
	if err != nil {
		return 0, 0, false, nil, err
	}
	b = b[n:]
	if len(b) < 3 {
		return 0, 0, false, nil, errTruncatedBlock
	}
	timecodeDelta = int16(binary.BigEndian.Uint16(b[:2]))
	flags := b[2]
	b = b[3:]
	keyframe = flags&0x80 != 0

	lacing := flags & 0x06
	if lacing == lacingNone {
		return trackNumber, timecodeDelta, keyframe, [][]byte{b}, nil
	}

	if len(b) < 1 {
		return 0, 0, false, nil, errTruncatedBlock
	}
	frameCount := int(b[0]) + 1
	b = b[1:]

	sizes := make([]int, frameCount)
	switch lacing {
	case lacingFixed:
		if frameCount == 0 || len(b)%frameCount != 0 {
			return 0, 0, false, nil, fmt.Errorf("mkv: fixed lacing does not divide evenly")
		}
		each := len(b) / frameCount
		for i := range sizes {
			sizes[i] = each
		}

	case lacingXiph:
		total := 0
		for i := 0; i < frameCount-1; i++ {
			size := 0
			for {
				if len(b) == 0 {
					return 0, 0, false, nil, errTruncatedBlock
				}
				size += int(b[0])
				done := b[0] != 0xFF
				b = b[1:]
				if done {
					break
				}
			}
			sizes[i] = size
			total += size
		}
		sizes[frameCount-1] = len(b) - total

	case lacingEBML:
		v, n, err := vintFromBytes(b)
		if err != nil {
			return 0, 0, false, nil, err
		}
		b = b[n:]
		sizes[0] = int(v)
		total := sizes[0]
		prev := int64(v)
		for i := 1; i < frameCount-1; i++ {
			delta, n, err := signedVintFromBytes(b)
			if err != nil {
				return 0, 0, false, nil, err
			}
			b = b[n:]
			prev += delta
			if prev < 0 {
				return 0, 0, false, nil, fmt.Errorf("mkv: EBML lacing size underflow")
			}
			sizes[i] = int(prev)
			total += sizes[i]
		}
		if frameCount > 1 {
			sizes[frameCount-1] = len(b) - total
		}

	default:
		return 0, 0, false, nil, fmt.Errorf("mkv: unreachable lacing value")
	}

	frames = make([][]byte, frameCount)
	for i, size := range sizes {
		if size < 0 || size > len(b) {
			return 0, 0, false, nil, errTruncatedBlock
		}
		frames[i] = b[:size]
		b = b[size:]
	}
	return trackNumber, timecodeDelta, keyframe, frames, nil
}
