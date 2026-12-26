// Package ondemand plays a list of recordings as one continuous fragmented MP4
// stream (PLAN_ONDEMAND_PLAYBACK.md §3): it reads from the requested time, in
// order, and only as far ahead as the viewer's credit allows.
package ondemand

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"github.com/AlexxIT/go2rtc/internal/ondemand/mkv"
	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/AlexxIT/go2rtc/pkg/h265"
)

var (
	ErrNotFound    = errors.New("not found")
	ErrBusy        = errors.New("busy")
	ErrUnsupported = errors.New("unsupported")
)

const (
	videoRate  = 90000
	frameTicks = videoRate / 15 // recordings are normalised to 15 fps
	maxH264    = 3              // concurrent GPU transcodes
)

var h264Slots = make(chan struct{}, maxH264)

// h264Runs lists the transcodes holding a slot, for the log when a PLAY is turned away.
var h264Runs sync.Map // *run -> time.Time

// Holders describes who holds the GPU slots.
func Holders() string {
	var b strings.Builder
	h264Runs.Range(func(k, v any) bool {
		fmt.Fprintf(&b, " [%s for %v]", k.(*run).req.Items[0].Key, time.Since(v.(time.Time)).Round(time.Millisecond))
		return true
	})
	return b.String()
}

// File is an open recording (scopedfs.File satisfies it).
type File interface {
	io.ReaderAt
	io.Closer
	Size() uint64
}

type Item struct {
	Key  string
	Open func() (File, error)
}

type Request struct {
	Items   []Item
	StartMs int64 // offset into Items[0]
	H264    bool  // transcode on the GPU; otherwise pass the HEVC through
	Speed   int   // 1, 4, 10 or 100; above 1 needs H264 and has no audio
	Credit  *Credit
}

// Sink receives the stream in order. Part is called right before the first
// segment of each item.
type Sink interface {
	Init(mime string, init []byte) error
	Part(index int, key string, mediaStartMs, sourceStartMs int64) error
	Segment(data []byte) error
}

// Encoder is the in-process NVDEC -> scale -> NVENC pipeline fed with packets
// (internal/nvenc registers it). Next reports ok=false when it needs input.
type Encoder interface {
	Send(data []byte, pts int64, key bool) (full bool, err error) // full: Next until !ok, then resend
	Next() (au []byte, ptsUs int64, key, ok bool, err error)
	Flush() error
	Close()
}

var OpenEncoder func(hvcc []byte, speed int, dropBefore int64) (Encoder, error)

// Credit is how far (media ms) the viewer has allowed the stream to run.
type Credit struct {
	mu      sync.Mutex
	until   int64
	changed chan struct{}
	parked  chan struct{}
}

func NewCredit(ms int64) *Credit {
	return &Credit{until: ms, changed: make(chan struct{}), parked: make(chan struct{}, 1)}
}

// Parked receives a value each time the stream stops to wait for more credit.
func (c *Credit) Parked() <-chan struct{} { return c.parked }

func (c *Credit) Grant(ms int64) {
	c.mu.Lock()
	if ms > c.until {
		c.until = ms
		close(c.changed)
		c.changed = make(chan struct{})
	}
	c.mu.Unlock()
}

