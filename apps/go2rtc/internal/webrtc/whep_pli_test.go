package webrtc

// whep_pli_test.go pins one thing: a viewer that connects over TRUE WHEP
// (Content-Type: application/sdp, i.e. whep.go's whepCreate) gets its
// PLI/FIR forwarded into the stream's registered control loop, and gets its
// per-viewer limiter state released when it goes away.
//
// This is a regression test for a gap found during WP4 acceptance
// (2026-09-10), not a hypothetical. WP4 wired conn.OnPLI in webrtc.go's two
// exchange styles (asyncHandler's WS path and ExchangeSDP's raw/JSON path)
// but not in whep.go, because whepCreate deliberately does NOT call
// ExchangeSDP -- it runs its own negotiation (see whepCreate's doc comment).
// The result was that every real viewer had conn.OnPLI == nil: PLIs were
// counted by §2's RTCP readers and then dropped, making the entire WP4
// control loop dead code in production while every WP4 test still passed.
//
// "Every real viewer" is not an overstatement. server.go routes every
// `Content-Type: application/sdp` POST to whepCreate (its `mediaType ==
// MimeSDP` branch), and the dashboard posts exactly that for BOTH tiers --
// apps/dashboard/src/features/camera/live-whep-session.ts, used from
// camera-live-preview.tsx for rung 0 (go2rtc passthrough) and rung 1 alike.
// So the untested path was the only one production actually uses.

