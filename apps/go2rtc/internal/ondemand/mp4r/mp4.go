// Package mp4r reads the sample tables of an MP4 (H.264 + AAC, moov up front)
// so a stream can start at any keyframe without reading the file before it.
package mp4r

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"sort"
)

type Sample struct {
	Off      int64
	Size     uint32
	Dts, Cts int64 // track timescale ticks
	Key      bool
}

type Track struct {
	Timescale  int64
	Samples    []Sample
	Config     []byte // avcC (video) or AudioSpecificConfig (audio)
	SampleRate int64
	Channels   int
	Skip       int64 // edit list: presentation time 0 is this many ticks into the media
}

type File struct {
	r            io.ReaderAt
	Video, Audio *Track
}

const maxMoovBytes = 64 << 20

// Open parses the moov box. Only avc1 video and mp4a audio are kept.
func Open(r io.ReaderAt, size int64) (*File, error) {
	var moov []byte
	for off := int64(0); off+8 <= size; {
		var h [16]byte
		if _, err := r.ReadAt(h[:8], off); err != nil {
			return nil, err
		}
		n, hdr := int64(binary.BigEndian.Uint32(h[:])), int64(8)
		if n == 1 {
			if _, err := r.ReadAt(h[8:], off+8); err != nil {
				return nil, err
			}
			u := binary.BigEndian.Uint64(h[8:])
			if u > uint64(size-off) {
				return nil, errors.New("mp4: bad box")
			}
			n, hdr = int64(u), 16
		} else if n == 0 {
			n = size - off
		}
		if n < hdr || n > size-off {
			return nil, errors.New("mp4: bad box")
		}
		if string(h[4:8]) == "moov" {
			if n-hdr > maxMoovBytes {
				return nil, errors.New("mp4: moov too large")
			}
			moov = make([]byte, n-hdr)
			if _, err := r.ReadAt(moov, off+hdr); err != nil {
				return nil, err
			}
			break
		}
		off += n
	}
	if moov == nil {
		return nil, errors.New("mp4: no moov")
	}
	f := &File{r: r}
	var err error
	boxes(moov, func(typ string, body []byte) {
		if typ != "trak" || err != nil {
			return
		}
		var kind string
		var t *Track
		kind, t, err = parseTrack(body)
		switch {
		case kind == "vide" && t != nil && f.Video == nil:
			f.Video = t
		case kind == "soun" && t != nil && f.Audio == nil:
			f.Audio = t
		}
	})
	if err != nil {
		return nil, err
	}
	if f.Video == nil || len(f.Video.Samples) == 0 {
		return nil, errors.New("mp4: no avc1 video")
	}
	return f, nil
}

// Find returns the keyframe sample to start from for a source time.
func (t *Track) Find(ms int64) int {
	target := ms*t.Timescale/1000 + t.Skip
	best := 0
	for i, s := range t.Samples {
		if s.Key {
			if s.Dts+s.Cts > target {
				break
			}
			best = i
		}
	}
	return best
}

// SourceMs is a sample's presentation time (edit list applied), in ms.
func (t *Track) SourceMs(s Sample) int64 { return max(s.Dts+s.Cts-t.Skip, 0) * 1000 / t.Timescale }

// Bytes reads one sample's bytes.
func (f *File) Bytes(t *Track, i int) ([]byte, error) {
	s := t.Samples[i]
	b := make([]byte, s.Size)
	if _, err := f.r.ReadAt(b, s.Off); err != nil && !(err == io.EOF && len(b) > 0) {
		return nil, err
	}
	return b, nil
}

func boxes(b []byte, fn func(typ string, body []byte)) {
	for len(b) >= 8 {
		size, hdr := int(binary.BigEndian.Uint32(b)), 8
		if size == 1 && len(b) >= 16 {
			size, hdr = int(binary.BigEndian.Uint64(b[8:])), 16
		} else if size == 0 {
			size = len(b)
		}
		if size < hdr || size > len(b) {
			return
		}
		fn(string(b[4:8]), b[hdr:size])
		b = b[size:]
	}
}

func find(b []byte, path ...string) (found []byte) {
	if len(path) == 0 {
		return b
	}
	boxes(b, func(typ string, body []byte) {
		if found == nil && typ == path[0] {
			found = find(body, path[1:]...)
		}
	})
	return found
}

func u32(b []byte, i int) int64 { return int64(binary.BigEndian.Uint32(b[i:])) }

func parseTrack(trak []byte) (kind string, t *Track, err error) {
	mdia := find(trak, "mdia")
	hdlr, mdhd, stbl := find(mdia, "hdlr"), find(mdia, "mdhd"), find(mdia, "minf", "stbl")
	if len(hdlr) < 12 || len(mdhd) < 24 || stbl == nil {
		return "", nil, nil
	}
	kind = string(hdlr[8:12])
	if kind != "vide" && kind != "soun" {
		return kind, nil, nil
	}
	t = &Track{}
	if mdhd[0] == 1 {
		t.Timescale = u32(mdhd, 20)
	} else {
		t.Timescale = u32(mdhd, 12)
	}
	if elst := find(trak, "edts", "elst"); len(elst) >= 20 && elst[0] == 0 && u32(elst, 4) > 0 {
		for i := 0; i < int(u32(elst, 4)) && 8+12*i+12 <= len(elst); i++ {
			if mt := int32(binary.BigEndian.Uint32(elst[8+12*i+4:])); mt >= 0 {
				t.Skip = int64(mt)
				break
			}
		}
	}
	if err := parseSampleEntry(kind, find(stbl, "stsd"), t); err != nil {
		return kind, nil, err
	}
	if t.Config == nil {
		return kind, nil, nil // not avc1 / mp4a: ignore the track
	}
	return kind, t, buildSamples(stbl, t)
}

