package webrtc

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/AlexxIT/go2rtc/pkg/core"
	pkgwebrtc "github.com/AlexxIT/go2rtc/pkg/webrtc"
	pion "github.com/pion/webrtc/v4"
)

type slowTestProducer struct {
	core.Connection
	stopOnce sync.Once
	stopCh   chan struct{}
}

func newSlowTestProducer(media *core.Media) *slowTestProducer {
	return &slowTestProducer{
		Connection: core.Connection{
			ID:         core.NewID(),
			FormatName: "test",
			Medias:     []*core.Media{media},
		},
		stopCh: make(chan struct{}),
	}
}

func (p *slowTestProducer) Start() error {
	<-p.stopCh
	return io.EOF
}

func (p *slowTestProducer) Stop() error {
	p.stopOnce.Do(func() { close(p.stopCh) })
	return p.Connection.Stop()
}

func newLoopbackAudioVideoOffer(t testing.TB) (*pion.PeerConnection, string) {
	t.Helper()
	pc, err := testClientAPI.NewPeerConnection(pion.Configuration{})
	if err != nil {
		t.Fatalf("new viewer PC: %v", err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	if _, err = pc.AddTransceiverFromKind(pion.RTPCodecTypeVideo, pion.RTPTransceiverInit{Direction: pion.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatalf("add video transceiver: %v", err)
	}
	if _, err = pc.AddTransceiverFromKind(pion.RTPCodecTypeAudio, pion.RTPTransceiverInit{Direction: pion.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatalf("add audio transceiver: %v", err)
	}
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatalf("create offer: %v", err)
	}
	gathered := pion.GatheringCompletePromise(pc)
	if err = pc.SetLocalDescription(offer); err != nil {
		t.Fatalf("set local offer: %v", err)
	}
	select {
	case <-gathered:
	case <-time.After(10 * time.Second):
		t.Fatal("offerer ICE gather timed out")
	}
	return pc, pc.LocalDescription().SDP
}

// TestWHEP_ColdStart_ConcurrentMultiProducerDialFasterThanSerial verifies that
// a split video+audio stream (video-only producer 0 + audio producer 1, the
// exact production shape of cam158_1080 / cam158_720 / cam158_480 / cam158_hd)
// dials both producers concurrently rather than serially, returning 201 on the
// very first attempt well under the serial sum of their cold-start latencies.
func TestWHEP_ColdStart_ConcurrentMultiProducerDialFasterThanSerial(t *testing.T) {
	ensureTestWebRTCAPI(t)

	const dialDelay = 350 * time.Millisecond
	var videoDials, audioDials atomic.Int32

	streams.HandleFunc("coldvid", func(string) (core.Producer, error) {
		videoDials.Add(1)
		time.Sleep(dialDelay)
		return newSlowTestProducer(&core.Media{
			Kind:      core.KindVideo,
			Direction: core.DirectionRecvonly,
			Codecs: []*core.Codec{{
				Name:        core.CodecH264,
				ClockRate:   90000,
				PayloadType: 96,
				FmtpLine:    "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
			}},
		}), nil
	})
	streams.HandleFunc("coldaud", func(string) (core.Producer, error) {
		audioDials.Add(1)
		time.Sleep(dialDelay)
		return newSlowTestProducer(&core.Media{
			Kind:      core.KindAudio,
			Direction: core.DirectionRecvonly,
			Codecs: []*core.Codec{{
				Name:        core.CodecOpus,
				ClockRate:   48000,
				Channels:    2,
				PayloadType: 111,
			}},
		}), nil
	})

	const streamName = "whep-coldstart-concurrent-av"
	stream, err := streams.New(streamName, []string{
		"coldvid://cam#media=video",
		"coldaud://cam_audio#media=audio",
	})
	if err != nil {
		t.Fatalf("register stream: %v", err)
	}
	t.Cleanup(func() { streams.Delete(streamName) })

	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	_, offerSDP := newLoopbackAudioVideoOffer(t)

	start := time.Now()
	resp := postWhepOffer(t, httpServer, streamName, offerSDP, "coldstart-av-client", 1)
	elapsed := time.Since(start)
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read answer: %v", err)
	}
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("first cold-start POST status=%d body=%s", resp.StatusCode, body)
	}
	if id, ok := whepResourceID(resp.Header.Get("Location")); ok {
		t.Cleanup(func() { CloseResource(id) })
	}

	if videoDials.Load() != 1 || audioDials.Load() != 1 {
		t.Fatalf("expected 1 video dial and 1 audio dial, got video=%d audio=%d", videoDials.Load(), audioDials.Load())
	}
	if !strings.Contains(string(body), "m=video") || !strings.Contains(string(body), "m=audio") {
		t.Fatalf("answer must contain both video and audio sections:\n%s", body)
	}
	// Serial would be >= 2*dialDelay (700ms). Concurrent should complete well below 600ms.
	if elapsed >= 2*dialDelay-100*time.Millisecond {
		t.Fatalf("multi-producer cold start took %v, expected concurrent dial faster than serial %v", elapsed, 2*dialDelay)
	}
	if len(stream.Consumers()) != 1 {
		t.Fatalf("expected 1 active consumer, got %d", len(stream.Consumers()))
	}
}

// TestWHEP_ClientCancelDuringColdStart_ZeroZombieConsumers proves that when a
// client aborts its HTTP POST mid-AddConsumer or mid-ICE-gather, go2rtc stops
// immediately and leaves ZERO zombie consumers or WHEP sessions behind.
func TestWHEP_ClientCancelDuringColdStart_ZeroZombieConsumers(t *testing.T) {
	ensureTestWebRTCAPI(t)

	baseSessions, baseClients := settleWhepRegistry(t)

	releaseDial := make(chan struct{})
	dialStarted := make(chan struct{}, 1)
	streams.HandleFunc("cancelvid", func(string) (core.Producer, error) {
		select {
		case dialStarted <- struct{}{}:
		default:
		}
		<-releaseDial
		return newSlowTestProducer(&core.Media{
			Kind:      core.KindVideo,
			Direction: core.DirectionRecvonly,
			Codecs: []*core.Codec{{
				Name:        core.CodecH264,
				ClockRate:   90000,
				PayloadType: 96,
				FmtpLine:    "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
			}},
		}), nil
	})

	const streamName = "whep-cancel-during-dial"
	stream, err := streams.New(streamName, "cancelvid://slow#media=video")
	if err != nil {
		t.Fatalf("register stream: %v", err)
	}
	t.Cleanup(func() { streams.Delete(streamName) })

	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	_, offerSDP := newWhepViewer(t)

	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, httpServer.URL+"/api/webrtc?src="+streamName, strings.NewReader(offerSDP))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", MimeSDP)
	req.Header.Set(whepSessionHeader, "cancel-dial-client")
	req.Header.Set(whepGenerationHeader, "1")

	errCh := make(chan error, 1)
	go func() {
		resp, doErr := http.DefaultClient.Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		errCh <- doErr
	}()

	select {
	case <-dialStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("slow producer dial never started")
	}

	cancel()
	select {
	case doErr := <-errCh:
		if !errors.Is(doErr, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", doErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("cancelled WHEP POST did not return promptly")
	}

	// Unblock the background dial and verify unused producer + consumer counts return to 0.
	close(releaseDial)

	waitFor(t, 5*time.Second, func() bool {
		return len(stream.Consumers()) == 0 && len(stream.Producers()) == 0
	}, "zero zombie consumers and stopped unused producer after mid-dial cancel")

	sessionsNow, clientsNow := settleWhepRegistry(t)
	if sessionsNow != baseSessions || clientsNow != baseClients {
		t.Fatalf("registry leaked after mid-dial cancel: sessions=%d (want %d), clients=%d (want %d)",
			sessionsNow, baseSessions, clientsNow, baseClients)
	}
}

// TestWHEP_ClientCancelDuringGather_ZeroZombieConsumers verifies cancellation
// during GetCompleteAnswerContext (slow/unresponsive TURN server) leaves zero
// zombie consumers or WHEP resources.
func TestWHEP_ClientCancelDuringGather_ZeroZombieConsumers(t *testing.T) {
	ensureTestWebRTCAPI(t)

	origDeadline := pkgwebrtc.GatherDeadline
	pkgwebrtc.GatherDeadline = 4 * time.Second
	t.Cleanup(func() { pkgwebrtc.GatherDeadline = origDeadline })

	const streamName = "whep-cancel-during-gather"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	newLoopbackProducer(t, httpServer, streamName)
	stream := streams.Get(streamName)
	if stream == nil {
		t.Fatalf("stream %q missing", streamName)
	}

	baseSessions, baseClients := settleWhepRegistry(t)
	blackholeAddr := newBlackholeTURNAddr(t)

	_, offerSDP := newWhepViewer(t)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, httpServer.URL+"/api/webrtc?src="+streamName, strings.NewReader(offerSDP))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", MimeSDP)
	req.Header.Set(whepSessionHeader, "cancel-gather-client")
	req.Header.Set(whepGenerationHeader, "1")
	req.Header.Set("X-Go2rtc-Ice-Servers", `[{"urls":["turn:`+blackholeAddr+`"],"username":"`+testTURNUser+`","credential":"`+testTURNPass+`"}]`)

	start := time.Now()
	resp, doErr := http.DefaultClient.Do(req)
	elapsed := time.Since(start)
	if resp != nil {
		_ = resp.Body.Close()
	}
	if !errors.Is(doErr, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded, got %v", doErr)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("cancel during gather took %v, expected fast abort well below GatherDeadline", elapsed)
	}

	waitFor(t, 5*time.Second, func() bool {
		return len(stream.Consumers()) == 0
	}, "zero zombie consumers after mid-gather cancel")

	sessionsNow, clientsNow := settleWhepRegistry(t)
	if sessionsNow != baseSessions || clientsNow != baseClients {
		t.Fatalf("registry leaked after mid-gather cancel: sessions=%d (want %d), clients=%d (want %d)",
			sessionsNow, baseSessions, clientsNow, baseClients)
	}
}

