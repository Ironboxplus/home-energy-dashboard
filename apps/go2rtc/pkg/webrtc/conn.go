package webrtc

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/pion/interceptor/pkg/cc"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

type Conn struct {
	core.Connection
	core.Listener

	Mode core.Mode `json:"mode"`

	// RetainOnFailure stops the OnConnectionStateChange handler below from
	// auto-closing this Conn when ICE goes to Disconnected or Failed (Closed
	// still always closes it). Default false preserves every existing
	// caller's behaviour exactly -- WHIP producers and WS/HTTP consumers
	// have no way to recover a dead PeerConnection, so giving up immediately
	// is correct for them.
	//
	// WHEP resources (internal/webrtc/whep.go) are the one caller that sets
	// this true, because they are the one caller that CAN recover: a WHEP
	// PATCH can carry a fresh ice-ufrag/pwd and revive the SAME
	// PeerConnection via SetRemoteDescription, without tearing down and
	// renegotiating tracks from scratch. If this stayed false for WHEP too,
	// the PeerConnection would already be gone by the time a restart PATCH
	// arrived: this callback runs synchronously inside Pion's own
	// connection-state notification (see NewConn below, c.Fire(state) then
	// the switch), so there is no window during which something outside this
	// package could race in and cancel the close -- ICE "restart" would only
	// ever be able to build a brand-new resource, never actually restart the
	// old one. Set once, before the offer/answer exchange; never mutated
	// afterward.
	RetainOnFailure bool

	// OnPLI is called whenever a viewer asks for a keyframe (RTCP PLI or FIR)
	// on any outbound track. Optional; nil means the request is counted and
	// dropped, which is all this package can do on its own -- nothing here
	// knows how to reach an encoder or a camera.
	//
	// Callers that wire this MUST rate-limit: a forced keyframe is expensive,
	// and a buggy or hostile viewer can send PLIs far faster than any encoder
	// can usefully answer them. Prefer SetOnPLI for concurrent-safe wiring.
	OnPLI func()

	onPLI atomic.Pointer[func()]

	pc *webrtc.PeerConnection

	// RTCP feedback received from viewers. Both were structurally always zero
	// before startRTCPReaders existed -- see its doc comment.
	pliRecv  atomic.Uint64
	nackRecv atomic.Uint64
	twccRecv atomic.Uint64
	rembRecv atomic.Uint64

	// bwe is this connection's own send-side estimator, set by
	// (*API).NewServerConn. nil when estimation is disabled or when the
	// PeerConnection was not created through this package's API wrapper.
	bwe cc.BandwidthEstimator

	// pair is the ICE candidate TYPE (host/srflx/prflx/relay) of both halves
	// of the currently selected candidate pair, nil before ICE has selected
	// one yet. This is the structured counterpart of the human-readable
	// string OnSelectedCandidatePairChange below already folds into
	// RemoteAddr -- see Feedback's CandidateTypes doc comment for why a
	// downgrade decision needs a field it can compare, not a substring of a
	// debug string. atomic.Pointer because
	// ICETransport.OnSelectedCandidatePairChange fires on pion's own ICE
	// agent goroutine, concurrently with Feedback() being read from any HTTP
	// handler goroutine (e.g. GET /api/streams) -- same reason
	// pliRecv/nackRecv/twccRecv/rembRecv above are atomics, not plain
	// fields.
	pair atomic.Pointer[CandidateTypes]

	rtcpOnce sync.Once

	// tracksMu guards core.Connection's embedded Receivers and Senders
	// slices (read+append in GetTrack/producer.go and AddTrack/consumer.go,
	// read here and in server.go's GetAnswer) against the same class of
	// race pliRecv/nackRecv/pair above are atomics to avoid: pion calls
	// OnTrack (below) and OnConnectionStateChange (below) on its own
	// goroutines the moment a remote track starts flowing or the
	// PeerConnection reaches Connected, completely independent of whichever
	// goroutine is running SetOffer/GetAnswer/AddConsumer for the same
	// Conn -- normally the net/http goroutine handling a WHEP/WHIP request.
	// Unlike the atomics above, Receivers/Senders need a real mutex, not
	// atomic.Pointer: GetTrack and AddTrack each do a scan-then-maybe-append
	// that must be atomic as a whole, or two concurrent calls for the same
	// codec can each fail to find the other's not-yet-appended entry and
	// create two receivers/senders for one codec, not just race the
	// detector -- a real duplicate-track bug, not only a benign read/write
	// overlap. Confirmed via -race on a real WHEP ICE-restart scenario
	// (PLAN_GO2RTC.md WP5-A, TestWHEP_ICERestart_SameTrackKeepsFlowing):
	// GetTrack's read of Receivers (producer.go) racing its own append, one
	// call from OnTrack's goroutine and one from the net/http goroutine
	// establishing a WHEP consumer on the same producer Conn.
	//
	// Scope is deliberately this package's own Conn, not core.Connection or
	// core.Node: those have their own separate, pre-existing (and
	// separately known-racy, see PLAN_GO2RTC.md WP5's pkg/core finding)
	// synchronization for a different concern -- the Receiver/Sender Node
	// parent/child graph, not the Connection-level slice this field
	// protects. AddTrack calls into that Node-level locking (sender.Bind/
	// HandleRTP) while holding tracksMu, so the nesting is always
	// tracksMu -> Node.mu, never the reverse: nothing under Node.mu calls
	// back into GetTrack/AddTrack, so this one-directional nesting cannot
	// deadlock against it.
	tracksMu sync.Mutex

	offer  string
	closed core.Waiter
}