func parseSampleEntry(kind string, stsd []byte, t *Track) error {
	if len(stsd) < 16 {
		return nil
	}
	entry := stsd[8:]
	typ, body := string(entry[4:8]), entry[8:]
	switch {
	case kind == "vide" && typ == "avc1" && len(body) > 78:
		t.Config = find(body[78:], "avcC")
	case kind == "soun" && typ == "mp4a" && len(body) > 28:
		t.Channels = int(binary.BigEndian.Uint16(body[16:]))
		t.SampleRate = int64(binary.BigEndian.Uint16(body[24:]))
		t.Config = audioConfig(find(body[28:], "esds"))
	}
	return nil
}

// audioConfig walks esds descriptors down to the AudioSpecificConfig.
func audioConfig(esds []byte) []byte {
	if len(esds) < 5 {
		return nil
	}
	b := esds[4:]
	for len(b) >= 2 {
		tag, n, i := b[0], 0, 1
		for ; i < len(b) && i < 5; i++ {
			n = n<<7 | int(b[i]&0x7F)
			if b[i]&0x80 == 0 {
				i++
				break
			}
		}
		b = b[i:]
		switch tag {
		case 0x03:
			if len(b) < 3 {
				return nil
			}
			b = b[3:]
		case 0x04:
			if len(b) < 13 {
				return nil
			}
			b = b[13:]
		case 0x05:
			if n > len(b) {
				return nil
			}
			return b[:n]
		default:
			if n > len(b) {
				return nil
			}
			b = b[n:]
		}
	}
	return nil
}

func buildSamples(stbl []byte, t *Track) error {
	stts, ctts, stsc, stsz, stss := find(stbl, "stts"), find(stbl, "ctts"), find(stbl, "stsc"), find(stbl, "stsz"), find(stbl, "stss")
	stco, wide := find(stbl, "stco"), false
	if stco == nil {
		stco, wide = find(stbl, "co64"), true
	}
	if len(stsz) < 12 || len(stsc) < 8 || len(stco) < 8 || len(stts) < 8 {
		return errors.New("mp4: incomplete sample table")
	}
	n := int(u32(stsz, 8))
	if len(stsz) < 12+4*n && u32(stsz, 4) == 0 {
		return errors.New("mp4: short stsz")
	}
	t.Samples = make([]Sample, n)
	for i := range t.Samples {
		if size := u32(stsz, 4); size != 0 {
			t.Samples[i].Size = uint32(size)
		} else {
			t.Samples[i].Size = uint32(u32(stsz, 12+4*i))
		}
	}
	i, dts := 0, int64(0)
	for e := 0; e < int(u32(stts, 4)) && 8+8*e+8 <= len(stts); e++ {
		for c := u32(stts, 8+8*e); c > 0 && i < n; c-- {
			t.Samples[i].Dts = dts
			dts += u32(stts, 12+8*e)
			i++
		}
	}
	i = 0
	for e := 0; ctts != nil && e < int(u32(ctts, 4)) && 8+8*e+8 <= len(ctts); e++ {
		for c := u32(ctts, 8+8*e); c > 0 && i < n; c-- {
			t.Samples[i].Cts = int64(int32(binary.BigEndian.Uint32(ctts[12+8*e:])))
			i++
		}
	}
	chunks := int(u32(stco, 4))
	i = 0
	for e := 0; e < int(u32(stsc, 4)) && 8+12*e+12 <= len(stsc); e++ {
		first, per := int(u32(stsc, 8+12*e)), int(u32(stsc, 12+12*e))
		last := chunks
		if 8+12*(e+1)+4 <= len(stsc) {
			last = int(u32(stsc, 8+12*(e+1))) - 1
		}
		for c := first; c <= last && c <= chunks; c++ {
			var off int64
			if wide {
				off = int64(binary.BigEndian.Uint64(stco[8+8*(c-1):]))
			} else {
				off = u32(stco, 8+4*(c-1))
			}
			for s := 0; s < per && i < n; s++ {
				t.Samples[i].Off = off
				off += int64(t.Samples[i].Size)
				i++
			}
		}
	}
	if i != n {
		return fmt.Errorf("mp4: sample table covers %d of %d samples", i, n)
	}
	if stss == nil {
		for i := range t.Samples {
			t.Samples[i].Key = true
		}
		return nil
	}
	keys := make([]int, 0, u32(stss, 4))
	for e := 0; e < int(u32(stss, 4)) && 8+4*e+4 <= len(stss); e++ {
		keys = append(keys, int(u32(stss, 8+4*e)))
	}
	sort.Ints(keys)
	for _, k := range keys {
		if k >= 1 && k <= n {
			t.Samples[k-1].Key = true
		}
	}
	return nil
}
