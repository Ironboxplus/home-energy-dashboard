package ondemand

import (
	"bytes"
	"context"
	"encoding/binary"
	"io"
	"testing"

	"github.com/AlexxIT/go2rtc/pkg/opra"
)

type memFile struct {
	*bytes.Reader
	size uint64
}

func (f *memFile) Close() error { return nil }
func (f *memFile) Size() uint64 { return f.size }

// ebmlElem encodes an EBML element with an explicit ID byte slice and VINT size.
func ebmlElem(id []byte, payload []byte) []byte {
	n := len(payload)
	var size []byte
	switch {
	case n < 0x7F:
		size = []byte{byte(0x80 | n)}
	case n < 0x3FFF:
		size = []byte{byte(0x40 | (n >> 8)), byte(n)}
	default:
		size = []byte{byte(0x20 | (n >> 16)), byte(n >> 8), byte(n)}
	}
	out := make([]byte, 0, len(id)+len(size)+len(payload))
	out = append(out, id...)
	out = append(out, size...)
	out = append(out, payload...)
	return out
}

func minimalHVCC() []byte {
	// 23-byte hvcC header + 3 arrays (VPS=32, SPS=33, PPS=34), 4-byte NAL lengths.
	h := make([]byte, 23)
	h[0] = 1
	h[1] = 1    // profile_idc=1 (Main)
	h[12] = 120 // level_idc
	h[21] = 0xFF
	h[22] = 3
	appendNAL := func(nalType byte, nalu []byte) {
		h = append(h, nalType, 0, 1, byte(len(nalu)>>8), byte(len(nalu)))
		h = append(h, nalu...)
	}
	// Minimal syntactically valid HEVC VPS/SPS/PPS headers (2-byte NAL header + payload).
	appendNAL(32, []byte{0x40, 0x01, 0x0c, 0x01, 0xff, 0xff, 0x01, 0x60, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x78, 0x95, 0x98, 0x09})
	appendNAL(33, []byte{0x42, 0x01, 0x01, 0x01, 0x60, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x78, 0xa0, 0x03, 0xc0, 0x80, 0x10, 0xe5, 0x96, 0x56, 0x69, 0x24, 0xca, 0xe0, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x01, 0xe0, 0x80})
	appendNAL(34, []byte{0x44, 0x01, 0xc1, 0x72, 0xb4, 0x62, 0x40})
	return h
}

func simpleBlock(track byte, delta int16, flags byte, payload []byte) []byte {
	buf := make([]byte, 4+len(payload))
	buf[0] = 0x80 | track
	binary.BigEndian.PutUint16(buf[1:3], uint16(delta))
	buf[3] = flags
	copy(buf[4:], payload)
	return ebmlElem([]byte{0xA3}, buf)
}

func buildMKVWithEmptyPacket() []byte {
	ebmlHeader := ebmlElem([]byte{0x1A, 0x45, 0xDF, 0xA3}, []byte{0x42, 0x86, 0x81, 0x01})
	info := ebmlElem([]byte{0x15, 0x49, 0xA9, 0x66},
		ebmlElem([]byte{0x2A, 0xD7, 0xB1}, []byte{0x0F, 0x42, 0x40}), // 1_000_000 ns
	)
	videoEntry := ebmlElem([]byte{0xAE}, bytes.Join([][]byte{
		ebmlElem([]byte{0xD7}, []byte{1}),
		ebmlElem([]byte{0x83}, []byte{1}),
		ebmlElem([]byte{0x86}, []byte("V_MPEGH/ISO/HEVC")),
		ebmlElem([]byte{0x63, 0xA2}, minimalHVCC()),
	}, nil))
	audioEntry := ebmlElem([]byte{0xAE}, bytes.Join([][]byte{
		ebmlElem([]byte{0xD7}, []byte{2}),
		ebmlElem([]byte{0x83}, []byte{2}),
		ebmlElem([]byte{0x86}, []byte("A_AAC")),
		ebmlElem([]byte{0x63, 0xA2}, []byte{0x14, 0x08}), // AAC-LC 16kHz mono
		ebmlElem([]byte{0xE1}, bytes.Join([][]byte{
			ebmlElem([]byte{0xB5}, []byte{0x40, 0xCF, 0x40, 0x00, 0x00, 0x00, 0x00, 0x00}), // float64 16000.0
			ebmlElem([]byte{0x9F}, []byte{1}),
		}, nil)),
	}, nil))
	tracks := ebmlElem([]byte{0x16, 0x54, 0xAE, 0x6B}, append(videoEntry, audioEntry...))

	// Valid 4-byte-length-prefixed HEVC IDR NALU (type 19 -> header 0x26, 0x01)
	hevcKey := []byte{0x00, 0x00, 0x00, 0x04, 0x26, 0x01, 0xAA, 0xBB}
	clusterBody := bytes.Join([][]byte{
		ebmlElem([]byte{0xE7}, []byte{0}),
		// First block is keyframe so scanClusters indexes this cluster,
		// followed by a 0-byte video packet and a 0-byte audio packet!
		simpleBlock(1, 0, 0x80, hevcKey),
		simpleBlock(1, 66, 0x00, nil), // 0-byte video packet
		simpleBlock(2, 66, 0x80, nil), // 0-byte audio packet
		simpleBlock(1, 133, 0x00, hevcKey),
	}, nil)
	cluster := ebmlElem([]byte{0x1F, 0x43, 0xB6, 0x75}, clusterBody)
	seg := ebmlElem([]byte{0x18, 0x53, 0x80, 0x67}, bytes.Join([][]byte{info, tracks, cluster}, nil))
	return append(ebmlHeader, seg...)
}

