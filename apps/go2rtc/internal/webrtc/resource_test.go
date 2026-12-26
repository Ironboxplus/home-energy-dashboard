package webrtc

// resource_test.go proves PLAN_GO2RTC_DATA.md §1.2's generalized resource
// layer end to end for a data session: a bare PeerConnection (no media, no
// pkg/webrtc.Conn) still gets a real WHEP-shaped resource that `.88`'s own
// PATCH/DELETE forwarding can drive through the exact same whepServeResource
// dispatch a media viewer's "/api/webrtc/{id}" already goes through -- see
// ensureTestWebRTCAPI/testClientAPI (whep_test.go) for why this file reuses
// them instead of Init()'s real YAML/network/global-mux side effects.

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	pkgwebrtc "github.com/AlexxIT/go2rtc/pkg/webrtc"
	pion "github.com/pion/webrtc/v4"
)

// newLoopbackDataOffer is newLoopbackOffer's (whep_test.go) data-channel
// sibling: a real client-side PeerConnection with one DataChannel instead of
// a media track, offering and gathering over loopback only.
func newLoopbackDataOffer(t testing.TB) string {
	t.Helper()
	pc, err := testClientAPI.NewPeerConnection(pion.Configuration{})
	if err != nil {
		t.Fatalf("new offerer PC: %v", err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	if _, err = pc.CreateDataChannel("opra-control", nil); err != nil {
		t.Fatalf("create data channel: %v", err)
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
	return pc.LocalDescription().SDP
}

func TestNewDataPeerConnectionBuildsAUsablePeerConnection(t *testing.T) {
	ensureTestWebRTCAPI(t)

	pc, err := NewDataPeerConnection(ICEOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	if pc.ConnectionState() != pion.PeerConnectionStateNew {
		t.Fatalf("fresh PeerConnection state = %v, want New", pc.ConnectionState())
	}
}

func TestCompleteAnswerEmbedsGatheredCandidates(t *testing.T) {
	ensureTestWebRTCAPI(t)

	offerSDP := newLoopbackDataOffer(t)

	serverPC, err := NewDataPeerConnection(ICEOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer serverPC.Close()

	answer, incomplete, err := NegotiateOffer(serverPC, offerSDP)
	if err != nil {
		t.Fatal(err)
	}
	if incomplete {
		t.Fatal("loopback gathering reported incomplete")
	}
	if !strings.Contains(answer, "a=candidate") {
		t.Fatalf("answer has no embedded candidates:\n%s", answer)
	}
	if !strings.Contains(answer, "a=end-of-candidates") {
		t.Fatalf("a finished gather must close the candidate list:\n%s", answer)
	}
	// The answer's candidates are exactly pion's own, read once: no more, no
	// fewer than LocalDescription() holds after the filter.
	want := strings.Count(pcLocalSDP(serverPC), "a=candidate")
	if got := strings.Count(answer, "a=candidate"); got != want {
		t.Fatalf("answer has %d candidates, LocalDescription has %d", got, want)
	}
}

func pcLocalSDP(pc *pion.PeerConnection) string { return pc.LocalDescription().SDP }

// A healthy TURN server: its relay candidate is in the answer, every time.
func TestCompleteAnswerCarriesTheRelayCandidateOfAHealthyTURN(t *testing.T) {
	ensureTestWebRTCAPI(t)
	withUnrestrictedServerCandidates(t)
	turnURL := newTestTURNServer(t)

	for i := 0; i < 5; i++ {
		offerSDP := newLoopbackDataOffer(t)
		serverPC, err := NewDataPeerConnection(ICEOptions{
			Servers: []pion.ICEServer{{URLs: []string{turnURL}, Username: testTURNUser, Credential: testTURNPass}},
		})
		if err != nil {
			t.Fatal(err)
		}
		answer, incomplete, err := NegotiateOffer(serverPC, offerSDP)
		_ = serverPC.Close()
		if err != nil {
			t.Fatal(err)
		}
		if incomplete {
			t.Fatalf("run %d: gathering incomplete with a healthy TURN server", i)
		}
		if !containsType(candidateTypesIn(answer), "relay") {
			t.Fatalf("run %d: no relay candidate in the answer: %v", i, candidateTypesIn(answer))
		}
	}
}

// newBlackholeTURNAddr returns a UDP address that accepts datagrams and never
// answers: a TURN server that is down but whose host still routes.
func newBlackholeTURNAddr(t testing.TB) string {
	t.Helper()
	conn, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen blackhole: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	go func() {
		buf := make([]byte, 1500)
		for {
			if _, _, err := conn.ReadFrom(buf); err != nil {
				return
			}
		}
	}()
	return conn.LocalAddr().String()
}

// pion cannot bound a TURN allocation (see pkgwebrtc.GatherDeadline), so a
// dead TURN server must cost exactly the deadline and then the answer goes out
// with the candidates that exist, flagged incomplete.
func TestCompleteAnswerOnADeadTURNAnswersAtTheDeadlineWithoutRelay(t *testing.T) {
	ensureTestWebRTCAPI(t)

	original := pkgwebrtc.GatherDeadline
	pkgwebrtc.GatherDeadline = 1500 * time.Millisecond
	t.Cleanup(func() { pkgwebrtc.GatherDeadline = original })

	offerSDP := newLoopbackDataOffer(t)
	serverPC, err := NewDataPeerConnection(ICEOptions{
		Servers: []pion.ICEServer{{URLs: []string{"turn:" + newBlackholeTURNAddr(t)}, Username: testTURNUser, Credential: testTURNPass}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer serverPC.Close()

	start := time.Now()
	answer, incomplete, err := NegotiateOffer(serverPC, offerSDP)
	elapsed := time.Since(start)
	if err != nil {
		t.Fatal(err)
	}
	if !incomplete {
		t.Fatal("a dead TURN server must leave gathering incomplete at the deadline")
	}
	if elapsed < pkgwebrtc.GatherDeadline || elapsed > pkgwebrtc.GatherDeadline+2*time.Second {
		t.Fatalf("answered after %v, want about %v", elapsed, pkgwebrtc.GatherDeadline)
	}
	types := candidateTypesIn(answer)
	if !containsType(types, "host") || containsType(types, "relay") {
		t.Fatalf("want host and no relay candidates, got %v\n%s", types, answer)
	}
	if !strings.Contains(answer, "m=application") {
		t.Fatalf("answer has no data channel media section:\n%s", answer)
	}
}

// newDataSessionTestMux mirrors newTestMux (whep_test.go) for the data
// session's own "api/datasession"/"api/datasession/" pair -- the same
// dual-registration convention webrtc.go's real Init() uses for
// "api/webrtc"/"api/webrtc/", except this file (like whep_test.go) wires it
// directly rather than going through api.HandleFunc/Init().
func newDataSessionTestMux(closed chan<- struct{}) *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/datasession", func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		offerSDP := string(body)
		serverPC, err := NewDataPeerConnection(ICEOptions{})
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		answer, _, err := NegotiateOffer(serverPC, offerSDP)
		if err != nil {
			_ = serverPC.Close()
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		closeFn := func() error {
			select {
			case closed <- struct{}{}:
			default:
			}
			return serverPC.Close()
		}
		if _, err = RegisterResource(w, r, serverPC, closeFn, offerSDP, answer); err != nil {
			_ = serverPC.Close()
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
	})
	mux.HandleFunc("/api/datasession/", func(w http.ResponseWriter, r *http.Request) {
		id := strings.TrimSuffix(r.URL.Path, "/")
		if idx := strings.LastIndex(id, "/"); idx >= 0 {
			id = id[idx+1:]
		}
		if id == "" {
			http.NotFound(w, r)
			return
		}
		ServeResource(w, r, id)
	})
	return mux
}

func TestRegisterResourceIsReachableThroughServeResourceForPatchAndDelete(t *testing.T) {
	ensureTestWebRTCAPI(t)

	closed := make(chan struct{}, 1)
	mux := newDataSessionTestMux(closed)
	httpServer := httptest.NewServer(mux)
	defer httpServer.Close()

	offerSDP := newLoopbackDataOffer(t)

	createResp, err := http.Post(httpServer.URL+"/api/datasession", "application/sdp", strings.NewReader(offerSDP))
	if err != nil {
		t.Fatal(err)
	}
	defer createResp.Body.Close()
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/datasession = %d, want 201", createResp.StatusCode)
	}
	location := createResp.Header.Get("Location")
	etag := createResp.Header.Get("ETag")
	if !strings.HasPrefix(location, "/api/datasession/") {
		t.Fatalf("Location = %q, want a /api/datasession/{id} resource", location)
	}
	if etag == "" {
		t.Fatal("POST /api/datasession did not return an ETag")
	}

	// GET: whepServeResource's own generic "resource exists" probe.
	getResp, err := http.Get(httpServer.URL + location)
	if err != nil {
		t.Fatal(err)
	}
	_ = getResp.Body.Close()
	if getResp.StatusCode != http.StatusNoContent {
		t.Fatalf("GET %s = %d, want 204", location, getResp.StatusCode)
	}

	// PATCH: ordinary trickle (not a restart -- same ice-ufrag, so
	// whepPatch's own "restarting" branch is never taken), through the SAME
	// dispatch a WHEP viewer's api/webrtc/{id} uses.
	fragment := "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n" +
		"a=mid:0\r\n" +
		"a=candidate:1 1 UDP 1 127.0.0.1 55555 typ host\r\n"
	patchReq, err := http.NewRequest(http.MethodPatch, httpServer.URL+location, strings.NewReader(fragment))
	if err != nil {
		t.Fatal(err)
	}
	patchReq.Header.Set("Content-Type", trickleICEContentType)
	patchReq.Header.Set("If-Match", etag)
	patchResp, err := http.DefaultClient.Do(patchReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = patchResp.Body.Close()
	if patchResp.StatusCode != http.StatusNoContent {
		t.Fatalf("PATCH %s = %d, want 204", location, patchResp.StatusCode)
	}

	// DELETE: must release the resource AND invoke this data session's own
	// closeFn (proving RegisterResource's closeFn wiring, not just whep.go's
	// pre-existing conn.Close path).
	deleteReq, err := http.NewRequest(http.MethodDelete, httpServer.URL+location, nil)
	if err != nil {
		t.Fatal(err)
	}
	deleteResp, err := http.DefaultClient.Do(deleteReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = deleteResp.Body.Close()
	if deleteResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE %s = %d, want 200", location, deleteResp.StatusCode)
	}
	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		t.Fatal("DELETE did not invoke this data session's closeFn")
	}

	// Idempotent, like whep.go's own DELETE: a second DELETE after the
	// resource is already gone must still report success.
	secondDeleteResp, err := http.DefaultClient.Do(deleteReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = secondDeleteResp.Body.Close()
	if secondDeleteResp.StatusCode != http.StatusOK {
		t.Fatalf("second DELETE %s = %d, want 200", location, secondDeleteResp.StatusCode)
	}
}

// Regression test for M1: if pc already transitioned to Closed before
// RegisterResource installs OnConnectionStateChange, RegisterResource must
// observe the current state immediately and clean up the session + invoke closeFn.
func TestRegisterResourceHandlesAlreadyClosedPeerConnection(t *testing.T) {
	ensureTestWebRTCAPI(t)

	offerSDP := newLoopbackDataOffer(t)
	serverPC, err := NewDataPeerConnection(ICEOptions{})
	if err != nil {
		t.Fatal(err)
	}
	answer, _, err := NegotiateOffer(serverPC, offerSDP)
	if err != nil {
		_ = serverPC.Close()
		t.Fatal(err)
	}
	// Close pc BEFORE RegisterResource attaches OnConnectionStateChange.
	_ = serverPC.Close()

	closeCalled := make(chan struct{}, 1)
	closeFn := func() error {
		select {
		case closeCalled <- struct{}{}:
		default:
		}
		return serverPC.Close()
	}

	req := httptest.NewRequest(http.MethodPost, "/api/datasession", nil)
	rec := httptest.NewRecorder()
	id, err := RegisterResource(rec, req, serverPC, closeFn, offerSDP, answer)
	if err != nil {
		t.Fatalf("RegisterResource: %v", err)
	}
	t.Cleanup(func() { CloseResource(id) })

	select {
	case <-closeCalled:
	case <-time.After(1 * time.Second):
		t.Fatal("RegisterResource missed already-Closed PeerConnection: closeFn was never called")
	}
	if whepSessionByID(id) != nil {
		t.Fatalf("resource %q remained registered after PeerConnection was already Closed", id)
	}
}
