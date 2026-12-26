// Package audiotranscode is the cgo-free half of PLAN_NATIVE_PLAYBACK.md
// 第一步/1b (live audio: in-process AAC->Opus), following the exact split
// pkg/nvenc/internal/nvenc already established (PLAN_GO2RTC.md WP3a/WP3b):
// the RTP-shaping logic lives here, behind a pull-based Source seam, so it
// gets real unit tests (producer_test.go) on a machine with no cgo C
// toolchain at all; internal/audiotranscode's cgo-only media_cgo.go adapts
// the real libavformat/avcodec/swresample pipeline into a Source and is
// untestable here for the same reason pkg/nvenc's real encoder is.
//
// Unlike pkg/nvenc.Producer, there is no AVCC/NAL repacking to do: an Opus
// RTP payload IS the raw encoded Opus packet (RFC 7587), one packet per
// frame, so this package is a thin, single-track core.Producer -- closer in
// shape to pkg/aac/producer.go than to pkg/nvenc's.
package audiotranscode

import (
	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/opus"
	"github.com/pion/rtp"
)

// Source is the seam: media_cgo.go's real decode/resample/encode pipeline
// implements this by pulling encoded Opus packets off its own internal
// pipe; producer_test.go instead feeds a fake one.
type Source interface {
	// ReadPacket returns one complete, already-encoded Opus packet.
	// Returns an error (any error, io.EOF included) when the source is
	// exhausted or closed -- Start returns that same error to its caller.
	ReadPacket() ([]byte, error)
}

// sourceCloser is an OPTIONAL capability a Source may implement to release
// real resources (internal/audiotranscode's cgo Source holds a libav
// handle) -- checked via type assertion in Stop, the same "optional
// interface" pattern pkg/core.KeyframeRequester/BitrateSetter already
// establish, rather than widening Source itself for every implementation's
// sake (the fake Source in producer_test.go has nothing to close).
type sourceCloser interface {
	Close()
}

// Producer is a core.Producer with exactly one recvonly Opus audio media,
// per PLAN_NATIVE_PLAYBACK.md 第一步/1b: "输出 Opus 48k 单声道".
type Producer struct {
	core.Connection
	src Source
	// timestamp is the RTP clock (48 kHz) of the next packet: the sum of
	// the sample counts already sent. Not the wall clock -- the camera's
	// sound reaches `.11` in bursts, and wall-clock stamps would hand the
	// browser those bursts as-is (the same arrival-time stamping that made
	// Agent DVR's recordings fast-forward, PLAN_NATIVE_PLAYBACK.md).
	timestamp uint32
}

// Open builds a Producer around src. The audio itself is always 48kHz mono --
// the native Opus encoder's own hard requirement (FORK.md §11), not a
// choice this constructor makes. The codec is nevertheless DECLARED as
// OPUS/48000/2: RFC 7587 signals Opus with a channel count of 2 whatever the
// stream carries (mono is a decoder hint, not a different codec), every
// WebRTC peer offers opus/48000/2, and core.Codec.Match compares channel
// counts exactly -- declared as /1 it matched an RTSP consumer (which asks
// for ANY) but never a browser, whose answer then carried the audio line
// `a=inactive` (FORK.md §11, "Opus channels").
func Open(src Source) *Producer {
	codec := &core.Codec{
		Name:        core.CodecOpus,
		ClockRate:   48000,
		Channels:    2,
		PayloadType: core.PayloadTypeRAW,
	}
	medias := []*core.Media{
		{Kind: core.KindAudio, Direction: core.DirectionRecvonly, Codecs: []*core.Codec{codec}},
	}
	return &Producer{
		Connection: core.Connection{
			ID:         core.NewID(),
			FormatName: "audiotranscode",
			Medias:     medias,
		},
		src: src,
	}
}

// Start pulls packets from src until it errors, forwarding each to the
// first (only) Receiver -- same convention pkg/aac/producer.go's Start
// uses (Receivers[0], skip entirely with no error while nothing has
// subscribed yet).
func (p *Producer) Start() error {
	for {
		payload, err := p.src.ReadPacket()
		if err != nil {
			return err
		}
		p.Recv += len(payload)

		timestamp := p.timestamp
		p.timestamp += PacketSamples48k(payload)

		if len(p.Receivers) == 0 {
			continue
		}

		// Version 2 is not optional here: Opus goes to a WebRTC consumer as-is
		// (no repacketiser, unlike H.264/H.265 whose RTPPay builds its own
		// headers), pkg/webrtc.Track only fills in SSRC, payload type and the
		// sequence number, and a packet marshalled with version 0 is dropped by
		// the browser. No Marker: RFC 7587 sets it only on the first packet
		// after a silence gap, and this stream never pauses.
		pkt := &rtp.Packet{
			Header:  rtp.Header{Version: 2, Timestamp: timestamp},
			Payload: payload,
		}
		p.Receivers[0].WriteRTP(pkt)
	}
}

// PacketSamples48k is how much sound one Opus packet holds, in 48 kHz
// samples (Opus's RTP clock, RFC 7587): frame duration from the TOC byte's
// config times the frame count from its code (RFC 6716 §3.1; code 3 keeps
// the count in the next byte). An empty or unreadable packet counts as one
// 20 ms frame, the encoder's configured size, so the clock never stalls.
func PacketSamples48k(payload []byte) uint32 {
	const fallback = 960
	if len(payload) == 0 {
		return fallback
	}
	header := opus.UnmarshalHeader(payload)
	frames := uint32(header.Frames)
	if header.Frames == 0xFF {
		if len(payload) < 2 {
			return fallback
		}
		frames = uint32(payload[1] & 0x3F)
	}
	samples := uint32(header.FrameSize.Microseconds()) * 48 / 1000 * frames
	if samples == 0 {
		return fallback
	}
	return samples
}

// Stop releases src (if it implements sourceCloser) in addition to
// core.Connection's own default Stop -- internal/streams calls Stop on
// every producer it tears down (internal/streams/producer.go), and without
// this the real cgo Source would leak its libav handle every time.
func (p *Producer) Stop() error {
	if closer, ok := p.src.(sourceCloser); ok {
		closer.Close()
	}
	return p.Connection.Stop()
}