import (
	"io"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/AlexxIT/go2rtc/internal/nvenc"
	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/webrtc"
	"github.com/pion/rtcp"
	pion "github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

// pliTarget is a real (not mocked-away) implementation of nvenc.Target that
// records what the control loop asked of it. The loop under test is the
// genuine internal/nvenc.Loop with a genuine control.IDRLimiter inside it;
// only the encoder at the far end is stood in for, because a real NVENC
// encoder needs cgo and a GPU (PLAN_GO2RTC.md WP3b).
type pliTarget struct {
	idrCalls     atomic.Int64
	bitrateCalls atomic.Int64
}

func (t *pliTarget) RequestIDR() error { t.idrCalls.Add(1); return nil }

func (t *pliTarget) SetBitrate(int) error { t.bitrateCalls.Add(1); return nil }

// pliTargetProducer is pliTarget wearing a core.Producer, so
// internal/nvenc's FindTarget can DISCOVER it on a stream the way it
// discovers a real pkg/nvenc.Producer in production. The distinction
// matters: nvenc.Register bypasses lazy discovery entirely, and lazy
// discovery is the only path production has (nvencHandle structurally
// cannot call Register -- internal/nvenc/loop.go's lazy-discovery doc
// comment), so a test that registers is not exercising the production
// wiring at all.
type pliTargetProducer struct{ *pliTarget }

func (*pliTargetProducer) GetMedias() []*core.Media { return nil }
func (*pliTargetProducer) GetTrack(*core.Media, *core.Codec) (*core.Receiver, error) {
	return nil, nil
}
func (*pliTargetProducer) Start() error { return nil }
func (*pliTargetProducer) Stop() error  { return nil }

// withBWEEnabledServerAPI points the package-level serverAPI at an API with
// bandwidth estimation ON for the duration of one test. ensureTestWebRTCAPI
// disables BWE for every other test in this package, which is right for them
// and fatal for a bitrate-loop test: with BWE off, Conn.bwe is nil,
// Feedback().TargetBitrate is 0, CollectEstimates skips every consumer, and
// Loop.Tick correctly does nothing -- so the test would pass or fail for
// reasons having nothing to do with the wiring under test.
//
// The ICE filters are deliberately IDENTICAL to ensureTestWebRTCAPI's
// (loopback only). See withUnrestrictedServerCandidates' doc comment for
// what goes wrong when a swapped-in serverAPI gathers a different candidate
// set than the peers already connected through the old one.
func withBWEEnabledServerAPI(t testing.TB) {
	t.Helper()
	ensureTestWebRTCAPI(t) // must run first: seeds testAPIOnce, sets serverAPI once

	restore := serverAPI
	api, err := webrtc.NewServerAPI("", "", &webrtc.Filters{
		Loopback: true,
		IPs:      []string{"127.0.0.1", "::1"},
	}, webrtc.BWE{Initial: 4_000_000})
	if err != nil {
		t.Fatalf("init BWE-enabled test webrtc API: %v", err)
	}
	serverAPI = api
	t.Cleanup(func() { serverAPI = restore })
}

// TestWHEP_ViewerPLI_ReachesControlLoop is the grey-box end-to-end: a real
// WHIP producer, a real WHEP viewer over real HTTP, a real PeerConnection
// pair, and a real rtcp.PictureLossIndication written by the viewer. The
// only test-local part is the encoder target above.
//
// Before whep.go's conn.OnPLI assignment existed this failed at the final
// assertion (idrCalls stayed 0) while connecting and streaming perfectly --
// which is exactly why it was invisible without a test that follows the PLI
// all the way to the encoder rather than stopping at "the viewer connected".
func TestWHEP_ViewerPLI_ReachesControlLoop(t *testing.T) {
	ensureTestWebRTCAPI(t)
	streamName := "whep-pli-loop"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	_, producerTrack := newLoopbackProducer(t, httpServer, streamName)

	// The producer must already be streaming before the viewer negotiates,
	// exactly as a real camera is -- AddConsumer matches the viewer's
	// recvonly offer against a producer track that only exists once RTP has
	// actually flowed. Starting this after the POST (the obvious ordering)
	// makes OnTrack never fire and the test fail for the wrong reason.
	stopFeed := make(chan struct{})
	defer close(stopFeed)
	go func() {
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		sample := media.Sample{
			Data:     []byte{0, 0, 0, 1, 0x65, 0xAA, 0xBB, 0xCC, 0xDD},
			Duration: 20 * time.Millisecond,
		}
		for {
			select {
			case <-stopFeed:
				return
			case <-ticker.C:
				_ = producerTrack.WriteSample(sample)
			}
		}
	}()

	stream := streams.Get(streamName)
	if stream == nil {
		t.Fatalf("stream %q not registered", streamName)
	}

	target := &pliTarget{}
	// startBps/floor/ceiling are ordinary values; this test asserts on the
	// IDR path, not the bitrate path, but NewLoop needs a coherent range.
	loop := nvenc.NewLoop(stream, target, 2_000_000, time.Now(), 500_000, 12_000_000)
	nvenc.Register(stream, loop)
	t.Cleanup(func() { nvenc.Unregister(stream) })

	viewerPC, viewerOffer := newWhepViewer(t)

	trackSSRC := make(chan uint32, 1)
	viewerPC.OnTrack(func(remote *pion.TrackRemote, _ *pion.RTPReceiver) {
		select {
		case trackSSRC <- uint32(remote.SSRC()):
		default:
		}
		// Drain, so the receive path stays alive for the duration.
		go func() {
			buf := make([]byte, 1500)
			for {
				if _, _, err := remote.Read(buf); err != nil {
					return
				}
			}
		}()
	})

	resp := postWhepOffer(t, httpServer, streamName, viewerOffer, "pli-client", 1)
	answer, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read WHEP answer: %v", err)
	}
	if resp.StatusCode != 201 {
		t.Fatalf("WHEP POST status=%d body=%s", resp.StatusCode, answer)
	}
	if err = viewerPC.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeAnswer, SDP: string(answer)}); err != nil {
		t.Fatalf("set WHEP answer: %v", err)
	}

	waitFor(t, 15*time.Second, func() bool {
		return viewerPC.ConnectionState() == pion.PeerConnectionStateConnected
	}, "viewer connected")

	var ssrc uint32
	select {
	case ssrc = <-trackSSRC:
	case <-time.After(15 * time.Second):
		t.Fatal("viewer never received a track")
	}

	// The actual stimulus: the viewer asks for a keyframe, exactly as a
	// browser does after packet loss. Sent repeatedly because a single RTCP
	// datagram may legitimately be lost on the way; the assertion is that
	// AT LEAST ONE reaches the encoder, not that every one does.
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		if target.idrCalls.Load() > 0 {
			break
		}
		_ = viewerPC.WriteRTCP([]rtcp.Packet{
			&rtcp.PictureLossIndication{MediaSSRC: ssrc},
		})
		time.Sleep(100 * time.Millisecond)
	}

	if got := target.idrCalls.Load(); got == 0 {
		t.Fatal("viewer PLI never reached the encoder: conn.OnPLI is not wired on the WHEP path " +
			"(whep.go's whepCreate). This is the production viewer path -- see this file's doc comment.")
	}
}

