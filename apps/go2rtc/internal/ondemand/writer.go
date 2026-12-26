package ondemand

import (
	"encoding/base64"
	"encoding/hex"
	"fmt"

	"github.com/AlexxIT/go2rtc/internal/ondemand/mkv"
	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/h264"
	"github.com/AlexxIT/go2rtc/pkg/iso"
	"github.com/AlexxIT/go2rtc/pkg/mp4"
	"github.com/AlexxIT/go2rtc/pkg/opra"
)

const (
	gapMs       = 2000 // a raw timestamp this far off the steady rate re-anchors
	segFrames   = 15   // cut a segment about once a second
	videoTrack  = 1
	audioTrack  = 2
	aacDuration = 1024
)

// clock turns a track's raw (arrival-time) timestamps into a steady rate:
// sample n is anchor + n * step, unless the raw time is more than gapMs away,
// which re-anchors to the raw time. Ticks are the track's own timescale.
type clock struct {
	rate, step int64
	raw0, off  int64 // raw ms and media ticks of the item start
	anchor, n  int64
	started    bool
	last       int64
}

func (c *clock) start(raw0, off int64) { c.raw0, c.off, c.started = raw0, off, false }

func (c *clock) at(rawMs int64) int64 {
	pos := c.off + (rawMs-c.raw0)*c.rate/1000
	expected := c.anchor + c.n*c.step
	if !c.started || abs(pos-expected)*1000/c.rate > gapMs {
		c.anchor, c.n, c.started, expected = pos, 0, true, pos
	}
	c.n++
	c.last = expected
	return expected
}

func abs(v int64) int64 {
	if v < 0 {
		return -v
	}
	return v
}

type part struct {
	index  int
	key    string
	source int64
	min    int64 // first video timestamp (90 kHz) belonging to the item
}

// writer cuts samples into moof+mdat fragments and fragments into segments.
type writer struct {
	sink      Sink
	started   bool
	seq       uint32
	seg       []byte
	frames    int
	parts     []part
	audioNext int64
}

func (w *writer) start(init []byte, mime string) error {
	w.started = true
	return w.sink.Init(mime, init)
}

// video writes one sample: ts is its decode time, cts how far its presentation follows.
func (w *writer) video(ts int64, duration, cts uint32, key bool, data []byte) error {
	if len(w.parts) > 0 && ts+1 >= w.parts[0].min {
		if w.frames > 0 { // a segment of only audio belongs after the part, not before it
			if err := w.flush(); err != nil {
				return err
			}
		}
		p := w.parts[0]
		w.parts = w.parts[1:]
		if err := w.sink.Part(p.index, p.key, (ts+int64(cts))*1000/videoRate, p.source); err != nil {
			return err
		}
	}
	flags := uint32(iso.SampleVideoNonIFrame)
	if key {
		flags = iso.SampleVideoIFrame
	}
	if err := w.add(videoTrack, duration, cts, flags, ts, data); err != nil {
		return err
	}
	if w.frames++; w.frames >= segFrames {
		return w.flush()
	}
	return nil
}

func (w *writer) audio(ts int64, data []byte) error {
	ts = max(ts, w.audioNext) // keep overlapping packets apart at item joins
	w.audioNext = ts + aacDuration
	return w.add(audioTrack, aacDuration, 0, iso.SampleAudio, ts, data)
}

func (w *writer) add(track, duration, cts, flags uint32, dts int64, data []byte) error {
	w.seq++
	mv := iso.NewMovie(1024 + len(data))
	mv.WriteMovieFragment(w.seq, track, duration, uint32(len(data)), flags, uint64(dts), cts)
	mv.WriteData(data)
	frag := mv.Bytes()
	if len(frag) > int(opra.MaxRead) {
		return fmt.Errorf("sample of %d bytes does not fit a segment", len(frag))
	}
	if len(w.seg)+len(frag) > int(opra.MaxRead) {
		if err := w.flush(); err != nil {
			return err
		}
	}
	w.seg = append(w.seg, frag...)
	return nil
}

func (w *writer) flush() error {
	if len(w.seg) == 0 {
		return nil
	}
	seg := w.seg
	w.seg, w.frames = nil, 0
	return w.sink.Segment(seg)
}

func aacCodec(config []byte, rate int64, channels int) *core.Codec {
	return &core.Codec{
		Name: core.CodecAAC, ClockRate: uint32(rate), Channels: uint8(channels),
		FmtpLine: "config=" + hex.EncodeToString(config) + ";", PayloadType: core.PayloadTypeRAW,
	}
}

// hevcInit is the init segment for passing a recording's HEVC (and AAC) through.
func hevcInit(mf *mkv.File, vps, sps, pps []byte) (init []byte, mime string, err error) {
	fmtp := fmt.Sprintf("profile-id=1;sprop-vps=%s;sprop-sps=%s;sprop-pps=%s;",
		base64.StdEncoding.EncodeToString(vps), base64.StdEncoding.EncodeToString(sps), base64.StdEncoding.EncodeToString(pps))
	m := &mp4.Muxer{}
	m.AddTrack(&core.Codec{Name: core.CodecH265, ClockRate: videoRate, FmtpLine: fmtp, PayloadType: core.PayloadTypeRAW})
	codecs, _ := mkv.HEVCCodecString(mf.Video.CodecPrivate)
	if mf.Audio != nil {
		m.AddTrack(aacCodec(mf.Audio.CodecPrivate, int64(mf.Audio.SampleRate), int(mf.Audio.Channels)))
		codecs += "," + mkv.AACCodecString(mf.Audio.CodecPrivate)
	}
	if init, err = m.GetInit(); err == nil {
		err = mkv.AdoptRecordedHEVCConfig(init, mf.Video.CodecPrivate)
	}
	return init, `video/mp4; codecs="` + codecs + `"`, err
}

// h264Init builds the init segment from the encoder's first IDR (AVCC).
func h264Init(avcc []byte, audio *mkv.TrackInfo) (init []byte, mime string, err error) {
	codecs := []*core.Codec{{Name: core.CodecH264, ClockRate: videoRate, FmtpLine: h264.GetFmtpLine(avcc), PayloadType: core.PayloadTypeRAW}}
	if audio != nil {
		codecs = append(codecs, aacCodec(audio.CodecPrivate, int64(audio.SampleRate), int(audio.Channels)))
	}
	m := &mp4.Muxer{}
	for _, c := range codecs {
		m.AddTrack(c)
	}
	init, err = m.GetInit()
	return init, mp4.ContentType(codecs), err
}
