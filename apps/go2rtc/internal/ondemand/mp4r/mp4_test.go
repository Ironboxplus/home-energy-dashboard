package mp4r

import (
	"encoding/binary"
	"io"
	"strings"
	"testing"
)

type guardedReaderAt struct {
	header   []byte
	maxRead  int
	overRead bool
}

func (g *guardedReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if len(p) > g.maxRead {
		g.overRead = true
		return 0, io.EOF
	}
	if off < 0 || off >= int64(len(g.header)) {
		return 0, io.EOF
	}
	n := copy(p, g.header[off:])
	if n < len(p) {
		return n, io.EOF
	}
	return n, nil
}

// Regression test for M4: Open must validate box size against both remaining
// file size and the 64 MiB cap BEFORE allocating make([]byte, n-hdr).
func TestOpenRejectsOversizedOrOutOfBoundsMoovBeforeAllocating(t *testing.T) {
	t.Run("moov declares size past file end", func(t *testing.T) {
		var hdr [16]byte
		binary.BigEndian.PutUint32(hdr[0:4], 1) // 64-bit extended size
		copy(hdr[4:8], "moov")
		binary.BigEndian.PutUint64(hdr[8:16], 1024)

		r := &guardedReaderAt{header: hdr[:], maxRead: 64}
		_, err := Open(r, int64(len(hdr)))
		if err == nil {
			t.Fatal("accepted moov box extending past file size")
		}
		if r.overRead {
			t.Fatal("Open allocated and attempted ReadAt for out-of-bounds moov box")
		}
		if !strings.Contains(err.Error(), "bad box") {
			t.Fatalf("got error %q, want bad box error", err)
		}
	})

	t.Run("moov exceeds 64 MiB cap", func(t *testing.T) {
		const declaredSize = (64 << 20) + 1024
		var hdr [16]byte
		binary.BigEndian.PutUint32(hdr[0:4], 1)
		copy(hdr[4:8], "moov")
		binary.BigEndian.PutUint64(hdr[8:16], declaredSize)

		r := &guardedReaderAt{header: hdr[:], maxRead: 64}
		_, err := Open(r, declaredSize)
		if err == nil {
			t.Fatal("accepted moov box larger than 64 MiB")
		}
		if r.overRead {
			t.Fatal("Open allocated and attempted ReadAt for >64 MiB moov box")
		}
		if !strings.Contains(err.Error(), "too large") {
			t.Fatalf("got error %q, want moov too large error", err)
		}
	})
}