func NewConn(pc *webrtc.PeerConnection) *Conn {
	c := &Conn{
		Connection: core.Connection{
			ID:         core.NewID(),
			FormatName: "webrtc",
			Transport:  pc,
		},
		pc: pc,
	}

	pc.OnICECandidate(func(candidate *webrtc.ICECandidate) {
		// last candidate will be empty
		if candidate != nil {
			c.Fire(candidate)
		}
	})

	pc.OnDataChannel(func(channel *webrtc.DataChannel) {
		c.Fire(channel)
	})

	pc.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
		if state != webrtc.ICEConnectionStateChecking {
			return
		}
		pc.SCTP().Transport().ICETransport().OnSelectedCandidatePairChange(
			func(pair *webrtc.ICECandidatePair) {
				c.tracksMu.Lock()
				// fix situation when candidate pair changes multiple times
				if i := strings.IndexByte(c.Protocol, '+'); i > 0 {
					c.Protocol = c.Protocol[:i]
				}
				c.Protocol += "+" + pair.Remote.Protocol.String()
				c.RemoteAddr = fmt.Sprintf(
					"%s:%d %s", sanitizeIP6(pair.Remote.Address), pair.Remote.Port, pair.Remote.Typ,
				)
				if pair.Remote.RelatedAddress != "" {
					c.RemoteAddr += fmt.Sprintf(
						" %s:%d", sanitizeIP6(pair.Remote.RelatedAddress), pair.Remote.RelatedPort,
					)
				}
				c.tracksMu.Unlock()
				// Structured mirror of the .Typ values just folded into
				// RemoteAddr above, for Feedback() (PLAN_GO2RTC.md WP2) --
				// see CandidateTypes' own doc comment for why a downgrade
				// decision should read this field instead of parsing
				// RemoteAddr.
				c.pair.Store(&CandidateTypes{
					Local:  pair.Local.Typ.String(),
					Remote: pair.Remote.Typ.String(),
				})
			},
		)
	})

	pc.OnTrack(func(remote *webrtc.TrackRemote, receiver *webrtc.RTPReceiver) {
		media, codec := c.getMediaCodec(remote)
		if media == nil {
			return
		}

		track, err := c.GetTrack(media, codec)
		if err != nil {
			return
		}

		switch c.Mode {
		case core.ModePassiveProducer, core.ModeActiveProducer:
			// replace the theoretical list of codecs with the actual list of
			// codecs -- tracksMu: media is one of c.Medias' own *core.Media
			// pointers (getMediaCodec above finds it there), which GetMedias
			// (consumer.go) reads concurrently from whichever goroutine is
			// matching a new consumer against this producer. See tracksMu's
			// own doc comment (above in this file) and GetMedias' for the
			// full shape of this race.
			c.tracksMu.Lock()
			if len(media.Codecs) > 1 {
				media.Codecs = []*core.Codec{codec}
			}
			c.tracksMu.Unlock()
		}

		if c.Mode == core.ModePassiveProducer && remote.Kind() == webrtc.RTPCodecTypeVideo {
			go func() {
				pkts := []rtcp.Packet{&rtcp.PictureLossIndication{MediaSSRC: uint32(remote.SSRC())}}
				for range time.NewTicker(time.Second * 2).C {
					if err := pc.WriteRTCP(pkts); err != nil {
						return
					}
				}
			}()
		}

		for {
			b := make([]byte, ReceiveMTU)
			n, _, err := remote.Read(b)
			if err != nil {
				return
			}

			c.Recv += n

			packet := &rtp.Packet{}
			if err := packet.Unmarshal(b[:n]); err != nil {
				return
			}

			if len(packet.Payload) == 0 {
				continue
			}

			track.WriteRTP(packet)
		}
	})

	// OK connection:
	// 15:01:46 ICE connection state changed: checking
	// 15:01:46 peer connection state changed: connected
	// 15:01:54 peer connection state changed: disconnected
	// 15:02:20 peer connection state changed: failed
	//
	// Fail connection:
	// 14:53:08 ICE connection state changed: checking
	// 14:53:39 peer connection state changed: failed
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		c.Fire(state)

		switch state {
		case webrtc.PeerConnectionStateConnected:
			c.tracksMu.Lock()
			senders := append([]*core.Sender(nil), c.Senders...)
			c.tracksMu.Unlock()
			for _, sender := range senders {
				sender.Start()
			}
			// Once, not on every transition: a connected -> disconnected ->
			// connected cycle (ICE restart) keeps the same RTPSenders, and a
			// second set of readers would steal packets from the first.
			c.rtcpOnce.Do(c.startRTCPReaders)
		case webrtc.PeerConnectionStateDisconnected, webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			// disconnect event comes earlier, than failed
			// but it comes only for success connections
			//
			// RetainOnFailure's whole point is to skip exactly this call for
			// Disconnected/Failed -- see its own doc comment. Closed still
			// always closes: that state means the PeerConnection is already
			// gone (either pion decided so, or something already called
			// c.Close() itself, which is what produced this very
			// notification), so there is nothing left to retain.
			if !c.RetainOnFailure || state == webrtc.PeerConnectionStateClosed {
				_ = c.Close()
			}
		}
	})

	return c
}

