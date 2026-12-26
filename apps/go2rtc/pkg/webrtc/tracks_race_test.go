package webrtc

// tracks_race_test.go is PLAN_GO2RTC.md WP5-A's regression test for the
// Conn.GetTrack/AddTrack data race on Receivers/Senders (tracksMu, conn.go):
// pion's own OnTrack callback and OnConnectionStateChange both run on their
// own goroutines, completely independent of whichever goroutine is handling
// a WHEP/WHIP request for the same Conn, and the pre-fix code raced a bare
// `for range c.Receivers` / `for range c.Senders` against an unguarded
// append with no lock at all. Confirmed via -race on .88 against a real
// WHEP ICE-restart scenario (TestWHEP_ICERestart_SameTrackKeepsFlowing,
// internal/webrtc/whep_test.go); these tests reproduce the same shape at
// the pkg/webrtc level directly, without the full WHEP/HTTP harness, so the
// fix is pinned down at its actual source too.
//
// TOCTOU, not just -race: with no lock, two goroutines that both call
// GetTrack (or AddTrack) for the SAME codec at the same moment can each
// fail to see the other's not-yet-appended entry and each create their
// own -- a real duplicate-track bug, not just a race-detector finding. That
// invariant ("exactly one receiver/sender per codec, same pointer to every
// concurrent caller") is checkable without -race too, so these tests run
// and assert on every platform including this one; -race verification
// itself still needs .88 (PLAN_GO2RTC.md §5.2/WP0 -- no MinGW-ABI C
// compiler on this machine).

