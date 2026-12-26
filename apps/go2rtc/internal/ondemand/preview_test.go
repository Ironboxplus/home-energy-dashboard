package ondemand

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestPreviewIrregularFramesFillBufferAndTail(t *testing.T) {
	c := &collector{}
	r := &run{speed: 100, w: &writer{sink: c, started: true}}
	// Pictures at 0, 80 and 210ms, with a final 310ms tail. The fragment duration
	// must reach the next picture exactly; a fixed 66ms sample leaves buffer holes.
	for _, ticks := range []int64{0, 7200, 18900} {
		if err := r.flushPreview(ticks); err != nil {
			t.Fatal(err)
		}
		r.preview = &previewFrame{ticks: ticks, key: true, data: []byte{1, 2, 3}}
	}
	if err := r.flushPreview(27900); err != nil {
		t.Fatal(err)
	}
	if err := r.w.flush(); err != nil {
		t.Fatal(err)
	}
	var durations []uint32
	for _, seg := range c.Segs {
		for len(seg) > 0 {
			n := int(binary.BigEndian.Uint32(seg[:4]))
			if n < 8 || n > len(seg) {
				t.Fatal("invalid fragment")
			}
			if string(seg[4:8]) == "moof" {
				at := bytes.Index(seg[:n], []byte("tfhd"))
				if at < 0 {
					t.Fatal("no sample header")
				}
				durations = append(durations, binary.BigEndian.Uint32(seg[at+12:at+16]))
			}
			seg = seg[n:]
		}
	}
	want := []uint32{7200, 11700, 9000}
	if len(durations) != len(want) {
		t.Fatalf("durations %v", durations)
	}
	for i, d := range durations {
		if d != want[i] {
			t.Fatalf("durations %v", durations)
		}
	}
}
