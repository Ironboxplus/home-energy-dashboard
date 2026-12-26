package mkv

import (
	"bufio"
	"fmt"
	"io"
	"math/bits"
	"sort"
)

const (
	idSeek         = 0x4DBB
	idSeekID       = 0x53AB
	idSeekPosition = 0x53AC
	idCuePoint     = 0xBB
	idCueTime      = 0xB3
	idCueTrackPos  = 0xB7
	idCueTrack     = 0xF7
	idCueCluster   = 0xF1

	maxMetaElementBytes = 16 << 20
)

// Cue is one Cluster: its first timestamp and absolute byte offset.
type Cue struct {
	TimeMs int64
	Offset int64
}

// File is an opened recording: tracks plus the Cluster index.
type File struct {
	r        io.ReaderAt
	size     int64
	scale    uint64
	segStart int64 // first byte inside the Segment; Cue positions are relative to it

	Video, Audio *TrackInfo
	Cues         []Cue
}

// Open reads the track table and builds the Cluster index from Cues, or by
// walking Cluster headers when the file has none (still being written).
func Open(r io.ReaderAt, size int64) (*File, error) {
	f := &File{r: r, size: size}
	dem := NewDemuxer(bufio.NewReaderSize(io.NewSectionReader(r, 0, size), 64<<10))
	tracks := dem.Tracks()
	f.scale = dem.TimecodeScale()
	for i := range tracks {
		t := &tracks[i]
		switch {
		case t.Type == TrackTypeVideo && f.Video == nil && t.CodecID == CodecIDHEVC:
			f.Video = t
		case t.Type == TrackTypeAudio && f.Audio == nil && t.CodecID == CodecIDAAC && t.SampleRate > 0:
			f.Audio = t
		}
	}
	if f.Video == nil {
		return nil, fmt.Errorf("mkv: no %s video track", CodecIDHEVC)
	}

	cuesAt, firstCluster, err := f.topLevel()
	if err != nil {
		return nil, err
	}
	if cuesAt > 0 {
		f.Cues = f.readCues(cuesAt)
	}
	if len(f.Cues) == 0 {
		f.Cues = f.scanClusters(firstCluster)
	}
	if len(f.Cues) == 0 {
		return nil, fmt.Errorf("mkv: no clusters")
	}
	return f, nil
}

// topLevel walks the Segment's children up to the first Cluster and returns the
// absolute offsets of Cues (from SeekHead, 0 if absent) and of that Cluster.
func (f *File) topLevel() (cuesAt, firstCluster int64, err error) {
	c := &countingReader{r: io.NewSectionReader(f.r, 0, f.size)}
	hdr, err := readElementHeader(c)
	if err != nil || hdr.id != idEBML {
		return 0, 0, fmt.Errorf("mkv: not a Matroska file")
	}
	if err := c.discard(hdr.size); err != nil {
		return 0, 0, err
	}
	if hdr, err = readElementHeader(c); err != nil || hdr.id != idSegment {
		return 0, 0, fmt.Errorf("mkv: no Segment")
	}
	dataStart := c.pos
	f.segStart = dataStart
	for {
		start := c.pos
		hdr, err := readElementHeader(c)
		if err != nil {
			return cuesAt, 0, fmt.Errorf("mkv: no Cluster")
		}
		switch hdr.id {
		case idCluster:
			return cuesAt, start, nil
		case idSeekHead:
			if hdr.unknown || hdr.size < 0 || hdr.size > maxMetaElementBytes || hdr.size > f.size-c.pos {
				return 0, 0, fmt.Errorf("mkv: SeekHead size %d out of bounds", hdr.size)
			}
			body, err := c.readFull(int(hdr.size))
			if err != nil {
				return 0, 0, err
			}
			if at := seekPosition(body, idCues); at > 0 {
				cuesAt = dataStart + at
			}
		default:
			if hdr.unknown {
				return cuesAt, 0, fmt.Errorf("mkv: no Cluster")
			}
			if err := c.discard(hdr.size); err != nil {
				return cuesAt, 0, fmt.Errorf("mkv: no Cluster")
			}
		}
	}
}

// children calls fn for each element directly inside b.
func children(b []byte, fn func(id uint64, body []byte)) {
	for len(b) > 0 {
		n := bits.LeadingZeros8(b[0]) + 1
		if b[0] == 0 || n > len(b) {
			return
		}
		var id uint64
		for _, x := range b[:n] {
			id = id<<8 | uint64(x)
		}
		size, m, err := vintFromBytes(b[n:])
		if err != nil || uint64(len(b)-n-m) < size {
			return
		}
		body := b[n+m : n+m+int(size)]
		fn(id, body)
		b = b[n+m+int(size):]
	}
}