import (
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

func newTestProducerConn(t *testing.T) *Conn {
	t.Helper()

	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	require.NoError(t, err)
	t.Cleanup(func() { _ = pc.Close() })

	c := NewConn(pc)
	c.Mode = core.ModePassiveProducer
	return c
}

func TestGetTrack_ConcurrentSameCodec_ReturnsOneReceiver(t *testing.T) {
	c := newTestProducerConn(t)

	media := &core.Media{Kind: core.KindVideo, Direction: core.DirectionRecvonly}
	codec := &core.Codec{Name: core.CodecH264, ClockRate: 90000}

	const goroutines = 64
	var wg sync.WaitGroup
	receivers := make([]*core.Receiver, goroutines)
	errs := make([]error, goroutines)

	wg.Add(goroutines)
	for i := 0; i < goroutines; i++ {
		go func(i int) {
			defer wg.Done()
			receivers[i], errs[i] = c.GetTrack(media, codec)
		}(i)
	}
	wg.Wait()

	for i, err := range errs {
		require.NoError(t, err, "goroutine %d", i)
	}
	for i, r := range receivers {
		require.NotNil(t, r, "goroutine %d", i)
		require.Same(t, receivers[0], r, "goroutine %d got a different *core.Receiver than goroutine 0 -- GetTrack created a duplicate", i)
	}
	require.Len(t, c.Receivers, 1, "GetTrack should have created exactly one receiver for one codec, no matter how many concurrent callers")
}

func TestGetTrack_ConcurrentDifferentCodecs_NoLostAppends(t *testing.T) {
	c := newTestProducerConn(t)
	media := &core.Media{Kind: core.KindVideo, Direction: core.DirectionRecvonly}

	const goroutines = 64
	codecs := make([]*core.Codec, goroutines)
	for i := range codecs {
		// Distinct pointers on purpose -- GetTrack matches by pointer
		// identity (`track.Codec == codec`), not by value, so each of
		// these must land its own receiver.
		codecs[i] = &core.Codec{Name: core.CodecH264, ClockRate: 90000}
	}

	var wg sync.WaitGroup
	errs := make([]error, goroutines)
	wg.Add(goroutines)
	for i := 0; i < goroutines; i++ {
		go func(i int) {
			defer wg.Done()
			_, errs[i] = c.GetTrack(media, codecs[i])
		}(i)
	}
	wg.Wait()

	for i, err := range errs {
		require.NoError(t, err, "goroutine %d", i)
	}
	require.Len(t, c.Receivers, goroutines, "concurrent GetTrack calls for distinct codecs must not lose any appends to a racing sibling")
}

// newTestConsumerConn sets up a Conn with one already-negotiated sendonly
// transceiver (via CreateOffer, the same call TestClient in client_test.go
// already uses successfully without a remote answer -- AddTrack/
// GetSenderTrack only need c.pc.GetTransceivers() state, which
// CreateOffer's own SetLocalDescription call already finalizes, including
// Mid()).
func newTestConsumerConn(t *testing.T) (*Conn, *core.Media) {
	t.Helper()

	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	require.NoError(t, err)
	t.Cleanup(func() { _ = pc.Close() })

	c := NewConn(pc)
	c.Mode = core.ModePassiveConsumer

	_, err = c.CreateOffer([]*core.Media{{Kind: core.KindVideo, Direction: core.DirectionSendonly}})
	require.NoError(t, err)

	transceivers := pc.GetTransceivers()
	require.Len(t, transceivers, 1)
	mid := transceivers[0].Mid()
	require.NotEmpty(t, mid)

	return c, &core.Media{Kind: core.KindVideo, Direction: core.DirectionSendonly, ID: mid}
}

func TestAddTrack_ConcurrentSameCodec_ReturnsOneSender(t *testing.T) {
	c, media := newTestConsumerConn(t)
	codec := &core.Codec{Name: core.CodecH264, ClockRate: 90000}

	const goroutines = 64
	var wg sync.WaitGroup
	errs := make([]error, goroutines)

	wg.Add(goroutines)
	for i := 0; i < goroutines; i++ {
		go func(i int) {
			defer wg.Done()
			track := core.NewReceiver(media, codec)
			errs[i] = c.AddTrack(media, codec, track)
		}(i)
	}
	wg.Wait()

	for i, err := range errs {
		require.NoError(t, err, "goroutine %d", i)
	}
	require.Len(t, c.Senders, 1, "AddTrack should have created exactly one sender for one codec, no matter how many concurrent callers")
}

func TestAddTrack_ConcurrentDifferentCodecs_NoLostAppends(t *testing.T) {
	c, media := newTestConsumerConn(t)

	const goroutines = 64
	codecs := make([]*core.Codec, goroutines)
	for i := range codecs {
		codecs[i] = &core.Codec{Name: core.CodecH264, ClockRate: 90000}
	}

	var wg sync.WaitGroup
	errs := make([]error, goroutines)
	wg.Add(goroutines)
	for i := 0; i < goroutines; i++ {
		go func(i int) {
			defer wg.Done()
			track := core.NewReceiver(media, codecs[i])
			errs[i] = c.AddTrack(media, codecs[i], track)
		}(i)
	}
	wg.Wait()

	for i, err := range errs {
		require.NoError(t, err, "goroutine %d", i)
	}
	require.Len(t, c.Senders, goroutines, "concurrent AddTrack calls for distinct codecs must not lose any appends to a racing sibling")
}

// TestSendersRead_ConcurrentWithAddTrack_NoRace exercises the OTHER half of
// tracksMu: a reader taking the same lock-snapshot-unlock pattern
// OnConnectionStateChange (conn.go) and GetAnswer (server.go) use for
// Senders, running concurrently against AddTrack's append (consumer.go) --
// the Senders-side counterpart of the Receivers race PLAN_GO2RTC.md WP5-A
// was filed for. This does not drive the real OnConnectionStateChange
// callback itself: forcing a genuine PeerConnectionStateConnected
// transition needs a full ICE handshake between two real PeerConnections
// (exactly what TestWHEP_ICERestart_SameTrackKeepsFlowing already provides
// at the internal/webrtc layer, and is this fix's actual end-to-end proof);
// this test instead pins down that tracksMu's locking discipline itself --
// the pattern every Senders reader in this package now follows -- holds up
// under real concurrent contention against a real writer.
func TestSendersRead_ConcurrentWithAddTrack_NoRace(t *testing.T) {
	c, media := newTestConsumerConn(t)

	const goroutines = 64
	var wg sync.WaitGroup
	wg.Add(goroutines + 1)

	// Writer: AddTrack for distinct codecs, same shape as
	// TestAddTrack_ConcurrentDifferentCodecs_NoLostAppends.
	errs := make([]error, goroutines)
	for i := 0; i < goroutines; i++ {
		go func(i int) {
			defer wg.Done()
			codec := &core.Codec{Name: core.CodecH264, ClockRate: 90000}
			track := core.NewReceiver(media, codec)
			errs[i] = c.AddTrack(media, codec, track)
		}(i)
	}

	// Reader: the same snapshot-under-lock pattern
	// OnConnectionStateChange (conn.go) and GetAnswer (server.go) use, run
	// concurrently with the writers above for the whole duration.
	go func() {
		defer wg.Done()
		for i := 0; i < goroutines; i++ {
			c.tracksMu.Lock()
			_ = append([]*core.Sender(nil), c.Senders...)
			c.tracksMu.Unlock()
		}
	}()

	wg.Wait()

	for i, err := range errs {
		require.NoError(t, err, "goroutine %d", i)
	}
}

// Regression test for L2: GetSenderTrack must use a comma-ok type assertion
// instead of panicking when Sender().Track() is nil or a non-*Track TrackLocal.
func TestGetSenderTrack_NoPanicWhenTrackNilOrForeign(t *testing.T) {
	t.Run("recvonly or default non-go2rtc sender track", func(t *testing.T) {
		pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
		require.NoError(t, err)
		t.Cleanup(func() { _ = pc.Close() })

		c := NewConn(pc)
		_, err = pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{
			Direction: webrtc.RTPTransceiverDirectionRecvonly,
		})
		require.NoError(t, err)
		offer, err := pc.CreateOffer(nil)
		require.NoError(t, err)
		require.NoError(t, pc.SetLocalDescription(offer))

		mid := pc.GetTransceivers()[0].Mid()
		require.NotEmpty(t, mid)
		require.NotPanics(t, func() {
			require.Nil(t, c.GetSenderTrack(mid))
		})
	})

	t.Run("foreign TrackLocalStaticSample", func(t *testing.T) {
		pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
		require.NoError(t, err)
		t.Cleanup(func() { _ = pc.Close() })

		c := NewConn(pc)
		foreign, err := webrtc.NewTrackLocalStaticSample(
			webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000}, "video", "foreign",
		)
		require.NoError(t, err)
		_, err = pc.AddTrack(foreign)
		require.NoError(t, err)
		offer, err := pc.CreateOffer(nil)
		require.NoError(t, err)
		require.NoError(t, pc.SetLocalDescription(offer))

		mid := pc.GetTransceivers()[0].Mid()
		require.NotEmpty(t, mid)
		require.NotPanics(t, func() {
			require.Nil(t, c.GetSenderTrack(mid))
		})
	})
}

