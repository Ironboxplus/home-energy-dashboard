package mkv

import (
	"errors"
	"fmt"
	"io"
	"math"
)

// containerEnd is one open container's byte-budget: content up to end
// (absolute position in the underlying countingReader) belongs to it.
// unknown containers (only ever Segment or a live-written Cluster) use
// endUnknown=true and are popped by sibling-ID inference instead (see
// advance's clusterChildIDs check), never by hitting `end`.
type containerEnd struct {
	id         uint64
	end        int64
	endUnknown bool
}

// clusterChildIDs is every element ID that may legally appear directly
// inside a Cluster. advance() uses this to know when an unknown-size
// Cluster (a file still being written never finalizes its size) has ended:
// the moment it reads a sibling ID that is NOT one of these, the Cluster is
// over, whether or not its declared size (there isn't one) said so.
var clusterChildIDs = map[uint64]bool{
	idTimecode:    true,
	idSimpleBlock: true,
	idBlockGroup:  true,
	idCRC32:       true,
	idVoid:        true,
	0xA7:          true, // Position
	0xAB:          true, // PrevSize
	0x5854:        true, // SilentTracks
}

// Demuxer reads one Matroska stream forward-only, in one pass. Build with
// NewDemuxer, call Tracks() once to get the track table, then ReadPacket in
// a loop until io.EOF.
type Demuxer struct {
	r     *countingReader
	stack []containerEnd
	scale uint64 // TimecodeScale, nanoseconds per Matroska tick; default 1_000_000

	tracks     map[uint64]*TrackInfo
	trackOrder []uint64
	tracksSeen bool // true once the first Cluster is reached (Tracks always precedes Clusters)

	curTrack *TrackInfo // TrackEntry currently being parsed, nil otherwise

	clusterTimecode int64
	pending         []Packet

	done bool
}

// NewDemuxer wraps r (positioned at the very start of an EBML stream) for
// reading. It does no I/O itself -- Tracks()/ReadPacket() drive everything,
// so a caller that only wants Tracks() never pays for reading any Cluster.
func NewDemuxer(r io.Reader) *Demuxer {
	return &Demuxer{
		r:      &countingReader{r: r},
		scale:  1_000_000,
		tracks: make(map[uint64]*TrackInfo),
	}
}

// Tracks returns every TrackEntry found before the first Cluster, in file
// order. Safe to call more than once; only pumps the reader until the first
// Cluster boundary is reached, once.
func (d *Demuxer) Tracks() []TrackInfo {
	for !d.tracksSeen && !d.done {
		pkt, err := d.advance()
		if err != nil {
			d.done = true
			break
		}
		if pkt != nil {
			d.pending = append(d.pending, *pkt)
		}
	}
	out := make([]TrackInfo, 0, len(d.trackOrder))
	for _, num := range d.trackOrder {
		out = append(out, *d.tracks[num])
	}
	return out
}

// TimecodeScale returns the Segment's TimecodeScale in nanoseconds per tick
// (Matroska's default, 1_000_000, if the file never declares one).
func (d *Demuxer) TimecodeScale() uint64 { return d.scale }

// ReadPacket returns the next delaced frame in file order, or io.EOF once
// the stream (or a truncated tail) is exhausted. Never returns a non-EOF
// error for a truncated final Cluster -- see the package doc comment.
func (d *Demuxer) ReadPacket() (*Packet, error) {
	// Tracks() must have run at least once so d.tracks is populated before
	// any packet is interpreted; harmless/no-op if already past that point.
	if !d.tracksSeen {
		d.Tracks()
	}
	for {
		if len(d.pending) > 0 {
			p := d.pending[0]
			d.pending = d.pending[1:]
			return &p, nil
		}
		if d.done {
			return nil, io.EOF
		}
		pkt, err := d.advance()
		if err != nil {
			d.done = true
			return nil, io.EOF
		}
		if pkt != nil {
			return pkt, nil
		}
	}
}

// containerIDs is every element this package descends into rather than
// treating as an opaque, skippable leaf.
var containerIDs = map[uint64]bool{
	idSegment:    true,
	idInfo:       true,
	idTracks:     true,
	idTrackEntry: true,
	idVideo:      true,
	idAudio:      true,
	idCluster:    true,
	idBlockGroup: true,
}

// advance reads exactly one step of the flat, stack-based descent: either it
// enters a container (pushes onto d.stack and returns immediately with a nil
// packet, nil error, to let the next call read the container's first
// child), consumes one leaf element (updating track/cluster state, possibly
// appending frames to d.pending), or pops a finished container. It returns
// (nil, io.EOF-class error) the instant the underlying reader cannot produce
// a well-formed next element -- the single place truncation tolerance lives.
func (d *Demuxer) advance() (*Packet, error) {
	// Close any containers whose known byte budget is exhausted.
	for len(d.stack) > 0 && !d.stack[len(d.stack)-1].endUnknown && d.r.pos >= d.stack[len(d.stack)-1].end {
		d.popContainer()
	}

	hdr, err := readElementHeader(d.r)
	if err != nil {
		return nil, err
	}

	// An unknown-size Cluster (never finalized -- the file is still being
	// written) ends the instant a non-Cluster-child sibling shows up,
	// however deep the stack still nominally says we are: pop it (and
	// anything the budget-based loop above hasn't already closed) and
	// handle hdr as this element's real parent's child instead. This never
	// needs to "un-read" any bytes: only the id+size VINTs have been
	// consumed so far, and hdr already holds their decoded value, so
	// reprocessing hdr against the popped stack is exactly correct.
	if top := d.topUnknownCluster(); top >= 0 && !clusterChildIDs[hdr.id] {
		d.stack = d.stack[:top]
	}

	return d.handleElement(hdr)
}