// panicOnEmptyEncoder mirrors (*nvenc.Media).SendPacket's &data[0] indexing:
// it panics if fed a 0-byte slice, and emits one minimal Annex-B H.264 IDR AU
// for each non-empty packet.
type panicOnEmptyEncoder struct {
	sent    int
	pending [][]byte
	flushed bool
}

var fakeAnnexBH264IDR = []byte{
	0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1e, 0x9a, 0x74, 0x0b, 0x0f, 0xc8, // SPS
	0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80, // PPS
	0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21, // IDR
}

func (e *panicOnEmptyEncoder) Send(data []byte, pts int64, key bool) (bool, error) {
	// Deliberate &data[0] dereference matching (*nvenc.Media).SendPacket.
	_ = data[0]
	e.sent++
	e.pending = append(e.pending, fakeAnnexBH264IDR)
	return false, nil
}

func (e *panicOnEmptyEncoder) Next() (au []byte, ptsUs int64, key, ok bool, err error) {
	if len(e.pending) == 0 {
		if e.flushed {
			return nil, 0, false, false, io.EOF
		}
		return nil, 0, false, false, nil
	}
	au = e.pending[0]
	e.pending = e.pending[1:]
	return au, int64(e.sent) * 66_666, true, true, nil
}

func (e *panicOnEmptyEncoder) Flush() error {
	e.flushed = true
	return nil
}

func (e *panicOnEmptyEncoder) Close() {}

// Regression test for H1: a 0-byte MKV packet must be skipped before reaching
// Encoder.Send (which in CGo indexes &data[0]) or the fMP4 segment writer.
func TestRunSkipsZeroBytePacketsForEncoder(t *testing.T) {
	raw := buildMKVWithEmptyPacket()
	enc := &panicOnEmptyEncoder{}

	prev := OpenEncoder
	OpenEncoder = func(hvcc []byte, speed int, dropBefore int64) (Encoder, error) {
		return enc, nil
	}
	t.Cleanup(func() { OpenEncoder = prev })

	sink := &collector{}
	req := Request{
		Items: []Item{{
			Key: "rec:empty-pkt",
			Open: func() (File, error) {
				return &memFile{Reader: bytes.NewReader(raw), size: uint64(len(raw))}, nil
			},
		}},
		H264:   true,
		Speed:  1,
		Credit: NewCredit(1 << 40),
	}
	if err := Run(context.Background(), req, sink); err != nil {
		t.Fatalf("Run failed on MKV with 0-byte packet: %v", err)
	}
	if enc.sent != 2 {
		t.Fatalf("encoder saw %d packets, want 2 non-empty video packets", enc.sent)
	}
}

// Regression test for M9: writer must accept a single >1 MiB IDR sample once
// opra.MaxRead is raised to 4 MiB.
func TestWriterAcceptsSampleLargerThanOneMiB(t *testing.T) {
	sink := &collector{}
	w := &writer{sink: sink, started: true}
	big := make([]byte, (1<<20)+64<<10) // 1 MiB + 64 KiB
	if err := w.add(videoTrack, frameTicks, 0, 0, 0, big); err != nil {
		t.Fatalf("writer.add rejected %d-byte sample (opra.MaxRead=%d): %v", len(big), opra.MaxRead, err)
	}
	if err := w.flush(); err != nil {
		t.Fatalf("writer.flush: %v", err)
	}
	if len(sink.Segs) != 1 || len(sink.Segs[0]) <= 1<<20 {
		t.Fatalf("expected 1 segment >1 MiB, got %d segments", len(sink.Segs))
	}
}