// TestWHEP_SessionIDAndIncreasingGeneration_ReplacesOldAndRejectsStale verifies
// X-Go2rtc-Session-Id + monotonically increasing X-Go2rtc-Peer-Generation:
// higher generation evicts the old resource, equal/lower returns 409 Conflict.
func TestWHEP_SessionIDAndIncreasingGeneration_ReplacesOldAndRejectsStale(t *testing.T) {
	ensureTestWebRTCAPI(t)

	const streamName = "whep-generation-replace"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	newLoopbackProducer(t, httpServer, streamName)
	stream := streams.Get(streamName)

	const clientID = "monotonic-gen-client"

	postGen := func(gen uint64) (*http.Response, string) {
		_, offer := newWhepViewer(t)
		resp := postWhepOffer(t, httpServer, streamName, offer, clientID, gen)
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp, string(body)
	}

	resp1, body1 := postGen(1)
	if resp1.StatusCode != http.StatusCreated {
		t.Fatalf("gen 1 status=%d body=%s", resp1.StatusCode, body1)
	}
	id1, ok := whepResourceID(resp1.Header.Get("Location"))
	if !ok {
		t.Fatalf("gen 1 invalid Location=%q", resp1.Header.Get("Location"))
	}
	t.Cleanup(func() { CloseResource(id1) })

	// Same generation must be rejected with 409 Conflict and keep id1 intact.
	respDup, _ := postGen(1)
	if respDup.StatusCode != http.StatusConflict {
		t.Fatalf("duplicate gen 1 status=%d, want 409", respDup.StatusCode)
	}
	if whepSessionByID(id1) == nil {
		t.Fatal("duplicate gen 1 evicted existing resource")
	}

	// Generation 2 replaces generation 1.
	resp2, body2 := postGen(2)
	if resp2.StatusCode != http.StatusCreated {
		t.Fatalf("gen 2 status=%d body=%s", resp2.StatusCode, body2)
	}
	id2, ok := whepResourceID(resp2.Header.Get("Location"))
	if !ok || id2 == id1 {
		t.Fatalf("gen 2 Location=%q, want distinct resource id from %q", resp2.Header.Get("Location"), id1)
	}
	t.Cleanup(func() { CloseResource(id2) })

	if whepSessionByID(id1) != nil {
		t.Fatalf("gen 1 resource %q should have been evicted by gen 2", id1)
	}
	if whepSessionByID(id2) == nil {
		t.Fatalf("gen 2 resource %q should be active", id2)
	}
	waitFor(t, 5*time.Second, func() bool {
		return len(stream.Consumers()) == 1
	}, "exactly 1 active consumer after generation replacement")

	// Stale generation 1 after generation 2 must still be rejected with 409.
	respStale, _ := postGen(1)
	if respStale.StatusCode != http.StatusConflict {
		t.Fatalf("stale gen 1 status=%d, want 409", respStale.StatusCode)
	}
	if got := resp2.Header.Get(whepGenerationHeader); got == "" {
		t.Fatal("missing server generation header on 201 response")
	} else if _, err := strconv.ParseUint(got, 10, 64); err != nil {
		t.Fatalf("invalid server generation header %q: %v", got, err)
	}
}