// ReceiverCount returns the number of distinct Receivers this Conn has
// created so far via GetTrack (pkg/core/connection.go) -- one per distinct
// *Codec that has actually been matched against a consumer or observed on
// an inbound track, regardless of how many consumers share it. Exists for
// tests: PLAN_GO2RTC.md WP5 part B's leak coverage
// (internal/webrtc/whep_test.go) needs to observe this count across many
// connect/disconnect rounds without reaching into core.Connection's
// Receivers field directly, which the rest of this package treats as
// guarded by tracksMu (see tracksMu's own doc comment above).
func (c *Conn) ReceiverCount() int {
	c.tracksMu.Lock()
	defer c.tracksMu.Unlock()
	return len(c.Receivers)
}

func (c *Conn) MarshalJSON() ([]byte, error) {
	c.tracksMu.Lock()
	conn := c.Connection
	if len(conn.Receivers) > 0 {
		conn.Receivers = append([]*core.Receiver(nil), conn.Receivers...)
	}
	if len(conn.Senders) > 0 {
		conn.Senders = append([]*core.Sender(nil), conn.Senders...)
	}
	c.tracksMu.Unlock()
	return json.Marshal(struct {
		core.Connection
		Feedback Feedback `json:"feedback"`
	}{conn, c.Feedback()})
}

// DetachTracks closes every Receiver and Sender attached to this Conn without
// blocking on pion's PeerConnection.Close() (which can wait ~7.8s while a dead
// TURN allocation unwinds). Idempotent with core.Connection.Stop().
func (c *Conn) DetachTracks() {
	c.tracksMu.Lock()
	receivers := append([]*core.Receiver(nil), c.Receivers...)
	senders := append([]*core.Sender(nil), c.Senders...)
	c.tracksMu.Unlock()
	for _, receiver := range receivers {
		receiver.Close()
	}
	for _, sender := range senders {
		sender.Close()
	}
}

