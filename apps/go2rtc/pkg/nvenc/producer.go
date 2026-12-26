package nvenc

import (
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/h264"
	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/AlexxIT/go2rtc/pkg/h265"
	"github.com/pion/rtp"
)

// Producer wraps an AUSource as a core.Producer, the same AVCC +
// PayloadTypeRAW shape pkg/mpegts.Producer already emits for its own H.265
// stream type (PLAN_GO2RTC.md §4 WP3a table). Unlike pkg/mpegts, this
// package never multiplexes more than one media (nvenc encodes exactly one
// video track), so it does not need pkg/mpegts's ID-based receiver dispatch
// in Start() -- there is only ever one receiver to write to.
//
// The one place this package cannot just copy pkg/mpegts's shape is probe():
// pkg/mpegts reads from a core.ReadBuffer it can rewind to byte zero once
// probing has decided the codec (probe()'s own `defer c.rd.Reset()`), so
// Start() gets to re-read the very same bytes probe() already consumed.
// AUSource.NextAU is pull-once with no rewind -- once probe() has consumed
// an access unit to learn the codec, that AU (and whatever keyframe it
// carried) is gone unless something keeps it. pending is that something:
// Start() replays it before pulling anything further from src.
type Producer struct {
	core.Connection
	src AUSource

	// pending is the access unit probe() consumed while building the codec,
	// held here so Start() can deliver it before pulling any more from src
	// -- see the type's own doc comment for why AUSource cannot just be
	// re-read the way pkg/mpegts's buffered reader can.
	pending *rtp.Packet
}

// ProbeTimeout bounds how long Open waits for the first access unit that
// carries a parameter set (SPS). cam158's natural GOP is 4-6s, which can
// exceed core.ProbeTimeout (5s) on mid-GOP cold starts; 10s covers the full
// GOP with margin while still failing fast on a dead encoder. Exported as a
// var so tests can shorten it without waiting 10 real seconds.
var ProbeTimeout = 10 * time.Second

// Open pulls access units from src until one carries an SPS for src's own
// codec (building the codec/fmtp from it, mirroring pkg/mpegts/producer.go's
// probe() == case StreamTypeH264/StreamTypeH265 branches) or ProbeTimeout
// elapses: Open should not hang forever on a source that never starts
// producing.
func Open(src AUSource) (*Producer, error) {
	prod := &Producer{
		Connection: core.Connection{
			ID:         core.NewID(),
			FormatName: "nvenc",
			// Transport, not src directly, is what core.Connection.Stop
			// (embedded, not overridden here) type-asserts for io.Closer.
			// AUSource itself deliberately has no Close method (see its own
			// doc comment) -- this is how a concrete AUSource that DOES want
			// releasing on Stop still gets it, without forcing Close on
			// every AUSource including this package's own test fakes.
			Transport: src,
		},
		src: src,
	}
	if err := prod.probe(); err != nil {
		return nil, err
	}
	return prod, nil
}

func (c *Producer) probe() error {
	// Reject an unknown codec up front rather than letting the loop below
	// fail to recognise every AU and report a timeout. See AUSource.Codec's
	// doc comment: a timeout says "the source produced nothing", which for a
	// codec mismatch is precisely the wrong thing to go looking at.
	srcCodec := c.src.Codec()
	if srcCodec != CodecH264 && srcCodec != CodecH265 {
		return fmt.Errorf("nvenc: probe: source reports codec %q, want %q or %q", srcCodec, CodecH264, CodecH265)
	}

	timeout := time.Now().Add(ProbeTimeout)

	for {
		if !time.Now().Before(timeout) {
			return errors.New("nvenc: probe: timeout waiting for a parameter-set access unit")
		}

		au, ok, err := c.src.NextAU()
		if err != nil {
			return err
		}
		if !ok {
			continue // AUSource's MEDIA_AGAIN equivalent -- see AUSource.NextAU's doc comment
		}

		avcc := annexb.EncodeToAVCC(au.Data)

		codec, hasSPS := avccToCodec(srcCodec, avcc)
		if !hasSPS {
			// This AU carried no SPS yet (e.g. a source handed to Open
			// mid-GOP, before its own encoder has emitted parameter sets).
			// Keep waiting for the one that does, same reasoning as
			// pkg/mpegts/producer.go's probe() loop waiting for its
			// metadata packet before it can build a Media.
			continue
		}

		c.Medias = append(c.Medias, &core.Media{
			Kind:      core.KindVideo,
			Direction: core.DirectionRecvonly,
			Codecs:    []*core.Codec{codec},
		})

		c.pending = &rtp.Packet{
			Header:  rtp.Header{Timestamp: ptsToRTP(au.PTSMicros)},
			Payload: avcc,
		}
		return nil
	}
}