// Regression test for L1: MarshalJSON must not race with pion's
// OnSelectedCandidatePairChange updating c.Protocol and c.RemoteAddr.
func TestMarshalJSON_ConcurrentWithSelectedCandidatePairChange_NoRace(t *testing.T) {
	filters := &Filters{Loopback: true, IPs: []string{"127.0.0.1"}}
	api, err := NewServerAPI("", "", filters, BWE{Disable: true})
	require.NoError(t, err)

	serverConn, err := api.NewServerConn(webrtc.Configuration{})
	require.NoError(t, err)
	t.Cleanup(func() { _ = serverConn.Close() })
	serverConn.Protocol = "http"

	clientPC, err := api.NewPeerConnection(webrtc.Configuration{})
	require.NoError(t, err)
	t.Cleanup(func() { _ = clientPC.Close() })
	_, err = clientPC.CreateDataChannel("ping", nil)
	require.NoError(t, err)

	connected := make(chan struct{})
	var once sync.Once
	serverConn.pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateConnected {
			once.Do(func() { close(connected) })
		}
	})

	// Hammer MarshalJSON concurrently throughout ICE checking/selection.
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				_, err := json.Marshal(serverConn)
				if err != nil {
					t.Errorf("json.Marshal(serverConn): %v", err)
					return
				}
			}
		}
	}()

	offer, err := clientPC.CreateOffer(nil)
	require.NoError(t, err)
	require.NoError(t, clientPC.SetLocalDescription(offer))
	<-webrtc.GatheringCompletePromise(clientPC)

	require.NoError(t, serverConn.pc.SetRemoteDescription(*clientPC.LocalDescription()))
	answer, err := serverConn.pc.CreateAnswer(nil)
	require.NoError(t, err)
	require.NoError(t, serverConn.pc.SetLocalDescription(answer))
	<-webrtc.GatheringCompletePromise(serverConn.pc)
	require.NoError(t, clientPC.SetRemoteDescription(*serverConn.pc.LocalDescription()))

	select {
	case <-connected:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for loopback PeerConnection to connect")
	}

	close(stop)
	wg.Wait()
}