// wait returns once ms is allowed; onBlock runs first if it has to wait.
func (c *Credit) wait(ctx context.Context, ms int64, onBlock func() error) error {
	blocked := false
	for {
		c.mu.Lock()
		ok, changed := ms <= c.until, c.changed
		c.mu.Unlock()
		if ok {
			return nil
		}
		if !blocked {
			blocked = true
			if err := onBlock(); err != nil {
				return err
			}
			select {
			case c.parked <- struct{}{}:
			default:
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-changed:
		}
	}
}

type run struct {
	ctx   context.Context
	req   Request
	speed int
	w     *writer
	enc   Encoder

	lengthSize int
	audio      *mkv.TrackInfo
	vclock     clock
	aclock     clock
	vOff       int64 // media offset of the next item (90 kHz)
	dropTicks  int64
	base       int64 // h264: timestamp of the first frame kept
	baseSet    bool
	preview    *previewFrame // 100x: hold each picture until the next timestamp is known
}

// Run streams until every item is read, ctx is cancelled or an error occurs.
// It returns ErrBusy at once when the GPU slots are taken.
func Run(ctx context.Context, req Request, sink Sink) error {
	if req.H264 {
		select {
		case h264Slots <- struct{}{}:
			defer func() { <-h264Slots }()
		default:
			return ErrBusy
		}
	}
	r := &run{ctx: ctx, req: req, speed: max(req.Speed, 1), w: &writer{sink: sink}}
	if req.H264 {
		h264Runs.Store(r, time.Now())
		defer h264Runs.Delete(r)
	}
	r.vclock.rate, r.vclock.step = videoRate, frameTicks
	defer func() {
		if r.enc != nil {
			r.enc.Close()
		}
	}()
	for i, item := range req.Items {
		if err := r.item(i, item); err != nil {
			return err
		}
	}
	return r.finish()
}

func (r *run) item(index int, item Item) error {
	f, err := item.Open()
	if err != nil {
		return ErrNotFound
	}
	defer f.Close()
	var head [8]byte
	if _, err := f.ReadAt(head[:], 0); err == nil && string(head[4:8]) == "ftyp" {
		return r.mp4Item(index, item, f)
	}
	mf, err := mkv.Open(f, int64(f.Size()))
	if err != nil {
		return fmt.Errorf("%w: %v", ErrUnsupported, err)
	}
	ci := 0
	if index == 0 {
		ci = mf.Find(r.req.StartMs)
	}
	raw0 := mf.Cues[ci].TimeMs
	source := raw0
	if r.req.H264 && index == 0 && r.req.StartMs > raw0 {
		source = r.req.StartMs
		r.dropTicks = (source - raw0) * videoRate / 1000
	}
	if index == 0 {
		if err := r.open(mf); err != nil {
			return err
		}
	}
	r.vclock.start(raw0, r.vOff)
	if r.audio != nil {
		r.aclock.start(raw0, r.vOff*r.aclock.rate/videoRate)
	}

	d := mf.Packets(ci)
	first := true
	for {
		p, err := d.ReadPacket()
		if err != nil {
			break // io.EOF: the demuxer treats a torn tail as the end
		}
		if len(p.Data) == 0 {
			continue
		}
		switch {
		case p.TrackNumber == mf.Video.Number:
			if r.speed == 100 {
				// Discard before NVDEC, not after decoding all 1500 frames/s.
				// Still clock every packet so file tails and joins retain their duration.
				if !p.Keyframe || p.TimestampMs < source {
					r.vclock.at(p.TimestampMs)
					if err := r.ctx.Err(); err != nil {
						return err
					}
					continue
				}
				if first {
					source = p.TimestampMs
				}
			}
			if err := r.video(index, item.Key, source, p, first); err != nil {
				return err
			}
			if r.enc == nil || r.baseSet {
				first = false
			}
		case r.audio != nil && p.TrackNumber == r.audio.Number && p.TimestampMs >= raw0:
			if err := r.audioPacket(p); err != nil {
				return err
			}
		}
	}
	r.vOff = r.vclock.last + frameTicks
	return nil
}

// open prepares what the whole stream shares: codec setup and, when passing
// the HEVC through, the init segment.
func (r *run) open(mf *mkv.File) error {
	if mf.Audio != nil && r.speed == 1 {
		r.audio = mf.Audio
		r.aclock.rate, r.aclock.step = int64(mf.Audio.SampleRate), 1024
	}
	vps, sps, pps, lengthSize, err := mkv.ParseHVCC(mf.Video.CodecPrivate)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrUnsupported, err)
	}
	r.lengthSize = lengthSize
	if r.req.H264 {
		if OpenEncoder == nil {
			return fmt.Errorf("%w: no GPU encoder in this build", ErrUnsupported)
		}
		r.enc, err = OpenEncoder(mf.Video.CodecPrivate, r.speed, r.dropTicks)
		if err != nil {
			return fmt.Errorf("%w: %v", ErrUnsupported, err)
		}
		return nil
	}
	init, mime, err := hevcInit(mf, vps, sps, pps)
	if err != nil {
		return err
	}
	return r.w.start(init, mime)
}