// topUnknownCluster returns the stack index of the innermost open Cluster
// with unknown size, or -1 if none is open.
func (d *Demuxer) topUnknownCluster() int {
	for i := len(d.stack) - 1; i >= 0; i-- {
		if d.stack[i].id == idCluster && d.stack[i].endUnknown {
			return i
		}
		if d.stack[i].id == idCluster {
			return -1 // this cluster has a known size; budget-based popping handles it
		}
	}
	return -1
}

func (d *Demuxer) popContainer() {
	top := d.stack[len(d.stack)-1]
	d.stack = d.stack[:len(d.stack)-1]
	if top.id == idTrackEntry && d.curTrack != nil {
		if d.curTrack.Number != 0 && d.curTrack.CodecID != "" {
			d.tracks[d.curTrack.Number] = d.curTrack
			d.trackOrder = append(d.trackOrder, d.curTrack.Number)
		}
		d.curTrack = nil
	}
}

func (d *Demuxer) handleElement(hdr elementHeader) (*Packet, error) {
	if containerIDs[hdr.id] {
		end := d.r.pos + hdr.size
		if hdr.unknown {
			end = math.MaxInt64
		}
		d.stack = append(d.stack, containerEnd{id: hdr.id, end: end, endUnknown: hdr.unknown})
		if hdr.id == idCluster {
			d.tracksSeen = true
			d.clusterTimecode = 0
		}
		if hdr.id == idTrackEntry {
			d.curTrack = &TrackInfo{}
		}
		return nil, nil
	}

	if hdr.unknown {
		return nil, fmt.Errorf("mkv: unexpected unknown-size leaf element 0x%X", hdr.id)
	}

	switch hdr.id {
	case idTimecodeScl:
		v, err := readUint(d.r, hdr.size)
		if err != nil {
			return nil, err
		}
		d.scale = v
		return nil, nil

	case idTrackNumber:
		v, err := readUint(d.r, hdr.size)
		if err != nil {
			return nil, err
		}
		if d.curTrack != nil {
			d.curTrack.Number = v
		}
		return nil, nil

	case idTrackType:
		v, err := readUint(d.r, hdr.size)
		if err != nil {
			return nil, err
		}
		if d.curTrack != nil {
			d.curTrack.Type = TrackType(v)
		}
		return nil, nil

	case idCodecID:
		b, err := d.r.readFull(int(hdr.size))
		if err != nil {
			return nil, err
		}
		if d.curTrack != nil {
			d.curTrack.CodecID = string(b)
		}
		return nil, nil

	case idCodecPriv:
		b, err := d.r.readFull(int(hdr.size))
		if err != nil {
			return nil, err
		}
		if d.curTrack != nil {
			d.curTrack.CodecPrivate = b
		}
		return nil, nil

	case idPixelWidth:
		v, err := readUint(d.r, hdr.size)
		if err != nil {
			return nil, err
		}
		if d.curTrack != nil {
			d.curTrack.Width = v
		}
		return nil, nil

	case idPixelHeight:
		v, err := readUint(d.r, hdr.size)
		if err != nil {
			return nil, err
		}
		if d.curTrack != nil {
			d.curTrack.Height = v
		}
		return nil, nil

	case idSamplingFreq:
		v, err := readFloat(d.r, hdr.size)
		if err != nil {
			return nil, err
		}
		if d.curTrack != nil {
			d.curTrack.SampleRate = v
		}
		return nil, nil

	case idChannels:
		v, err := readUint(d.r, hdr.size)
		if err != nil {
			return nil, err
		}
		if d.curTrack != nil {
			d.curTrack.Channels = v
		}
		return nil, nil

	case idTimecode:
		v, err := readUint(d.r, hdr.size)
		if err != nil {
			return nil, err
		}
		d.clusterTimecode = int64(v)
		return nil, nil

	case idSimpleBlock, idBlock:
		b, err := d.r.readFull(int(hdr.size))
		if err != nil {
			return nil, err
		}
		return d.emitBlock(b)

	default:
		if err := d.r.discard(hdr.size); err != nil {
			return nil, err
		}
		return nil, nil
	}
}

// emitBlock delaces one SimpleBlock/Block payload and queues every frame
// but the first into d.pending, returning the first directly. Frames from
// an unknown track number are dropped (nothing this package cares about
// uses more than the video+audio tracks Remux picked out via Tracks()).
func (d *Demuxer) emitBlock(raw []byte) (*Packet, error) {
	trackNumber, tcDelta, keyframe, frames, err := parseBlockPayload(raw)
	if err != nil {
		return nil, err
	}
	tsMs := (d.clusterTimecode + int64(tcDelta)) * int64(d.scale) / 1_000_000

	var out []Packet
	for _, f := range frames {
		out = append(out, Packet{TrackNumber: trackNumber, TimestampMs: tsMs, Data: f, Keyframe: keyframe})
	}
	if len(out) == 0 {
		return nil, nil
	}
	first := out[0]
	if len(out) > 1 {
		d.pending = append(d.pending, out[1:]...)
	}
	return &first, nil
}

var errTruncatedBlock = errors.New("mkv: truncated block payload")