// TestRegisterResource_ConnectTimeoutReclaimsUnconnectedDataSession verifies
// that an abandoned data-session offer that never reaches PeerConnectionStateConnected
// is automatically closed once whepConnectTimeout expires, invoking closeFn to
// release the datasession slot.
func TestRegisterResource_ConnectTimeoutReclaimsUnconnectedDataSession(t *testing.T) {
	ensureTestWebRTCAPI(t)

	origTimeout := whepConnectTimeout
	whepConnectTimeout = 150 * time.Millisecond
	t.Cleanup(func() { whepConnectTimeout = origTimeout })

	offerSDP := newLoopbackDataOffer(t)
	serverPC, err := NewDataPeerConnection(ICEOptions{})
	if err != nil {
		t.Fatalf("NewDataPeerConnection: %v", err)
	}
	t.Cleanup(func() { _ = serverPC.Close() })

	answerSDP, _, err := NegotiateOffer(serverPC, offerSDP)
	if err != nil {
		t.Fatalf("NegotiateOffer: %v", err)
	}

	closedCh := make(chan struct{}, 1)
	closeFn := func() error {
		select {
		case closedCh <- struct{}{}:
		default:
		}
		return serverPC.Close()
	}

	req := httptest.NewRequest(http.MethodPost, "/api/datasession", nil)
	rec := httptest.NewRecorder()
	id, err := RegisterResource(rec, req, serverPC, closeFn, offerSDP, answerSDP)
	if err != nil {
		t.Fatalf("RegisterResource: %v", err)
	}
	t.Cleanup(func() { CloseResource(id) })

	if rec.Code != http.StatusCreated {
		t.Fatalf("status=%d, want 201", rec.Code)
	}

	select {
	case <-closedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("unconnected data session was not reclaimed by whepConnectTimeout")
	}

	if whepSessionByID(id) != nil {
		t.Fatalf("resource %q still present in whepSessions after connect timeout", id)
	}
}