// TestWHEP_ViewerConnect_DrivesBitrateWithoutAnyPLI is the same grey-box
// shape as the PLI test above, for the OTHER half of the control loop, and
// for a bug of the same family found on 2026-09-10.
//
// The PLI half was wired; the bitrate half was reachable only THROUGH the
// PLI half. lookup() had exactly two callers (HandlePLI, HandleDisconnect),
// lazyLookup is the only thing that builds a Loop in production, and
// `go loop.Run(...)` is started only inside lazyLookup -- so the ticker that
// reads Feedback().TargetBitrate and calls SetBitrate did not begin until a
// viewer asked for a keyframe. A viewer on a healthy link never asks, and
// that viewer's encoder was never steered at all.
//
// This test sends NO RTCP whatsoever. It connects a real WHEP viewer over
// real HTTP to a real PeerConnection with bandwidth estimation genuinely
// enabled, and asserts SetBitrate happens anyway. Before whep.go's
// nvenc.HandleConnect call it hangs until the deadline with bitrateCalls
// stuck at 0 while streaming perfectly -- the same "connects and streams,
// controls nothing" signature as the PLI bug.
func TestWHEP_ViewerConnect_DrivesBitrateWithoutAnyPLI(t *testing.T) {
	withBWEEnabledServerAPI(t)
	streamName := "whep-connect-bitrate-loop"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	_, producerTrack := newLoopbackProducer(t, httpServer, streamName)

	stopFeed := make(chan struct{})
	defer close(stopFeed)
	go func() {
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		sample := media.Sample{
			Data:     []byte{0, 0, 0, 1, 0x65, 0xAA, 0xBB, 0xCC, 0xDD},
			Duration: 20 * time.Millisecond,
		}
		for {
			select {
			case <-stopFeed:
				return
			case <-ticker.C:
				_ = producerTrack.WriteSample(sample)
			}
		}
	}()

	stream := streams.Get(streamName)
	if stream == nil {
		t.Fatalf("stream %q not registered", streamName)
	}

	// Discoverable, NOT registered -- see pliTargetProducer's doc comment.
	target := &pliTargetProducer{pliTarget: &pliTarget{}}
	stream.AddProducer(target)

	nvenc.SetDefaultLoopOptions(&nvenc.LoopOptions{
		FloorBps: 500_000, CeilingBps: 12_000_000, Interval: 50 * time.Millisecond,
	})
	t.Cleanup(func() { nvenc.SetDefaultLoopOptions(nil) })

	// openedAt a minute ago and 1 Mbps apart from the estimator's 4 Mbps
	// initial, so control.BitrateController's own guards (>=3s since the
	// last apply, >15% change) are both satisfied by a real decision rather
	// than by being switched off for the test.
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	nvenc.RecordOpen(target, 1_000_000, time.Now().Add(-time.Minute), stop)
	t.Cleanup(func() { nvenc.ForgetOpen(target) })

	viewerPC, viewerOffer := newWhepViewer(t)
	viewerPC.OnTrack(func(remote *pion.TrackRemote, _ *pion.RTPReceiver) {
		go func() {
			buf := make([]byte, 1500)
			for {
				if _, _, err := remote.Read(buf); err != nil {
					return
				}
			}
		}()
	})

	resp := postWhepOffer(t, httpServer, streamName, viewerOffer, "bitrate-client", 1)
	answer, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read WHEP answer: %v", err)
	}
	if resp.StatusCode != 201 {
		t.Fatalf("WHEP POST status=%d body=%s", resp.StatusCode, answer)
	}
	if err = viewerPC.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeAnswer, SDP: string(answer)}); err != nil {
		t.Fatalf("set WHEP answer: %v", err)
	}

	waitFor(t, 15*time.Second, func() bool {
		return viewerPC.ConnectionState() == pion.PeerConnectionStateConnected
	}, "viewer connected")

	waitFor(t, 15*time.Second, func() bool {
		return target.bitrateCalls.Load() > 0
	}, "SetBitrate reached the encoder with no PLI ever sent -- if this times out, "+
		"the bitrate half of the control loop is still bootstrapped by a PLI (nvenc.HandleConnect not wired)")

	if got := target.idrCalls.Load(); got != 0 {
		t.Fatalf("no PLI was ever sent, so no keyframe should have been requested, got %d -- "+
			"HandleConnect must only ensure the loop exists, not ask for an IDR on every connect", got)
	}
}