func (c *Conn) Close() error {
	c.closed.Done(nil)
	return c.pc.Close()
}

func (c *Conn) AddCandidate(candidate string) error {
	// pion uses only candidate value from json/object candidate struct
	return c.pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: candidate})
}

// startRTCPReaders drains the RTCP stream of every outbound sender.
//
// Pion binds each RTPSender's RTCP path as a PULL-based interceptor.RTCPReader
// (webrtc/rtpsender.go, Send -> BindRTCPReader) and never pumps it itself: the
// only readers are RTPSender.Read/ReadRTCP, which the application has to call.
// go2rtc called neither, so every RTCP packet a viewer sent sat unread in the
// SRTP buffer -- including the very feedback go2rtc advertises support for in
// every answer it writes (RegisterDefaultCodecs' videoRTCPFeedback lists
// "nack", "nack pli" and "ccm fir").
//
// That was not cosmetic. RegisterDefaultInterceptors installs pion's NACK
// responder, which buffers outbound packets and retransmits them on request --
// but it only ever sees a NACK if something drains this reader, so
// retransmission was advertised to every viewer and did not exist. Measured
// against the real camera on 2026-09-09, H.265 passthrough: a viewer lost
// packets inside the first 2560x1440 keyframe, sent 59 NACKs and 19 PLIs over
// five seconds, got an answer to none of them, and showed a black rectangle
// until the camera's next natural IDR happened to arrive intact. On a lossier
// link that recovery never comes -- which is what a remote viewer actually saw.
//
// Draining is the entire fix for retransmission: the responder is already
// registered, and go2rtc's outbound packets already traverse the interceptor
// chain (Track.Bind stores context.WriteStream(), pion's
// interceptorToTrackLocalWriter), so its send-side buffer was always being
// filled. Keyframe requests need one more hop, because nothing in this package
// can reach an encoder -- that is what OnPLI is for.
func (c *Conn) startRTCPReaders() {
	for _, sender := range c.pc.GetSenders() {
		go c.readRTCP(sender)
	}
}

// SetOnPLI installs the RTCP PLI/FIR callback safely from any goroutine.
func (c *Conn) SetOnPLI(fn func()) {
	if fn == nil {
		c.onPLI.Store(nil)
		return
	}
	c.onPLI.Store(&fn)
}

func (c *Conn) callOnPLI() {
	if p := c.onPLI.Load(); p != nil && *p != nil {
		(*p)()
		return
	}
	if onPLI := c.OnPLI; onPLI != nil {
		onPLI()
	}
}

func (c *Conn) readRTCP(sender *webrtc.RTPSender) {
	for {
		packets, _, err := sender.ReadRTCP()
		if err != nil {
			// Sender stopped or peer connection closed. Both are ordinary
			// teardown, and neither is recoverable by reading again.
			return
		}

		for _, packet := range packets {
			switch packet.(type) {
			case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
				c.pliRecv.Add(1)
				c.callOnPLI()
			case *rtcp.TransportLayerNack:
				// Counted only. The retransmission itself is pion's NACK
				// responder's job and is already done by the time this
				// returns -- reading is what let it see the request at all.
				c.nackRecv.Add(1)
			case *rtcp.TransportLayerCC:
				// The cc interceptor has already consumed this by the time it
				// reaches us; counting it is how we can tell whether TWCC is
				// actually flowing, which is otherwise invisible.
				c.twccRecv.Add(1)
			case *rtcp.ReceiverEstimatedMaximumBitrate:
				c.rembRecv.Add(1)
			}
		}
	}
}