// TestFilterCandidate_RespectsConfiguredFilters verifies FilterCandidate honors
// configured Candidates and Networks filters (populated from YAML in Init()).
func TestFilterCandidate_RespectsConfiguredFilters(t *testing.T) {
	orig := filters
	t.Cleanup(func() { filters = orig })

	filters = pkgwebrtc.Filters{
		Candidates: []string{"192.168.4.100"},
		Networks:   []string{"udp4"},
	}

	if !FilterCandidate(&pion.ICECandidate{
		Address:  "192.168.4.100",
		Protocol: pion.ICEProtocolUDP,
		Typ:      pion.ICECandidateTypeHost,
	}) {
		t.Fatal("allowed host UDP4 candidate was rejected")
	}
	if FilterCandidate(&pion.ICECandidate{
		Address:  "10.10.10.11",
		Protocol: pion.ICEProtocolUDP,
		Typ:      pion.ICECandidateTypeHost,
	}) {
		t.Fatal("disallowed host candidate IP passed FilterCandidate")
	}
	if FilterCandidate(&pion.ICECandidate{
		Address:  "192.168.4.100",
		Protocol: pion.ICEProtocolTCP,
		Typ:      pion.ICECandidateTypeHost,
	}) {
		t.Fatal("disallowed TCP4 network candidate passed FilterCandidate")
	}
	if FilterCandidate(&pion.ICECandidate{
		Address:  "2001:db8::1",
		Protocol: pion.ICEProtocolUDP,
		Typ:      pion.ICECandidateTypeRelay,
	}) {
		t.Fatal("disallowed UDP6 candidate passed FilterCandidate")
	}
	if !FilterCandidate(&pion.ICECandidate{
		Address:  "203.0.113.10",
		Protocol: pion.ICEProtocolUDP,
		Typ:      pion.ICECandidateTypeRelay,
	}) {
		t.Fatal("allowed relay UDP4 candidate was rejected")
	}
	if FilterCandidate(&pion.ICECandidate{
		Address:  "172.17.0.2",
		Protocol: pion.ICEProtocolUDP,
		Typ:      pion.ICECandidateTypeHost,
	}) {
		t.Fatal("Docker bridge candidate passed FilterCandidate")
	}
}