func (r *run) video(index int, key string, source int64, p *mkv.Packet, first bool) error {
	if len(p.Data) == 0 {
		return nil
	}
	if err := r.ctx.Err(); err != nil {
		return err
	}
	vt := r.vclock.at(p.TimestampMs)
	if r.speed == 100 && !r.baseSet {
		r.base, r.baseSet = vt, true
	}
	if r.enc != nil && !r.baseSet && vt >= r.dropTicks {
		r.base, r.baseSet = vt, true
	}
	if r.enc == nil || r.baseSet {
		if first {
			r.w.parts = append(r.w.parts, part{index: index, key: key, source: source, min: (vt - r.base) / int64(r.speed)})
		}
		ms := (vt - r.base) / int64(r.speed) * 1000 / videoRate
		if err := r.req.Credit.wait(r.ctx, ms, r.w.flush); err != nil {
			return err
		}
	}
	if r.enc == nil {
		data, err := mkv.ToAVCC4(p.Data, r.lengthSize)
		if err != nil {
			return nil // one malformed sample is not worth the stream
		}
		return r.w.video(vt, frameTicks, 0, h265.IsKeyframe(data), data)
	}
	for {
		full, err := r.enc.Send(p.Data, vt, p.Keyframe)
		if err != nil {
			return fmt.Errorf("encode: %w", err)
		}
		if !full {
			return r.drain()
		}
		if err := r.drain(); err != nil {
			return err
		}
	}
}

func (r *run) audioPacket(p *mkv.Packet) error {
	if len(p.Data) == 0 {
		return nil
	}
	at := r.aclock.at(p.TimestampMs)
	if r.enc != nil {
		if !r.baseSet {
			return nil
		}
		at -= r.base * r.aclock.rate / videoRate
	}
	if at < 0 {
		return nil
	}
	return r.w.audio(at, p.Data)
}

func (r *run) drain() error {
	for {
		au, pts, key, ok, err := r.enc.Next()
		if err != nil || !ok {
			return err
		}
		if err := r.emit(au, pts, key); err != nil {
			return err
		}
	}
}

func (r *run) emit(au []byte, ptsUs int64, key bool) error {
	avcc := annexb.EncodeToAVCC(au)
	if !r.w.started {
		if !key {
			return nil
		}
		init, mime, err := h264Init(avcc, r.audio)
		if err != nil {
			return err
		}
		if err := r.w.start(init, mime); err != nil {
			return err
		}
	}
	ticks := (ptsUs*9 + 50) / 100
	if r.speed == 1 {
		ticks -= r.base
	}
	if r.speed == 100 {
		if err := r.flushPreview(max(ticks, 0)); err != nil {
			return err
		}
		r.preview = &previewFrame{ticks: max(ticks, 0), key: key, data: avcc}
		return nil
	}
	return r.w.video(max(ticks, 0), frameTicks, 0, key, avcc)
}

type previewFrame struct {
	ticks int64
	key   bool
	data  []byte
}

// Keyframes have irregular spacing. Fixed 15fps sample durations would leave
// holes in MSE's buffer and stall playback at each hole. Hold the picture until
// the next selected timestamp; include the final file's unselected tail too.
func (r *run) flushPreview(end int64) error {
	if r.preview == nil {
		return nil
	}
	p := r.preview
	r.preview = nil
	duration := max(end-p.ticks, 1)
	if duration > int64(^uint32(0)) {
		return fmt.Errorf("preview frame duration overflow")
	}
	return r.w.video(p.ticks, uint32(duration), 0, p.key, p.data)
}

func (r *run) finish() error {
	if r.enc != nil {
		if err := r.enc.Flush(); err != nil {
			return fmt.Errorf("encode: %w", err)
		}
		for {
			au, pts, key, ok, err := r.enc.Next()
			if err == io.EOF {
				break
			}
			if err != nil {
				return fmt.Errorf("encode: %w", err)
			}
			if ok {
				if err := r.emit(au, pts, key); err != nil {
					return err
				}
			}
		}
	}
	if !r.w.started {
		return fmt.Errorf("%w: nothing to play", ErrUnsupported)
	}
	if r.speed == 100 {
		if err := r.flushPreview((r.vOff - r.base) / 100); err != nil {
			return err
		}
	}
	return r.w.flush()
}