// Feedback is what viewers have asked of this connection, plus the send-side
// bandwidth estimate. Every counter here was structurally always zero before
// startRTCPReaders existed, so a non-zero reading is also the simplest proof
// that the RTCP path is live.
type Feedback struct {
	// PLI counts keyframe requests: RTCP PLI and FIR together, because
	// nothing downstream treats them differently.
	PLI  uint64 `json:"pli"`
	NACK uint64 `json:"nack"`
	// TWCC and REMB are the two congestion-feedback formats a viewer may send.
	// TWCC is what drives TargetBitrate; REMB is receive-side and vestigial,
	// counted only so "neither arrived" is distinguishable from "the other one
	// arrived".
	TWCC uint64 `json:"twcc"`
	REMB uint64 `json:"remb"`
	// TargetBitrate is the live GCC estimate in bits per second, or 0 when
	// estimation is disabled. Nothing consumes it yet: a passthrough stream
	// carries whatever the camera encoded, so there is no throttle to turn
	// until an in-process encoder exists. It is a measurement, not a control.
	TargetBitrate int `json:"target_bitrate"`
	// CandidateTypes is the ICE candidate type ("host", "srflx", "prflx", or
	// "relay") of both halves of the currently selected pair, or the zero
	// value (both fields "") before ICE has selected one yet.
	//
	// This is what PLAN_GO2RTC.md WP2's downgrade decision needs to answer
	// "are we actually punching through NAT right now, or riding a TURN
	// relay" -- combined with the counters above (nack/pli rate, dropped
	// TWCC) to judge whether the CURRENT path is good enough, not just
	// whether one exists. go2rtc deliberately does not make that judgment
	// itself: only the caller that authenticated the viewer knows whether
	// they manually chose direct-connect (WP2's §0 constraint 4), so go2rtc's
	// job stops at reporting this honestly, the same way the counters above
	// already do.
	CandidateTypes CandidateTypes `json:"candidate_types"`
}

// CandidateTypes names both halves of one ICE candidate pair -- see the
// pair field on Conn (this file) for why it is captured as a *pointer* to
// this struct rather than two separate fields, and Feedback.CandidateTypes'
// own doc comment for what a caller is expected to do with it.
type CandidateTypes struct {
	Local  string `json:"local"`
	Remote string `json:"remote"`
}

func (c *Conn) Feedback() Feedback {
	f := Feedback{
		PLI:  c.pliRecv.Load(),
		NACK: c.nackRecv.Load(),
		TWCC: c.twccRecv.Load(),
		REMB: c.rembRecv.Load(),
	}
	if c.bwe != nil {
		f.TargetBitrate = c.bwe.GetTargetBitrate()
	}
	if p := c.pair.Load(); p != nil {
		f.CandidateTypes = *p
	}
	return f
}

func (c *Conn) GetSenderTrack(mid string) *Track {
	if tr := c.getTranseiver(mid); tr != nil {
		if s := tr.Sender(); s != nil {
			if t, ok := s.Track().(*Track); ok && t != nil {
				return t
			}
		}
	}
	return nil
}

func (c *Conn) getTranseiver(mid string) *webrtc.RTPTransceiver {
	for _, tr := range c.pc.GetTransceivers() {
		if tr.Mid() == mid {
			return tr
		}
	}
	return nil
}

func (c *Conn) getMediaCodec(remote *webrtc.TrackRemote) (*core.Media, *core.Codec) {
	for _, tr := range c.pc.GetTransceivers() {
		// search Transeiver for this TrackRemote
		if tr.Receiver() == nil || tr.Receiver().Track() != remote {
			continue
		}

		// search Media for this MID
		for _, media := range c.Medias {
			if media.ID != tr.Mid() || media.Direction != core.DirectionRecvonly {
				continue
			}

			// search codec for this PayloadType -- tracksMu: pion runs
			// OnTrack (the only caller of this method) on its own goroutine
			// per remote track, so two tracks arriving close together (e.g.
			// audio and video) can call this concurrently. media.Codecs is
			// the same field OnTrack's own caller writes under tracksMu just
			// below; no empirical race caught this specific read, but it is
			// the same field, one line away, so it gets the same lock for
			// the same reason rather than staying the one unguarded access
			// left in this file.
			c.tracksMu.Lock()
			for _, codec := range media.Codecs {
				if codec.PayloadType != uint8(remote.PayloadType()) {
					continue
				}
				c.tracksMu.Unlock()
				return media, codec
			}
			c.tracksMu.Unlock()
		}
	}

	// fix moment when core.ModePassiveProducer or core.ModeActiveProducer
	// sends new codec with new payload type to same media
	// check GetTrack
	panic(core.Caller())

	return nil, nil
}

func sanitizeIP6(host string) string {
	if strings.IndexByte(host, ':') > 0 {
		return "[" + host + "]"
	}
	return host
}