// avccToCodec builds the core.Codec for one AVCC access unit using srcCodec
// (already validated by probe) to pick the parser. hasSPS is false while the
// AU carries no parameter set yet -- the two packages' helpers are shaped
// identically apart from h265.GetParameterSet also returning a VPS, so this
// is the whole of the codec-specific difference.
func avccToCodec(srcCodec string, avcc []byte) (codec *core.Codec, hasSPS bool) {
	if srcCodec == CodecH264 {
		codec = h264.AVCCToCodec(avcc)
		sps, _ := h264.GetParameterSet(codec.FmtpLine)
		return codec, len(sps) > 0
	}
	codec = h265.AVCCToCodec(avcc)
	_, sps, _ := h265.GetParameterSet(codec.FmtpLine)
	return codec, len(sps) > 0
}

// Start pulls access units from src for as long as it lives, converting each
// to the same AVCC + PayloadTypeRAW shape probe() already built one of. It
// never returns nil -- like pkg/mpegts.Producer.Start, only src running out
// (a non-nil, non-MEDIA_AGAIN error) ends the loop, and that error is
// exactly what streams.Producer.worker (internal/streams/producer.go) reads
// to decide whether to reconnect.
func (c *Producer) Start() error {
	if c.pending != nil {
		c.write(c.pending)
		c.pending = nil
	}

	for {
		au, ok, err := c.src.NextAU()
		if err != nil {
			return err
		}
		if !ok {
			continue
		}

		c.write(&rtp.Packet{
			Header:  rtp.Header{Timestamp: ptsToRTP(au.PTSMicros)},
			Payload: annexb.EncodeToAVCC(au.Data),
		})
	}
}

// write delivers one already-AVCC-encoded packet to whichever receiver this
// Producer currently has. Mirrors pkg/magic/bitstream/producer.go's
// `if len(c.Receivers) > 0` guard: streams.AddConsumer always calls GetTrack
// (registering a receiver) before Producer.Start ever runs
// (internal/streams/add_consumer.go, Step 4 precedes prod.start()), but a
// direct caller of this package's Open/Start (as producer_test.go's
// white-box tests do) may not have -- dropping silently rather than
// panicking on a nil receiver matches every other Producer in this repo.
func (c *Producer) write(pkt *rtp.Packet) {
	if len(c.Receivers) == 0 {
		return
	}
	c.Receivers[0].WriteRTP(pkt)
}

// RequestIDR implements core.KeyframeRequester by forwarding to src. See
// that interface's doc comment (pkg/core/core.go) for the intended caller
// (PLAN_GO2RTC.md WP4's IDR limiter, not yet built) and why this is reached
// via type assertion rather than a core.Producer method.
func (c *Producer) RequestIDR() error {
	return c.src.RequestIDR()
}

// SetBitrate implements core.BitrateSetter by forwarding to src. Same
// pending-WP4-caller note as RequestIDR above.
func (c *Producer) SetBitrate(bps int) error {
	return c.src.SetBitrate(bps)
}

// MarshalJSON adds src's Stats() alongside the embedded core.Connection's
// own fields (id/format_name/medias/receivers/...), matching
// pkg/webrtc.Conn.MarshalJSON's exact shape (conn.go: an anonymous struct
// embedding core.Connection plus one extra named field) rather than
// inventing a different one -- this is the ONLY thing that makes
// RequestIDR/SetBitrate observable from outside the process at all
// (/api/streams), see pkg/nvenc.Stats' own doc comment for why that matters
// now (FORK.md §2's t=7 false-positive: a viewer's picture recovering after
// a forced PLI is equally consistent with the camera's own scheduled IDR,
// so an indirect client-side signal cannot be the only evidence a WP4
// control loop call actually reached this encoder).
func (c *Producer) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		core.Connection
		Stats Stats `json:"stats"`
	}{c.Connection, c.src.Stats()})
}

// ptsToRTP converts an access unit's PTS (microseconds, AccessUnit's own
// unit) to the 90 kHz clock RFC 7798 fixes for H.265 and RFC 6184 fixes for
// H.264 -- one function covers both because the rate is the same, which is
// also why AVCCToCodec on either side reports ClockRate 90000. Same rate
// pkg/mpegts.ClockRate already assumes for these codecs, so no further
// TimestampToRTP-style rescale to receiver.Codec.ClockRate is needed here.
// This is the microsecond-PTS equivalent of core.Now90000's wall-clock
// arithmetic (pkg/core/helpers.go): both reduce to
// "(source ticks) * 90000 / (source ticks per second)", just from a
// different source clock. uint32 wraps the same way real RTP timestamps do;
// that is expected, not a bug.
func ptsToRTP(ptsMicros int64) uint32 {
	return uint32(ptsMicros * 9 / 100)
}