func beUint(b []byte) (v uint64) {
	for _, x := range b {
		v = v<<8 | uint64(x)
	}
	return v
}

// seekPosition finds the SeekHead entry for element id, relative to the Segment data.
func seekPosition(seekHead []byte, id uint64) (pos int64) {
	children(seekHead, func(eid uint64, body []byte) {
		if eid != idSeek {
			return
		}
		var sid, spos uint64
		children(body, func(k uint64, v []byte) {
			switch k {
			case idSeekID:
				sid = beUint(v)
			case idSeekPosition:
				spos = beUint(v)
			}
		})
		if sid == id {
			pos = int64(spos)
		}
	})
	return pos
}

func (f *File) readCues(at int64) []Cue {
	if at < 0 || at >= f.size {
		return nil
	}
	c := &countingReader{r: io.NewSectionReader(f.r, at, f.size-at)}
	hdr, err := readElementHeader(c)
	if err != nil || hdr.id != idCues || hdr.unknown {
		return nil
	}
	if hdr.size < 0 || hdr.size > maxMetaElementBytes || hdr.size > (f.size-at)-c.pos {
		return nil
	}
	body, err := c.readFull(int(hdr.size))
	if err != nil {
		return nil
	}
	var cues []Cue
	children(body, func(id uint64, point []byte) {
		if id != idCuePoint {
			return
		}
		var tc, pos uint64
		var track uint64
		children(point, func(k uint64, v []byte) {
			switch k {
			case idCueTime:
				tc = beUint(v)
			case idCueTrackPos:
				children(v, func(k2 uint64, v2 []byte) {
					switch k2 {
					case idCueTrack:
						track = beUint(v2)
					case idCueCluster:
						pos = beUint(v2)
					}
				})
			}
		})
		if track == f.Video.Number {
			cues = append(cues, Cue{TimeMs: int64(tc * f.scale / 1_000_000), Offset: f.segStart + int64(pos)})
		}
	})
	sort.Slice(cues, func(i, j int) bool { return cues[i].Offset < cues[j].Offset })
	return cues
}

// scanClusters lists the Clusters that open with a video keyframe (what Cues
// holds), reading headers only and skipping the contents.
func (f *File) scanClusters(at int64) []Cue {
	var cues []Cue
	for at > 0 && at < f.size {
		c := &countingReader{r: io.NewSectionReader(f.r, at, f.size-at)}
		hdr, err := readElementHeader(c)
		if err != nil {
			break
		}
		headerLen := c.pos
		if hdr.id == idCluster {
			if ms, key := f.clusterStart(c); key {
				cues = append(cues, Cue{TimeMs: ms, Offset: at})
			}
			if hdr.unknown {
				break
			}
		}
		at += headerLen + hdr.size
	}
	return cues
}

// clusterStart returns the time of a Cluster's first video block and whether it is a keyframe.
func (f *File) clusterStart(c *countingReader) (ms int64, key bool) {
	var timecode int64
	for i := 0; i < 32; i++ {
		hdr, err := readElementHeader(c)
		if err != nil || hdr.unknown {
			return 0, false
		}
		switch {
		case hdr.id == idTimecode && hdr.size <= 8:
			b, err := c.readFull(int(hdr.size))
			if err != nil {
				return 0, false
			}
			timecode = int64(beUint(b))
		case hdr.id == idSimpleBlock && hdr.size >= 4:
			head, err := c.readFull(4) // track vint (1 byte), int16 delta, flags
			if err != nil {
				return 0, false
			}
			if uint64(head[0]&0x7F) == f.Video.Number {
				delta := int64(int16(head[1])<<8 | int16(head[2]))
				return (timecode + delta) * int64(f.scale) / 1_000_000, head[3]&0x80 != 0
			}
			if c.discard(hdr.size-4) != nil {
				return 0, false
			}
		default:
			if c.discard(hdr.size) != nil {
				return 0, false
			}
		}
	}
	return 0, false
}

// Find returns the index of the last Cluster starting at or before ms.
func (f *File) Find(ms int64) int {
	i := sort.Search(len(f.Cues), func(i int) bool { return f.Cues[i].TimeMs > ms })
	if i == 0 {
		return 0
	}
	return i - 1
}

// Packets reads forward from Cluster i; the tail of a truncated file ends as io.EOF.
func (f *File) Packets(i int) *Demuxer {
	off := f.Cues[i].Offset
	d := NewDemuxer(bufio.NewReaderSize(io.NewSectionReader(f.r, off, f.size-off), 256<<10))
	d.scale = f.scale
	return d
}
