package webrtc

import (
	"errors"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/h264"
	"github.com/AlexxIT/go2rtc/pkg/h265"
	"github.com/AlexxIT/go2rtc/pkg/pcm"
	"github.com/pion/rtp"
)

func (c *Conn) GetMedias() []*core.Media {
	// tracksMu, and snapshotting c.Medias' Codecs slices rather than
	// returning c.Medias' own *core.Media pointers directly: OnTrack
	// (conn.go) writes media.Codecs on those same pointers from pion's own
	// goroutine ("replace the theoretical list of codecs with the actual
	// list of codecs"), concurrently with whichever goroutine is matching a
	// new consumer against this producer (internal/streams/add_consumer.go
	// calls GetMedias then ranges the result into Media.MatchMedia,
	// pkg/core/media.go -- see tracksMu's own doc comment, conn.go, for the
	// general shape of this race). Snapshotting under the lock, then running
	// WithResampling on the snapshot outside it, closes a second version of
	// the same race WithResampling's own append calls have: two concurrent
	// callers here (two viewers joining the same producer at once)
	// previously mutated the SAME shared media.Codecs slice, not just raced
	// OnTrack's write.
	//
	// Deliberately a shallow Media copy plus a copy of the Codecs slice
	// header -- NOT Media.Clone(), which also clones each individual
	// *Codec. GetTrack/AddTrack (producer.go/consumer.go) match existing
	// Receivers/Senders by *Codec pointer identity ("track.Codec == codec"),
	// not value, and the codec this loop's caller eventually passes back
	// into GetTrack has to be the exact same pointer OnTrack itself already
	// used, or GetTrack can't find the receiver OnTrack's own read loop is
	// actually writing packets into and silently creates an orphaned
	// second one instead -- confirmed the hard way: an earlier version of
	// this fix used Media.Clone() here and broke every consumer's own
	// "viewer never received a track" (TestWHEP_ViewerPLI_ReachesControlLoop,
	// TestWHEP_ICERestart_SameTrackKeepsFlowing) for exactly this reason.
	// A snapshot slice with the SAME *Codec pointers avoids the torn-read
	// race on the slice header without touching that identity.
	c.tracksMu.Lock()
	medias := make([]*core.Media, len(c.Medias))
	for i, media := range c.Medias {
		clone := *media
		clone.Codecs = append([]*core.Codec(nil), media.Codecs...)
		medias[i] = &clone
	}
	c.tracksMu.Unlock()

	return WithResampling(medias)
}

func (c *Conn) AddTrack(media *core.Media, codec *core.Codec, track *core.Receiver) error {
	core.Assert(media.Direction == core.DirectionSendonly)

	// tracksMu covers the whole function, symmetric with GetTrack
	// (producer.go) -- see tracksMu's own doc comment (conn.go) for why:
	// OnConnectionStateChange (conn.go) also reads Senders on its own pion
	// goroutine, concurrently with whichever goroutine calls AddTrack for
	// this same Conn, and the scan-then-maybe-append below has the same
	// TOCTOU duplicate-sender risk GetTrack has for receivers.
	c.tracksMu.Lock()
	defer c.tracksMu.Unlock()

	for _, sender := range c.Senders {
		if sender.Codec == codec {
			sender.Bind(track)
			return nil
		}
	}

	switch c.Mode {
	case core.ModePassiveConsumer: // video/audio for browser
	case core.ModeActiveProducer: // go2rtc as WebRTC client (backchannel)
	case core.ModePassiveProducer: // WebRTC/WHIP
	default:
		panic(core.Caller())
	}

	localTrack := c.GetSenderTrack(media.ID)
	if localTrack == nil {
		return errors.New("webrtc: can't get track")
	}

	payloadType := codec.PayloadType

	sender := core.NewSender(media, codec)
	sender.Handler = func(packet *rtp.Packet) {
		c.Send += packet.MarshalSize()
		//important to send with remote PayloadType
		_ = localTrack.WriteRTP(payloadType, packet)
	}

	switch track.Codec.Name {
	case core.CodecH264:
		sender.Handler = h264.RTPPay(1200, sender.Handler)
		if track.Codec.IsRTP() {
			sender.Handler = h264.RTPDepay(track.Codec, sender.Handler)
		} else {
			sender.Handler = h264.RepairAVCC(track.Codec, sender.Handler)
		}

	case core.CodecH265:
		sender.Handler = h265.RTPPay(1200, sender.Handler)
		if track.Codec.IsRTP() {
			sender.Handler = h265.RTPDepay(track.Codec, sender.Handler)
		} else {
			sender.Handler = h265.RepairAVCC(track.Codec, sender.Handler)
		}

	case core.CodecPCMA, core.CodecPCMU, core.CodecPCM, core.CodecPCML:
		// Fix audio quality https://github.com/AlexxIT/WebRTC/issues/500
		// should be before ResampleToG711, because it will be called last
		sender.Handler = pcm.RepackG711(false, sender.Handler)

		if codec.ClockRate == 0 {
			if codec.Name == core.CodecPCM || codec.Name == core.CodecPCML {
				codec.Name = core.CodecPCMA
			}
			codec.ClockRate = 8000
			sender.Handler = pcm.TranscodeHandler(codec, track.Codec, sender.Handler)
		}
	}

	// TODO: rewrite this dirty logic
	// maybe not best solution, but ActiveProducer connected before AddTrack
	if c.Mode != core.ModeActiveProducer {
		sender.Bind(track)
	} else {
		sender.HandleRTP(track)
	}

	c.Senders = append(c.Senders, sender)
	return nil
}
