// Package mkv reads Agent DVR's Matroska recordings (H.265 + AAC): the track table, a
// per-Cluster time index (Cues, or a header-only scan when the file has none), and
// forward packet reading from any indexed Cluster. A truncated tail ends as io.EOF.
package mkv

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"math/bits"
)

// Matroska/EBML element IDs this package understands, as the raw byte
// sequence (length-descriptor bit included -- that is the conventional way
// Matroska element IDs are written and compared, unlike element *sizes*,
// which strip it). Values are from the Matroska/EBML specification and are
// not expected to ever change.
const (
	idEBML         = 0x1A45DFA3
	idSegment      = 0x18538067
	idSeekHead     = 0x114D9B74
	idInfo         = 0x1549A966
	idTimecodeScl  = 0x2AD7B1
	idDuration     = 0x4489
	idTracks       = 0x1654AE6B
	idTrackEntry   = 0xAE
	idTrackNumber  = 0xD7
	idTrackType    = 0x83
	idCodecID      = 0x86
	idCodecPriv    = 0x63A2
	idVideo        = 0xE0
	idPixelWidth   = 0xB0
	idPixelHeight  = 0xBA
	idAudio        = 0xE1
	idSamplingFreq = 0xB5
	idChannels     = 0x9F
	idCluster      = 0x1F43B675
	idTimecode     = 0xE7
	idSimpleBlock  = 0xA3
	idBlockGroup   = 0xA0
	idBlock        = 0xA1
	idCues         = 0x1C53BB6B
	idTags         = 0x1254C367
	idChapters     = 0x1043A770
	idAttachments  = 0x1941A469
	idVoid         = 0xEC
	idCRC32        = 0xBF
)

// TrackType mirrors Matroska's TrackType element values this package cares
// about (there are more in the spec -- subtitle, complex, logo, button,
// control -- none of which a camera recording ever carries here).
type TrackType uint64

const (
	TrackTypeVideo TrackType = 1
	TrackTypeAudio TrackType = 2
)

// CodecID values this package recognizes. Anything else makes Remux fail
// loudly (see the package doc comment).
const (
	CodecIDHEVC = "V_MPEGH/ISO/HEVC"
	CodecIDAAC  = "A_AAC"
)

// TrackInfo is what NewDemuxer/Tracks reports about one Matroska TrackEntry.
type TrackInfo struct {
	Number       uint64
	Type         TrackType
	CodecID      string
	CodecPrivate []byte
	Width        uint64
	Height       uint64
	SampleRate   float64
	Channels     uint64
}

// Packet is one delaced Matroska frame with its raw (arrival-time) timestamp.
type Packet struct {
	TrackNumber uint64
	TimestampMs int64
	Data        []byte
	Keyframe    bool
}

var errInvalidVint = errors.New("mkv: invalid EBML vint")

// countingReader wraps an io.Reader and tracks how many bytes have been
// consumed from it. Matroska containment is entirely size-prefixed (except
// for the one "unknown size" case handled separately in advance()), so a
// byte-budget stack keyed off this counter is enough to walk the whole tree
// without ever needing to seek backward.
type countingReader struct {
	r   io.Reader
	pos int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.pos += int64(n)
	return n, err
}

func (c *countingReader) readFull(n int) ([]byte, error) {
	if n == 0 {
		return nil, nil
	}
	b := make([]byte, n)
	if _, err := io.ReadFull(c, b); err != nil {
		return nil, err
	}
	return b, nil
}

func (c *countingReader) discard(n int64) error {
	if n <= 0 {
		return nil
	}
	written, err := io.CopyN(io.Discard, c, n)
	if err != nil {
		return err
	}
	_ = written
	return nil
}

// readVint reads one EBML variable-length integer. value has the
// length-descriptor bit stripped (the representation used for element
// sizes); raw keeps it (the representation Matroska element IDs use).
// allOnes reports whether every data bit is set, the sentinel EBML uses for
// "unknown size".
func readVint(c *countingReader) (value uint64, raw uint64, length int, allOnes bool, err error) {
	first, err := c.readFull(1)
	if err != nil {
		return 0, 0, 0, false, err
	}
	b0 := first[0]
	if b0 == 0 {
		return 0, 0, 0, false, errInvalidVint
	}
	length = bits.LeadingZeros8(b0) + 1
	raw = uint64(b0)
	mask := byte(0xFF) >> uint(length)
	value = uint64(b0 & mask)
	if length > 1 {
		rest, err := c.readFull(length - 1)
		if err != nil {
			return 0, 0, 0, false, err
		}
		for _, b := range rest {
			raw = raw<<8 | uint64(b)
			value = value<<8 | uint64(b)
		}
	}
	maxVal := uint64(1)<<uint(7*length) - 1
	allOnes = value == maxVal
	return value, raw, length, allOnes, nil
}

// elementHeader is one EBML element's ID + declared size, plus whether that
// size is the "unknown" sentinel (only ever seen here on Segment/Cluster in
// a file still being written).
type elementHeader struct {
	id      uint64
	size    int64
	unknown bool
}

// readElementHeader reads one element ID+size pair. Any error from this
// (including a plain io.EOF between elements, or io.ErrUnexpectedEOF from a
// VINT cut off mid-byte-sequence) is the normal, expected way a truncated
// recording ends -- callers must treat every error from this function as
// "no more data", not surface it as a decode failure.
func readElementHeader(c *countingReader) (elementHeader, error) {
	_, id, _, _, err := readVint(c)
	if err != nil {
		return elementHeader{}, err
	}
	size, _, _, unknown, err := readVint(c)
	if err != nil {
		return elementHeader{}, err
	}
	return elementHeader{id: id, size: int64(size), unknown: unknown}, nil
}

func readUint(c *countingReader, size int64) (uint64, error) {
	if size == 0 {
		return 0, nil
	}
	if size < 0 || size > 8 {
		return 0, fmt.Errorf("mkv: unsupported uint element size %d", size)
	}
	b, err := c.readFull(int(size))
	if err != nil {
		return 0, err
	}
	var v uint64
	for _, x := range b {
		v = v<<8 | uint64(x)
	}
	return v, nil
}

func readFloat(c *countingReader, size int64) (float64, error) {
	b, err := c.readFull(int(size))
	if err != nil {
		return 0, err
	}
	switch len(b) {
	case 4:
		return float64(math.Float32frombits(binary.BigEndian.Uint32(b))), nil
	case 8:
		return math.Float64frombits(binary.BigEndian.Uint64(b)), nil
	default:
		return 0, fmt.Errorf("mkv: unsupported float element size %d", len(b))
	}
}