// TestWHEP_ViewerDisconnect_RunsClosedBranch covers the other half of the
// wiring -- whepCreate's Closed branch, which calls both RemoveConsumer and
// HandleDisconnect.
//
// Scope, stated honestly: this asserts that the branch RUNS (the consumer is
// gone after the viewer closes), NOT that HandleDisconnect specifically had
// an effect. The effect of skipping HandleDisconnect is a leaked IDRLimiter
// map entry, and a leaked map entry has NO behavioural signature from
// outside: a subsequent viewer gets its own fresh entry either way, so no
// black-box assertion can distinguish the two. control.IDRLimiter exposes no
// size accessor, and adding production API purely so a test can look inside
// would be the wrong trade.
//
// So the real coverage split is: pkg/control's own
// TestIDRLimiter_ForgetReleasesViewerState proves Forget works, loop_test.go
// proves Loop.ForgetViewer calls it, and this test proves the WHEP path
// reaches the branch that calls Loop.ForgetViewer. An earlier draft of this
// test claimed to prove more than that by asking a NEW viewer id for a
// keyframe -- which passes whether or not Forget ever ran, and so proved
// nothing. Recorded here because that failure mode is easy to reintroduce.
func TestWHEP_ViewerDisconnect_RunsClosedBranch(t *testing.T) {
	ensureTestWebRTCAPI(t)
	streamName := "whep-pli-forget"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	newLoopbackProducer(t, httpServer, streamName)

	stream := streams.Get(streamName)
	if stream == nil {
		t.Fatalf("stream %q not registered", streamName)
	}

	target := &pliTarget{}
	loop := nvenc.NewLoop(stream, target, 2_000_000, time.Now(), 500_000, 12_000_000)
	nvenc.Register(stream, loop)
	t.Cleanup(func() { nvenc.Unregister(stream) })

	viewerPC, viewerOffer := newWhepViewer(t)
	resp := postWhepOffer(t, httpServer, streamName, viewerOffer, "forget-client", 1)
	answer, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read WHEP answer: %v", err)
	}
	if resp.StatusCode != 201 {
		t.Fatalf("WHEP POST status=%d body=%s", resp.StatusCode, answer)
	}
	if err = viewerPC.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeAnswer, SDP: string(answer)}); err != nil {
		t.Fatalf("set WHEP answer: %v", err)
	}
	waitFor(t, 15*time.Second, func() bool {
		return viewerPC.ConnectionState() == pion.PeerConnectionStateConnected
	}, "viewer connected")

	waitFor(t, 15*time.Second, func() bool {
		return len(stream.Consumers()) > 0
	}, "the viewer to be registered as a consumer")

	// Closing the viewer drives the server Conn to Closed, which is what
	// whep.go's Listen callback keys off.
	if err = viewerPC.Close(); err != nil {
		t.Fatalf("close viewer: %v", err)
	}

	waitFor(t, 15*time.Second, func() bool {
		return len(stream.Consumers()) == 0
	}, "the Closed branch to run and drop the consumer")

	// Keep the loop referenced so its registration is unmistakably live for
	// the whole test rather than eligible for an unregister-by-accident.
	if loop == nil {
		t.Fatal("loop went nil")
	}
}
