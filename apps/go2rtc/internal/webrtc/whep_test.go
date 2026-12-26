package webrtc

// These are protocol integration tests in the same spirit as camd's
// internal/whep/server_test.go (PLAN_GO2RTC.md WP1): every peer here is a
// real Pion PeerConnection doing real loopback ICE/DTLS/SRTP through a real
// net/http server (httptest.NewServer), not a mock. The one thing these
// tests intentionally do NOT depend on is package webrtc's own Init() (YAML
// config, global http.DefaultServeMux, the app/api subsystems) -- Init()
// pulls in far more than this file needs to test, and its side effects
// (registering on http.DefaultServeMux) would leak across every other
// package's tests in the same `go test ./...` run. ensureTestWebRTCAPI
// below sets exactly the two package vars (serverAPI/clientAPI) that
// ServerConn and PeerConnection actually read, mirroring what Init() would
// have done for a plain (no fixed listen address, no BWE) configuration.

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/AlexxIT/go2rtc/pkg/webrtc"
	pion "github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

var testAPIOnce sync.Once

// testClientAPI builds the "remote peer" side of every test (the offerer/
// producer/viewer PeerConnections newLoopbackOffer, newLoopbackProducer and
// newWhepViewer construct below) with the same loopback-only restriction as
// serverAPI/clientAPI, set by ensureTestWebRTCAPI. Plain pion.NewPeerConnection
// with a zero Configuration is not enough on its own: restricting only the
// go2rtc-side API (serverAPI/clientAPI) still leaves these bare peers
// gathering a host candidate per up, non-loopback interface, and pion
// excludes loopback from that gathering entirely unless told otherwise
// (SetIncludeLoopbackCandidate) -- so the two sides would share no usable
// candidate pair at all, not merely a slow one. Confirmed empirically on
// .88: restricting serverAPI alone left TestWHEP_ICERestart_SameTrackKeepsFlowing
// failing identically ("timed out waiting for OnTrack fired"); only
// restricting both sides fixed it.
var testClientAPI *webrtc.API

// ensureTestWebRTCAPI lazily initializes the package-level serverAPI/
// clientAPI/pionConf vars that ServerConn/PeerConnection read (webrtc.go),
// plus this file's own testClientAPI (above). Real Init() loads
// serverAPI/clientAPI from YAML and also spins up an HTTP listener,
// registers routes on http.DefaultServeMux, etc. -- none of which this test
// file wants (see this file's own doc comment). Using the same
// webrtc.NewServerAPI camd/production both go through means every codec,
// interceptor and BWE default a real deployment gets is exercised here too;
// only the transport-level "where does this come from" plumbing is
// test-local.
//
// filters restricts ICE candidate gathering to loopback only (127.0.0.1,
// ::1), not go2rtc's usual "everything except Docker" default. Passing nil
// here (the old behaviour) means pion gathers a host candidate per up,
// non-loopback interface -- fine on a dev laptop with two or three NICs,
// but a real problem on a box with two dozen (Docker bridges, a WireGuard
// tunnel, an EasyTier tun, libvirt's virbr0, ...): ICE has to run
// connectivity checks over every local x remote candidate pair before it
// can settle on one that actually carries traffic, and on a loaded host
// that combinatorial gathering+checking blows well past a 10s (even a 90s)
// waitFor, so tests see "OnTrack never fired"/"viewer never received a
// track" that have nothing to do with the code under test. Restricting to
// loopback makes every test peer's reachable candidate set the same
// regardless of how many interfaces the host happens to have. Both sides of
// every test connection (server AND the bare "remote peer" PeerConnections
// below) need this, or they end up with disjoint candidate sets -- see
// testClientAPI's own doc comment for why the server-only version of this
// fix was not enough.
func ensureTestWebRTCAPI(t testing.TB) {
	t.Helper()
	testAPIOnce.Do(func() {
		filters := &webrtc.Filters{
			Loopback: true,
			IPs:      []string{"127.0.0.1", "::1"},
		}
		api, err := webrtc.NewServerAPI("", "", filters, webrtc.BWE{Disable: true})
		if err != nil {
			t.Fatalf("init test webrtc API: %v", err)
		}
		serverAPI = api
		clientAPI = api
		pionConf = pion.Configuration{}

		capi, err := webrtc.NewServerAPI("", "", filters, webrtc.BWE{Disable: true})
		if err != nil {
			t.Fatalf("init test client webrtc API: %v", err)
		}
		testClientAPI = capi
	})
}

// withUnrestrictedServerCandidates temporarily points the package-level
// serverAPI (webrtc.go) at an API built with the pre-loopback-fix default
// filter (nil -- every non-Docker interface), restoring the loopback-only
// serverAPI ensureTestWebRTCAPI installs once the calling test finishes.
//
// TestICE_InjectedSTUNServer_AnswerGetsSrflxCandidate (ice_test.go) is the
// one test in this package that cannot use the loopback-only serverAPI and
// still test what it's named for: STUN reflection over 127.0.0.1 has no NAT
// to reflect through, so the "mapped address" pion's ICE agent gets back is
// byte-identical to the loopback host candidate that sent the request, and
// RFC 8445 SS5.1.3 redundant-candidate elimination (rightly) drops it -- no
// implementation change could produce a genuinely distinct srflx candidate
// while gathering is restricted to loopback; that is not a bug the fix
// broke, it is what the restriction is for. This helper is scoped to that
// one test, not a second package-wide default: every other test in this
// package needs real connectivity (not just a candidate list in an SDP) and
// wants the loopback restriction's speed/reliability. This one only
// inspects the answer SDP after gathering completes, so the slower
// multi-interface gathering it restores here is bounded by
// postWhepOfferWithHeaders' own 15s http.Client timeout (ice_test.go)
// rather than the connectivity-check combinatorics that motivated the
// loopback-only default in the first place -- confirmed by this test having
// passed against that same unrestricted gathering before the loopback fix
// existed.
//
// Call this AFTER any newLoopbackProducer/newWhepViewer setup that needs to
// actually connect (not just gather), not before: testClientAPI (above)
// stays loopback-only regardless of this swap, so a producer or viewer
// dialed in through it while serverAPI is unrestricted would offer and
// answer from disjoint candidate sets (loopback vs. every real interface)
// and never find a working pair at all.
func withUnrestrictedServerCandidates(t testing.TB) {
	t.Helper()
	ensureTestWebRTCAPI(t) // must run first: seeds testAPIOnce, sets serverAPI once

	restore := serverAPI
	api, err := webrtc.NewServerAPI("", "", nil, webrtc.BWE{Disable: true})
	if err != nil {
		t.Fatalf("init unrestricted test webrtc API: %v", err)
	}
	serverAPI = api
	t.Cleanup(func() { serverAPI = restore })
}

// newTestMux wires the same two patterns Init() would register for the sync
// WebRTC endpoint (an exact match for the collection, and a subtree match
// for "{id}" resource paths -- see whepResourceID's doc comment for why both
// are needed) without touching the api package's global state.
func newTestMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/webrtc", syncHandler)
	mux.HandleFunc("/api/webrtc/", syncHandler)
	return mux
}

// newRaceTestStream registers an empty, otherwise-untracked stream so
// inputWebRTC's `streams.Get(dst)` lookup succeeds. WHIP producers don't
// need an existing producer to attach to (unlike AddConsumer, which needs a
// producer to match tracks against), so an empty stream is enough here.
func newRaceTestStream(t testing.TB, name string) {
	t.Helper()
	if _, err := streams.New(name); err != nil {
		t.Fatalf("register test stream %q: %v", name, err)
	}
	t.Cleanup(func() { streams.Delete(name) })
}

// newLoopbackOffer builds a real WHIP-shaped offer (recvonly-from-server's-
// perspective, i.e. the browser side is sendonly video) using plain Pion
// defaults -- no go2rtc wrapper needed on the offering side, since all this
// test needs is a syntactically and semantically valid SDP offer that
// negotiates and completes ICE gathering on its own.
func newLoopbackOffer(t testing.TB) string {
	t.Helper()
	pc, err := testClientAPI.NewPeerConnection(pion.Configuration{})
	if err != nil {
		t.Fatalf("new offerer PC: %v", err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	track, err := pion.NewTrackLocalStaticSample(
		pion.RTPCodecCapability{MimeType: pion.MimeTypeH264, ClockRate: 90000}, "video", "race-test",
	)
	if err != nil {
		t.Fatalf("new local track: %v", err)
	}
	if _, err = pc.AddTrack(track); err != nil {
		t.Fatalf("add track: %v", err)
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

// TestWHIPSessions_ConcurrentCreate_NoDataRace reproduces PLAN_GO2RTC.md
// §3.3②'s "var sessions = map[string]*webrtc.Conn{} 无任何锁" finding: every
// successful WHIP POST (inputWebRTC) writes `sessions[id] = prod` with zero
// synchronization, and the HTTP server that calls it is concurrent by
// construction (net/http hands each request its own goroutine). Firing many
// real WHIP POSTs at once is what a browser + a couple of retrying/
// reconnecting cameras genuinely does under load, not a synthetic worst
// case -- it does not take a hostile client to hit this, just two ordinary
// ones at the same moment.
//
// Before server.go's sessionsMu existed, this test either panicked with
// Go's own "fatal error: concurrent map writes" (a runtime fatal, not a
// recoverable panic -- it takes the whole test binary down, which is why
// this test is intentionally the only thing exercising the unsynchronized
// path) or was flagged by the race detector under `go test -race`. Both are
// symptoms of the same missing lock; fixing the lock removes both.
func TestWHIPSessions_ConcurrentCreate_NoDataRace(t *testing.T) {
	ensureTestWebRTCAPI(t)
	newRaceTestStream(t, "race-test-stream")

	mux := newTestMux()
	httpServer := httptest.NewServer(mux)
	defer httpServer.Close()

	const concurrency = 24

	offers := make([]string, concurrency)
	for i := range offers {
		offers[i] = newLoopbackOffer(t)
	}

	var ready sync.WaitGroup
	ready.Add(concurrency)
	start := make(chan struct{})
	var done sync.WaitGroup
	done.Add(concurrency)

	statuses := make([]int, concurrency)
	errs := make([]error, concurrency)

	for i := 0; i < concurrency; i++ {
		go func(i int) {
			defer done.Done()
			req, err := http.NewRequest(http.MethodPost, httpServer.URL+"/api/webrtc?dst=race-test-stream", strings.NewReader(offers[i]))
			if err != nil {
				errs[i] = err
				ready.Done()
				return
			}
			ready.Done()
			<-start // fire every request at the same instant, to actually collide on the map
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				errs[i] = err
				return
			}
			statuses[i] = resp.StatusCode
			_ = resp.Body.Close()
		}(i)
	}

	ready.Wait()
	close(start)
	done.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("request %d: %v", i, err)
		}
	}
	for i, status := range statuses {
		if status != http.StatusCreated {
			t.Fatalf("request %d: status=%d, want 201", i, status)
		}
	}
}

// --- shared WHEP test helpers -----------------------------------------

// waitFor polls predicate until it returns true or timeout elapses.
func waitFor(t testing.TB, timeout time.Duration, predicate func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if predicate() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// newLoopbackProducer drives a real WHIP publish through this package's own
// production inputWebRTC handler (not a parallel test-only implementation)
// so the stream `name` has a real video producer to match a WHEP viewer's
// recvonly offer against -- streams.Stream.AddConsumer (internal/streams/
// add_consumer.go) requires an actual producer track to succeed at all.
// Returns the publisher's own PeerConnection (closed via t.Cleanup) and the
// local track callers write real samples to.
func newLoopbackProducer(t testing.TB, httpServer *httptest.Server, name string) (*pion.PeerConnection, *pion.TrackLocalStaticSample) {
	t.Helper()
	if _, err := streams.New(name); err != nil {
		t.Fatalf("register producer stream %q: %v", name, err)
	}
	t.Cleanup(func() { streams.Delete(name) })

	pc, err := testClientAPI.NewPeerConnection(pion.Configuration{})
	if err != nil {
		t.Fatalf("new producer PC: %v", err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	track, err := pion.NewTrackLocalStaticSample(
		pion.RTPCodecCapability{MimeType: pion.MimeTypeH264, ClockRate: 90000}, "video", "whep-test-producer",
	)
	if err != nil {
		t.Fatalf("new producer track: %v", err)
	}
	if _, err = pc.AddTrack(track); err != nil {
		t.Fatalf("add producer track: %v", err)
	}
	offer := gatherOffer(t, pc)

	resp, err := http.Post(httpServer.URL+"/api/webrtc?dst="+name, "application/sdp", strings.NewReader(offer))
	if err != nil {
		t.Fatalf("WHIP POST: %v", err)
	}
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read WHIP answer: %v", err)
	}
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("WHIP POST status=%d body=%s", resp.StatusCode, body)
	}
	if err = pc.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeAnswer, SDP: string(body)}); err != nil {
		t.Fatalf("set WHIP answer: %v", err)
	}
	waitFor(t, 10*time.Second, func() bool { return pc.ConnectionState() == pion.PeerConnectionStateConnected }, "producer connected")
	return pc, track
}

func gatherOffer(t testing.TB, pc *pion.PeerConnection) string {
	t.Helper()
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
		t.Fatal("ICE gather timed out")
	}
	return pc.LocalDescription().SDP
}

// newWhepViewer builds a real recvonly-video WHEP viewer PeerConnection and
// its gathered offer, ready to POST.
func newWhepViewer(t testing.TB) (*pion.PeerConnection, string) {
	t.Helper()
	pc, err := testClientAPI.NewPeerConnection(pion.Configuration{})
	if err != nil {
		t.Fatalf("new viewer PC: %v", err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	if _, err = pc.AddTransceiverFromKind(pion.RTPCodecTypeVideo, pion.RTPTransceiverInit{Direction: pion.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatalf("add recvonly video transceiver: %v", err)
	}
	return pc, gatherOffer(t, pc)
}

// postWhepOffer POSTs offerSDP as true WHEP (application/sdp) to streamName
// and returns the raw response, so callers can assert on status/headers as
// well as the body (not just the happy path).
func postWhepOffer(t testing.TB, httpServer *httptest.Server, streamName, offerSDP, clientID string, generation uint64) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, httpServer.URL+"/api/webrtc?src="+streamName, strings.NewReader(offerSDP))
	if err != nil {
		t.Fatalf("create WHEP POST: %v", err)
	}
	req.Header.Set("Content-Type", MimeSDP)
	if clientID != "" {
		req.Header.Set(whepSessionHeader, clientID)
	}
	if generation > 0 {
		req.Header.Set(whepGenerationHeader, strconv.FormatUint(generation, 10))
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST WHEP: %v", err)
	}
	return resp
}

// --- WP1 black box: full WHEP HTTP lifecycle ---------------------------

// TestWHEP_HTTPLifecycle_POST_PATCH_DELETE drives a real HTTP POST -> PATCH
// -> DELETE against the real syncHandler/whep.go stack and asserts on status
// codes and ETag, per PLAN_GO2RTC.md WP1's black-box requirement. This is
// exactly the gap §3.3② found in upstream: a WHEP resource that can be
// addressed by its own Location, trickled against, and deleted -- not a bare
// `?id=` query param (that is WHIP's own DELETE, server.go, untouched here).
func TestWHEP_HTTPLifecycle_POST_PATCH_DELETE(t *testing.T) {
	ensureTestWebRTCAPI(t)
	streamName := "whep-lifecycle"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	newLoopbackProducer(t, httpServer, streamName)

	viewerPC, offerSDP := newWhepViewer(t)

	resp := postWhepOffer(t, httpServer, streamName, offerSDP, "", 0)
	answerBody, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read WHEP answer: %v", err)
	}
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("WHEP POST status=%d body=%s", resp.StatusCode, answerBody)
	}
	location := resp.Header.Get("Location")
	etag := resp.Header.Get("ETag")
	if location == "" || etag == "" {
		t.Fatalf("WHEP POST omitted Location/ETag: Location=%q ETag=%q", location, etag)
	}
	resourceID, ok := whepResourceID(location)
	if !ok {
		t.Fatalf("Location %q did not parse as a WHEP resource", location)
	}
	if resp.Header.Get("Content-Type") != MimeSDP {
		t.Fatalf("WHEP POST Content-Type=%q, want %q", resp.Header.Get("Content-Type"), MimeSDP)
	}

	if err = viewerPC.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeAnswer, SDP: string(answerBody)}); err != nil {
		t.Fatalf("set WHEP answer: %v", err)
	}
	waitFor(t, 10*time.Second, func() bool { return viewerPC.ConnectionState() == pion.PeerConnectionStateConnected }, "viewer connected")

	if whepSessionByID(resourceID) == nil {
		t.Fatal("WHEP POST did not register a resource reachable by its own Location")
	}

	// GET the resource: 204, no body, resource still exists.
	getResp, err := http.Get(httpServer.URL + location)
	if err != nil {
		t.Fatalf("GET resource: %v", err)
	}
	_ = getResp.Body.Close()
	if getResp.StatusCode != http.StatusNoContent {
		t.Fatalf("GET resource status=%d, want 204", getResp.StatusCode)
	}

	// PATCH: an ordinary (non-restart) trickle fragment built from the
	// viewer's OWN offer -- same ice-ufrag as this resource already has on
	// file, so whepPatch must take the "just add candidates" branch, not the
	// restart branch, and must require If-Match to equal the CURRENT ETag
	// (RFC 9725), not "*".
	fragment, err := answerFragment(offerSDP)
	if err != nil {
		t.Fatalf("build trickle fragment from viewer offer: %v", err)
	}
	fragmentBody, err := fragment.marshal()
	if err != nil {
		t.Fatalf("marshal trickle fragment: %v", err)
	}
	patchReq, err := http.NewRequest(http.MethodPatch, httpServer.URL+location, strings.NewReader(string(fragmentBody)))
	if err != nil {
		t.Fatalf("create PATCH: %v", err)
	}
	patchReq.Header.Set("Content-Type", trickleICEContentType)
	patchReq.Header.Set("If-Match", etag)
	patchResp, err := http.DefaultClient.Do(patchReq)
	if err != nil {
		t.Fatalf("PATCH trickle: %v", err)
	}
	patchBody, _ := io.ReadAll(patchResp.Body)
	_ = patchResp.Body.Close()
	if patchResp.StatusCode != http.StatusNoContent {
		t.Fatalf("PATCH (trickle) status=%d body=%s", patchResp.StatusCode, patchBody)
	}
	// RFC 9725 4.3.2: a plain candidate PATCH MUST NOT include an ETag. The
	// expected value is the spec's own wording, not something computed here.
	if got := patchResp.Header.Get("ETag"); got != "" {
		t.Fatalf("PATCH (trickle, non-restart) carried ETag %q, RFC 9725 forbids any", got)
	}
	if _, present := patchResp.Header["Etag"]; present {
		t.Fatal("PATCH (trickle, non-restart) carried an ETag header")
	}

	// A stale If-Match must be rejected (412), proving the precondition is
	// actually enforced and not just echoed back.
	staleReq, err := http.NewRequest(http.MethodPatch, httpServer.URL+location, strings.NewReader(string(fragmentBody)))
	if err != nil {
		t.Fatalf("create stale PATCH: %v", err)
	}
	staleReq.Header.Set("Content-Type", trickleICEContentType)
	staleReq.Header.Set("If-Match", `"not-the-real-etag"`)
	staleResp, err := http.DefaultClient.Do(staleReq)
	if err != nil {
		t.Fatalf("PATCH stale If-Match: %v", err)
	}
	_ = staleResp.Body.Close()
	if staleResp.StatusCode != http.StatusPreconditionFailed {
		t.Fatalf("PATCH with stale If-Match status=%d, want 412", staleResp.StatusCode)
	}

	// DELETE tears the resource down and must be idempotent.
	deleteReq, err := http.NewRequest(http.MethodDelete, httpServer.URL+location, nil)
	if err != nil {
		t.Fatalf("create DELETE: %v", err)
	}
	deleteResp, err := http.DefaultClient.Do(deleteReq)
	if err != nil {
		t.Fatalf("DELETE resource: %v", err)
	}
	_ = deleteResp.Body.Close()
	if deleteResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE status=%d, want 200", deleteResp.StatusCode)
	}
	if whepSessionByID(resourceID) != nil {
		t.Fatal("resource still registered after DELETE")
	}

	deleteResp2, err := http.DefaultClient.Do(mustNewRequest(t, http.MethodDelete, httpServer.URL+location))
	if err != nil {
		t.Fatalf("second DELETE: %v", err)
	}
	_ = deleteResp2.Body.Close()
	if deleteResp2.StatusCode != http.StatusOK {
		t.Fatalf("second DELETE status=%d, want 200 (idempotent)", deleteResp2.StatusCode)
	}
}

func mustNewRequest(t testing.TB, method, url string) *http.Request {
	t.Helper()
	req, err := http.NewRequest(method, url, nil)
	if err != nil {
		t.Fatalf("create %s request: %v", method, err)
	}
	return req
}

// --- WP1 white box: generation fencing under real concurrency ----------

// TestWHEP_GenerationFencing_ConcurrentPOST_OnlyOneSurvives is PLAN_GO2RTC.md
// WP1's white-box target: two POSTs for the SAME clientID, fired at the same
// instant, with different explicit generations. Regardless of which one's
// whepRegister call actually wins the race for whepMu, the higher generation
// must end up as the sole survivor -- see whepRegister's own doc comment for
// why the outcome (not just the ordering) is deterministic.
func TestWHEP_GenerationFencing_ConcurrentPOST_OnlyOneSurvives(t *testing.T) {
	ensureTestWebRTCAPI(t)
	streamName := "whep-fencing"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	newLoopbackProducer(t, httpServer, streamName)

	_, lowOffer := newWhepViewer(t)
	_, highOffer := newWhepViewer(t)

	// Unique per invocation (not a fixed literal): whepByClient is
	// process-global state that outlives a single test function call, so a
	// fixed clientID would collide with whatever generation a PREVIOUS
	// `-count=N` repetition (or a future test added to this file) already
	// left on file, making this test's own generation numbers 1/2
	// meaningless the second time around. t.Cleanup below removes this
	// test's own entry so nothing leaks forward either.
	clientID := fmt.Sprintf("fencing-client-%d", time.Now().UnixNano())
	t.Cleanup(func() {
		whepMu.Lock()
		item := whepByClient[clientID]
		whepMu.Unlock()
		if item != nil {
			whepCloseSession(item)
		}
	})

	var ready sync.WaitGroup
	ready.Add(2)
	start := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(2)

	var lowResp, highResp *http.Response
	go func() {
		defer wg.Done()
		req, err := http.NewRequest(http.MethodPost, httpServer.URL+"/api/webrtc?src="+streamName, strings.NewReader(lowOffer))
		if err != nil {
			t.Errorf("create low POST: %v", err)
			ready.Done()
			return
		}
		req.Header.Set("Content-Type", MimeSDP)
		req.Header.Set(whepSessionHeader, clientID)
		req.Header.Set(whepGenerationHeader, "1")
		ready.Done()
		<-start
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Errorf("POST low generation: %v", err)
			return
		}
		lowResp = resp
	}()
	go func() {
		defer wg.Done()
		req, err := http.NewRequest(http.MethodPost, httpServer.URL+"/api/webrtc?src="+streamName, strings.NewReader(highOffer))
		if err != nil {
			t.Errorf("create high POST: %v", err)
			ready.Done()
			return
		}
		req.Header.Set("Content-Type", MimeSDP)
		req.Header.Set(whepSessionHeader, clientID)
		req.Header.Set(whepGenerationHeader, "2")
		ready.Done()
		<-start
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Errorf("POST high generation: %v", err)
			return
		}
		highResp = resp
	}()

	ready.Wait()
	close(start)
	wg.Wait()

	if highResp == nil {
		t.Fatal("high-generation POST never completed")
	}
	if highResp.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(highResp.Body)
		t.Fatalf("high-generation POST status=%d body=%s, want 201 (higher generation must never lose)", highResp.StatusCode, body)
	}
	highLocation := highResp.Header.Get("Location")
	_ = highResp.Body.Close()
	highID, ok := whepResourceID(highLocation)
	if !ok {
		t.Fatalf("high-generation Location %q did not parse", highLocation)
	}

	if lowResp == nil {
		t.Fatal("low-generation POST never completed")
	}
	lowLocationHeader := lowResp.Header.Get("Location")
	lowBody, _ := io.ReadAll(lowResp.Body)
	_ = lowResp.Body.Close()
	switch lowResp.StatusCode {
	case http.StatusCreated:
		// Acceptable: the low-generation request registered first and was
		// evicted afterward -- see whepRegister's own doc comment.
	case http.StatusConflict:
		// Also acceptable: the high-generation request registered first, so
		// the low one was rejected outright before ever being stored.
	default:
		t.Fatalf("low-generation POST status=%d body=%s, want 201 or 409", lowResp.StatusCode, lowBody)
	}

	// Whichever order actually happened, exactly one session must be current
	// for this clientID afterward, and it must be the high-generation one --
	// whepRegister's eviction of a superseded session (whepCloseSession) runs
	// synchronously inside the winning register() call, so there is nothing
	// left to poll for by the time both goroutines above have returned.
	whepMu.Lock()
	current := whepByClient[clientID]
	whepMu.Unlock()
	if current == nil {
		t.Fatal("no session is current for the fencing client after both POSTs completed")
	}
	if current.id != highID {
		t.Fatalf("current session for client is %q, want the high-generation resource %q", current.id, highID)
	}

	if lowLocationHeader != "" {
		if lowID, ok := whepResourceID(lowLocationHeader); ok {
			if whepSessionByID(lowID) != nil {
				t.Fatalf("low-generation resource %q is still registered; it should have been evicted", lowID)
			}
		}
	}
}

// --- WP1 grey box: real Pion peer, ICE restart keeps the same track ----

// TestWHEP_ICERestart_SameTrackKeepsFlowing is PLAN_GO2RTC.md WP1's
// grey-box target: connect a real Pion viewer, confirm real RTP is
// flowing, drive a real client-initiated ICE restart through PATCH, and
// confirm the SAME track (same SSRC, same OnTrack callback invocation --
// Pion fires OnTrack again if and only if a NEW TrackRemote gets created)
// keeps delivering packets afterward. This is the assertion that whepPatch's
// restart branch reused the existing PeerConnection/transceivers instead of
// building a new resource -- see whepPatch's own doc comment for why
// Conn.SetOffer specifically must NOT be called again for this to hold.
func TestWHEP_ICERestart_SameTrackKeepsFlowing(t *testing.T) {
	ensureTestWebRTCAPI(t)

	// Both the server's own restart-gather bound (pkg/webrtc.GatherDeadline)
	// and this test's matching client-side wait below are widened together
	// for the DURATION OF THIS TEST ONLY, restored via t.Cleanup -- not a
	// change to what a real viewer experiences. Reproduced for real on
	// .88 (2026-09-10): under `-race` plus the rest of this package's suite
	// running back to back on a 4-core box shared with other long-running
	// agent work (this machine's own qdrant/homeassistant/etc. processes),
	// this test flaked roughly 1 in 4 -- isolated it was 3/3 clean with 0
	// races. Loopback-only ICE gathering (this test's whole point is
	// restricted-gather, see ensureTestWebRTCAPI) has no STUN/TURN round
	// trip to wait on and normally completes in low milliseconds; both
	// observed failures were a genuine multi-second stall (once past the
	// server's original 8s bound, once past the client's original 10s
	// bound), not a permanent hang -- every other test in the same run
	// still passed, and the SAME test is reliably fast in isolation. That
	// pattern (fine alone, occasionally slow only under heavy concurrent
	// CPU load, never actually stuck) is resource contention on a
	// constrained/shared box, not a bug in the gathering path -- the honest
	// fix is more headroom for exactly this test, not a shorter list of
	// things it checks.
	originalGatherTimeout := webrtc.GatherDeadline
	webrtc.GatherDeadline = 30 * time.Second
	t.Cleanup(func() { webrtc.GatherDeadline = originalGatherTimeout })

	streamName := "whep-restart"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	_, track := newLoopbackProducer(t, httpServer, streamName)

	stopWriting := make(chan struct{})
	defer close(stopWriting)
	go func() {
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		sample := media.Sample{Data: []byte{0, 0, 0, 1, 0x65, 0xAA, 0xBB, 0xCC, 0xDD}, Duration: 20 * time.Millisecond}
		for {
			select {
			case <-stopWriting:
				return
			case <-ticker.C:
				_ = track.WriteSample(sample)
			}
		}
	}()

	viewerPC, offerSDP := newWhepViewer(t)

	var onTrackCalls atomic.Int32
	var receivedPackets atomic.Int64
	var observedSSRC atomic.Uint32
	viewerPC.OnTrack(func(remote *pion.TrackRemote, _ *pion.RTPReceiver) {
		onTrackCalls.Add(1)
		observedSSRC.Store(uint32(remote.SSRC()))
		buf := make([]byte, 1500)
		for {
			n, _, err := remote.Read(buf)
			if err != nil {
				return
			}
			if n > 0 {
				receivedPackets.Add(1)
			}
		}
	})

	resp := postWhepOffer(t, httpServer, streamName, offerSDP, "", 0)
	answerBody, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read WHEP answer: %v", err)
	}
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("WHEP POST status=%d body=%s", resp.StatusCode, answerBody)
	}
	location := resp.Header.Get("Location")
	resourceID, ok := whepResourceID(location)
	if !ok {
		t.Fatalf("Location %q did not parse as a WHEP resource", location)
	}

	if err = viewerPC.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeAnswer, SDP: string(answerBody)}); err != nil {
		t.Fatalf("set WHEP answer: %v", err)
	}
	waitFor(t, 10*time.Second, func() bool { return viewerPC.ConnectionState() == pion.PeerConnectionStateConnected }, "viewer connected")
	waitFor(t, 10*time.Second, func() bool { return onTrackCalls.Load() > 0 }, "OnTrack fired at least once")
	waitFor(t, 10*time.Second, func() bool { return receivedPackets.Load() >= 3 }, "initial RTP flow before restart")

	initialSSRC := observedSSRC.Load()
	initialOnTrackCalls := onTrackCalls.Load()
	packetsBeforeRestart := receivedPackets.Load()

	// --- client-initiated ICE restart ---
	restartOffer, err := viewerPC.CreateOffer(&pion.OfferOptions{ICERestart: true})
	if err != nil {
		t.Fatalf("create ICE-restart offer: %v", err)
	}
	gathered := pion.GatheringCompletePromise(viewerPC)
	if err = viewerPC.SetLocalDescription(restartOffer); err != nil {
		t.Fatalf("set ICE-restart local description: %v", err)
	}
	select {
	case <-gathered:
	case <-time.After(webrtc.GatherDeadline):
		t.Fatal("ICE-restart offer gather timed out")
	}
	restartFragmentOut, err := answerFragment(viewerPC.LocalDescription().SDP)
	if err != nil {
		t.Fatalf("build restart PATCH fragment: %v", err)
	}
	restartBody, err := restartFragmentOut.marshal()
	if err != nil {
		t.Fatalf("marshal restart PATCH fragment: %v", err)
	}

	patchReq, err := http.NewRequest(http.MethodPatch, httpServer.URL+location, strings.NewReader(string(restartBody)))
	if err != nil {
		t.Fatalf("create restart PATCH: %v", err)
	}
	patchReq.Header.Set("Content-Type", trickleICEContentType)
	patchReq.Header.Set("If-Match", "*")
	patchResp, err := http.DefaultClient.Do(patchReq)
	if err != nil {
		t.Fatalf("PATCH ICE restart: %v", err)
	}
	patchAnswerBody, err := io.ReadAll(patchResp.Body)
	_ = patchResp.Body.Close()
	if err != nil {
		t.Fatalf("read restart PATCH response: %v", err)
	}
	if patchResp.StatusCode != http.StatusOK {
		t.Fatalf("restart PATCH status=%d body=%s, want 200", patchResp.StatusCode, patchAnswerBody)
	}
	if got := patchResp.Header.Get("Content-Type"); got != trickleICEContentType {
		t.Fatalf("restart PATCH Content-Type=%q, want %q", got, trickleICEContentType)
	}

	var restartAnswerFragment iceFragment
	if err = restartAnswerFragment.unmarshal(patchAnswerBody); err != nil {
		t.Fatalf("parse restart PATCH response fragment: %v", err)
	}
	newRemoteUfrag, newRemotePassword, hasCreds := restartAnswerFragment.credentials()
	if !hasCreds {
		t.Fatal("restart PATCH response fragment carried no ICE credentials")
	}
	patchedAnswer, err := replaceCredentials(string(answerBody), newRemoteUfrag, newRemotePassword)
	if err != nil {
		t.Fatalf("apply server's new ICE credentials to cached answer: %v", err)
	}
	if err = viewerPC.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeAnswer, SDP: patchedAnswer}); err != nil {
		t.Fatalf("set restarted remote description: %v", err)
	}
	restartCandidates, err := restartAnswerFragment.candidates()
	if err != nil {
		t.Fatalf("parse restart PATCH response candidates: %v", err)
	}
	for _, candidate := range restartCandidates {
		if err = viewerPC.AddICECandidate(candidate); err != nil {
			t.Fatalf("add restart candidate: %v", err)
		}
	}

	waitFor(t, 15*time.Second, func() bool { return viewerPC.ConnectionState() == pion.PeerConnectionStateConnected }, "viewer reconnected after ICE restart")
	waitFor(t, 10*time.Second, func() bool { return receivedPackets.Load() > packetsBeforeRestart }, "RTP flow resumed after ICE restart")

	if onTrackCalls.Load() != initialOnTrackCalls {
		t.Fatalf("OnTrack fired %d times total, want exactly %d (a second firing means a NEW track/transceiver was created, not restarted)", onTrackCalls.Load(), initialOnTrackCalls)
	}
	if observedSSRC.Load() != initialSSRC {
		t.Fatalf("SSRC changed from %d to %d across the restart -- same track was not reused", initialSSRC, observedSSRC.Load())
	}
	if whepSessionByID(resourceID) == nil {
		t.Fatal("WHEP resource disappeared across ICE restart -- restart must reuse the same resource, not rebuild it")
	}
}

// --- WP1 white box: resource fencing rejects a mismatched client on
// PATCH/DELETE, and Failed retention actually retains -------------------

// TestWHEP_ResourceFence_RejectsMismatchedClientID covers
// validateWhepResourceFence's clientID-mismatch branch and
// writeWhepFenceError (both 0% before this test): a resource created with
// an explicit X-Go2rtc-Session-Id must refuse PATCH/DELETE from a request
// bearing a DIFFERENT session id, even with a correct If-Match/ETag -- this
// is what stops an old browser tab from touching a resource a newer tab (or
// a different browser entirely) now owns.
func TestWHEP_ResourceFence_RejectsMismatchedClientID(t *testing.T) {
	ensureTestWebRTCAPI(t)
	streamName := "whep-fence-mismatch"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	newLoopbackProducer(t, httpServer, streamName)

	_, offerSDP := newWhepViewer(t)
	const owner = "owner-client"
	resp := postWhepOffer(t, httpServer, streamName, offerSDP, owner, 1)
	answerBody, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read WHEP answer: %v", err)
	}
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("WHEP POST status=%d body=%s", resp.StatusCode, answerBody)
	}
	location := resp.Header.Get("Location")
	etag := resp.Header.Get("ETag")
	resourceID, ok := whepResourceID(location)
	if !ok {
		t.Fatalf("Location %q did not parse", location)
	}
	t.Cleanup(func() {
		if item := whepSessionByID(resourceID); item != nil {
			whepCloseSession(item)
		}
	})

	fragment, err := answerFragment(offerSDP)
	if err != nil {
		t.Fatalf("build trickle fragment: %v", err)
	}
	fragmentBody, err := fragment.marshal()
	if err != nil {
		t.Fatalf("marshal trickle fragment: %v", err)
	}

	// PATCH from a DIFFERENT client id must be rejected (409), even though
	// If-Match is the real, current ETag.
	patchReq, err := http.NewRequest(http.MethodPatch, httpServer.URL+location, strings.NewReader(string(fragmentBody)))
	if err != nil {
		t.Fatalf("create PATCH: %v", err)
	}
	patchReq.Header.Set("Content-Type", trickleICEContentType)
	patchReq.Header.Set("If-Match", etag)
	patchReq.Header.Set(whepSessionHeader, "someone-else")
	patchResp, err := http.DefaultClient.Do(patchReq)
	if err != nil {
		t.Fatalf("PATCH from mismatched client: %v", err)
	}
	_ = patchResp.Body.Close()
	if patchResp.StatusCode != http.StatusConflict {
		t.Fatalf("PATCH from mismatched client id status=%d, want 409", patchResp.StatusCode)
	}
	if whepSessionByID(resourceID) == nil {
		t.Fatal("resource was removed by a PATCH that should have been rejected before touching it")
	}

	// Same for DELETE.
	deleteReq, err := http.NewRequest(http.MethodDelete, httpServer.URL+location, nil)
	if err != nil {
		t.Fatalf("create DELETE: %v", err)
	}
	deleteReq.Header.Set(whepSessionHeader, "someone-else")
	deleteResp, err := http.DefaultClient.Do(deleteReq)
	if err != nil {
		t.Fatalf("DELETE from mismatched client: %v", err)
	}
	_ = deleteResp.Body.Close()
	if deleteResp.StatusCode != http.StatusConflict {
		t.Fatalf("DELETE from mismatched client id status=%d, want 409", deleteResp.StatusCode)
	}
	if whepSessionByID(resourceID) == nil {
		t.Fatal("resource was removed by a DELETE that should have been rejected before touching it")
	}

	// The real owner can still delete it.
	ownerReq, err := http.NewRequest(http.MethodDelete, httpServer.URL+location, nil)
	if err != nil {
		t.Fatalf("create owner DELETE: %v", err)
	}
	ownerReq.Header.Set(whepSessionHeader, owner)
	ownerResp, err := http.DefaultClient.Do(ownerReq)
	if err != nil {
		t.Fatalf("owner DELETE: %v", err)
	}
	_ = ownerResp.Body.Close()
	if ownerResp.StatusCode != http.StatusOK {
		t.Fatalf("owner DELETE status=%d, want 200", ownerResp.StatusCode)
	}
}

// TestWHEP_FailedRetention_SurvivesUntilExpiry covers whepHandlePeerState's
// Failed branch and whepExpireFailed (both effectively 0% before this test):
// a session that goes Failed must NOT be torn down immediately (that is the
// entire reason conn.RetainOnFailure exists -- see its own doc comment in
// pkg/webrtc/conn.go), must survive a recovery back out of Failed by
// cancelling the pending expiry, and must actually be closed once the
// retention window elapses without recovery. whepFailedRetention is a var
// (not a const) specifically so this test does not need 45 real seconds.
func TestWHEP_FailedRetention_SurvivesUntilExpiry(t *testing.T) {
	ensureTestWebRTCAPI(t)
	streamName := "whep-failed-retention"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	newLoopbackProducer(t, httpServer, streamName)

	original := whepFailedRetention
	whepFailedRetention = 150 * time.Millisecond
	t.Cleanup(func() { whepFailedRetention = original })

	viewerPC, offerSDP := newWhepViewer(t)
	resp := postWhepOffer(t, httpServer, streamName, offerSDP, "", 0)
	answerBody, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read WHEP answer: %v", err)
	}
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("WHEP POST status=%d body=%s", resp.StatusCode, answerBody)
	}
	location := resp.Header.Get("Location")
	resourceID, ok := whepResourceID(location)
	if !ok {
		t.Fatalf("Location %q did not parse", location)
	}
	if err = viewerPC.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeAnswer, SDP: string(answerBody)}); err != nil {
		t.Fatalf("set WHEP answer: %v", err)
	}
	waitFor(t, 10*time.Second, func() bool { return viewerPC.ConnectionState() == pion.PeerConnectionStateConnected }, "viewer connected")

	item := whepSessionByID(resourceID)
	if item == nil {
		t.Fatal("resource not registered")
	}

	// Drive Failed directly (white box): reaching a genuine Failed state
	// deterministically on loopback would mean sabotaging the ICE transport
	// itself, which is its own source of flakiness unrelated to what this
	// test is actually verifying -- whepHandlePeerState's OWN reaction to
	// the state, not Pion's path to it.
	whepHandlePeerState(item, pion.PeerConnectionStateFailed)
	if whepSessionByID(resourceID) == nil {
		t.Fatal("session was closed immediately on Failed -- retention did not happen")
	}

	// Recovery cancels the pending expiry: fire Connected again well before
	// the (shortened) retention window elapses, then confirm the session is
	// still there well AFTER that window would have expired.
	whepHandlePeerState(item, pion.PeerConnectionStateConnected)
	time.Sleep(3 * whepFailedRetention)
	if whepSessionByID(resourceID) == nil {
		t.Fatal("session was closed even though it recovered out of Failed before the retention window elapsed")
	}

	// Now let a real Failed run out without recovery.
	whepHandlePeerState(item, pion.PeerConnectionStateFailed)
	waitFor(t, 5*time.Second, func() bool { return whepSessionByID(resourceID) == nil }, "session closed after failed-retention expiry")
}

// --- WP5 part B: multi-viewer stress (PLAN_GO2RTC.md §4) ----------------
//
// Every test above either follows one viewer's bytes all the way through
// (TestWHEP_ViewerPLI_ReachesControlLoop, TestWHEP_ICERestart_
// SameTrackKeepsFlowing) or exercises real concurrency at the HTTP/registry
// layer without checking that media actually arrives
// (TestWHIPSessions_ConcurrentCreate_NoDataRace,
// TestWHEP_GenerationFencing_ConcurrentPOST_OnlyOneSurvives). Both gaps
// matter for the same reason whep_pli_test.go's own doc comment gives: a
// test that stops at "negotiation returned 201" cannot see a bug that only
// shows up once bytes actually have to move, which is exactly what the
// Media.Clone() regression this project already found once (pkg/webrtc/
// consumer.go's GetMedias doc comment) would have looked like from here --
// every viewer "connects", none of them silently get an orphaned Receiver
// that never receives real packets, unless something checks packets, not
// just connection state.
//
// This section closes both gaps: N real Pion viewers negotiating and
// receiving real RTP from the SAME producer at once, and many serial
// connect/disconnect rounds checked for process-level leaks (goroutines,
// the whepSessions/whepByClient registry, and the producer's own Conn
// ReceiverCount). It was the loopback-only ICE fix earlier in this same work
// package (ensureTestWebRTCAPI/testClientAPI) that made this practical at
// all -- before that fix, N real PeerConnections gathering host candidates
// across every interface on a box with two dozen of them would have made
// these tests flaky noise instead of a real signal.

// TestWHEP_ConcurrentViewers_AllReceiveMedia drives N=1,2,5,10 real WHEP
// viewers against one producer, requiring every single one to actually
// receive real RTP -- not merely that its own POST returned 201.
//
// N=10 was checked for stability, not assumed: on both Windows and .88, all
// four subtests pass repeatably under loopback-only gathering. If a future
// change to this suite makes N=10 flaky, the honest fix is to lower it and
// say so here, not to add a retry loop -- see this file's package-level
// discipline (PLAN_GO2RTC.md WP5's own instruction against papering over
// flakiness with retries).
func TestWHEP_ConcurrentViewers_AllReceiveMedia(t *testing.T) {
	for _, n := range []int{1, 2, 5, 10} {
		n := n
		t.Run(fmt.Sprintf("N=%d", n), func(t *testing.T) {
			testConcurrentViewersReceiveMedia(t, n)
		})
	}
}

// concurrentViewer is one worker's state for
// testConcurrentViewersReceiveMedia. Fields written from the worker
// goroutine (postErr/answerErr/gotTrack/packets) are only ever READ from the
// main test goroutine after wg.Wait() below, so they need no lock of their
// own -- wg.Wait() is the happens-before edge.
type concurrentViewer struct {
	pc        *pion.PeerConnection
	offer     string
	gotTrack  chan uint32
	packets   atomic.Int64
	postErr   error
	answerErr error
}

// testConcurrentViewersReceiveMedia is the shared body behind each N
// subtest above.
//
// Every viewer PeerConnection and offer is built on the MAIN test goroutine,
// strictly before the concurrent section starts -- not inside the worker
// goroutines below. This matches TestWHIPSessions_ConcurrentCreate_
// NoDataRace's own established pattern (offers built serially, only the
// actual HTTP fire is concurrent) for the same reason: newWhepViewer calls
// t.Fatalf internally, and testing.T.FailNow is documented as unsafe to call
// from any goroutine other than the one running the test function itself.
// The worker goroutines below therefore only ever record a result into their
// own concurrentViewer slot and never call a Fatal-family method.
func testConcurrentViewersReceiveMedia(t testing.TB, n int) {
	ensureTestWebRTCAPI(t)
	streamName := fmt.Sprintf("whep-concurrent-viewers-%d", n)
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	_, producerTrack := newLoopbackProducer(t, httpServer, streamName)

	// The producer must already be streaming before any viewer negotiates --
	// see newLoopbackProducer's own callers elsewhere in this file for why
	// starting this after the POSTs is the wrong order (OnTrack never fires).
	stopFeed := make(chan struct{})
	defer close(stopFeed)
	go func() {
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		sample := media.Sample{Data: []byte{0, 0, 0, 1, 0x65, 0xAA, 0xBB, 0xCC, 0xDD}, Duration: 20 * time.Millisecond}
		for {
			select {
			case <-stopFeed:
				return
			case <-ticker.C:
				_ = producerTrack.WriteSample(sample)
			}
		}
	}()

	viewers := make([]*concurrentViewer, n)
	for i := range viewers {
		pc, offer := newWhepViewer(t)
		v := &concurrentViewer{pc: pc, offer: offer, gotTrack: make(chan uint32, 1)}
		v.pc.OnTrack(func(remote *pion.TrackRemote, _ *pion.RTPReceiver) {
			select {
			case v.gotTrack <- uint32(remote.SSRC()):
			default:
			}
			// Drain, so the receive path stays alive for the rest of the test
			// -- same pattern as whep_pli_test.go's OnTrack handler.
			buf := make([]byte, 1500)
			for {
				if _, _, err := remote.Read(buf); err != nil {
					return
				}
				v.packets.Add(1)
			}
		})
		viewers[i] = v
	}

	var ready, wg sync.WaitGroup
	ready.Add(n)
	wg.Add(n)
	start := make(chan struct{})
	for i, v := range viewers {
		go func(i int, v *concurrentViewer) {
			defer wg.Done()
			req, err := http.NewRequest(http.MethodPost, httpServer.URL+"/api/webrtc?src="+streamName, strings.NewReader(v.offer))
			if err != nil {
				v.postErr = err
				ready.Done()
				return
			}
			req.Header.Set("Content-Type", MimeSDP)
			req.Header.Set(whepSessionHeader, fmt.Sprintf("concurrent-%d-viewer-%d", n, i))
			ready.Done()
			<-start // fire every POST at the same instant, to actually exercise concurrent AddConsumer/GetTrack matching
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				v.postErr = err
				return
			}
			body, err := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if err != nil {
				v.postErr = err
				return
			}
			if resp.StatusCode != http.StatusCreated {
				v.postErr = fmt.Errorf("status=%d body=%s", resp.StatusCode, body)
				return
			}
			if err = v.pc.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeAnswer, SDP: string(body)}); err != nil {
				v.answerErr = err
			}
		}(i, v)
	}
	ready.Wait()
	close(start)
	wg.Wait()

	// Everything above is done concurrently; everything below is checked
	// serially, back on the main test goroutine.
	for i, v := range viewers {
		if v.postErr != nil {
			t.Fatalf("viewer %d: WHEP POST failed: %v", i, v.postErr)
		}
		if v.answerErr != nil {
			t.Fatalf("viewer %d: set answer failed: %v", i, v.answerErr)
		}
	}
	for i, v := range viewers {
		waitFor(t, 20*time.Second, func() bool { return v.pc.ConnectionState() == pion.PeerConnectionStateConnected },
			fmt.Sprintf("viewer %d connected", i))
	}
	for i, v := range viewers {
		select {
		case <-v.gotTrack:
		case <-time.After(20 * time.Second):
			t.Fatalf("viewer %d: never received a track -- this is the assertion "+
				"TestWHEP_ViewerPLI_ReachesControlLoop's doc comment calls out as the one that "+
				"matters: connecting is not the same as receiving media", i)
		}
	}
	for i, v := range viewers {
		waitFor(t, 15*time.Second, func() bool { return v.packets.Load() >= 3 },
			fmt.Sprintf("viewer %d to receive at least 3 real RTP packets", i))
	}
}

// TestWHEP_ManyConnectDisconnectRounds_NoLeaks is WP5 part B's leak-coverage
// half: connect and cleanly disconnect a real WHEP viewer, over and over,
// and confirm three kinds of process state settle back down rather than
// growing with round count. PLAN_GO2RTC.md WP5 part A (internal/nvenc/
// loop_test.go) already covers the control-layer half of this leak class
// (IDRLimiter's map); this is the transport layer's own state, one level
// down:
//
//   - goroutines: readRTCP (one per outbound sender, pkg/webrtc/conn.go's
//     startRTCPReaders) and the video PLI ticker must both actually exit
//     when a viewer's PeerConnection closes, not just stop being useful.
//   - the WHEP session registry (whepSessions/whepByClient): every round's
//     resource must actually leave both maps once the viewer disconnects.
//   - the PRODUCER's own Conn.ReceiverCount: this must stay CONSTANT across
//     every round, not grow by one per round. GetTrack (pkg/core/
//     connection.go) matches an existing Receiver by *Codec pointer
//     identity, so every viewer negotiating the same codec should share ONE
//     Receiver -- if GetMedias ever handed back a fresh *Codec per call
//     again (see pkg/webrtc/consumer.go's own doc comment on the
//     Media.Clone() regression this project already found and fixed once),
//     this count would instead grow by one every round. This is the
//     regression test that would catch that happening again.
func TestWHEP_ManyConnectDisconnectRounds_NoLeaks(t *testing.T) {
	ensureTestWebRTCAPI(t)
	streamName := "whep-leak-rounds"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	_, producerTrack := newLoopbackProducer(t, httpServer, streamName)

	stopFeed := make(chan struct{})
	defer close(stopFeed)
	go func() {
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		sample := media.Sample{Data: []byte{0, 0, 0, 1, 0x65, 0xAA, 0xBB, 0xCC, 0xDD}, Duration: 20 * time.Millisecond}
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

	producerReceiverCount := func() int {
		producers := stream.Producers()
		if len(producers) == 0 {
			return 0
		}
		conn, ok := producers[0].(*webrtc.Conn)
		if !ok {
			t.Fatalf("producer is a %T, want *webrtc.Conn", producers[0])
		}
		return conn.ReceiverCount()
	}

	// One round up front, so the producer's own Receiver already exists
	// (created by whichever gets there first: the producer's own inbound
	// OnTrack, or this round's AddConsumer match -- see GetTrack's doc
	// comment, pkg/core/connection.go) before baseline is captured. Skipping
	// this would make baseline 0 and the FIRST real round's own receiver
	// creation look like a one-round "leak" that every later round then
	// correctly fails to repeat.
	runWhepConnectDisconnectRound(t, httpServer, streamName, "leak-warmup")

	for i := 0; i < 5; i++ {
		runtime.GC()
		time.Sleep(100 * time.Millisecond)
	}
	baselineGoroutines := runtime.NumGoroutine()
	baselineReceivers := producerReceiverCount()
	if baselineReceivers == 0 {
		t.Fatal("producer has no Receiver after the warmup round -- test setup is broken, not proving anything below")
	}

	// whepSessions/whepByClient are process-global (package-level), not
	// scoped to this test -- a sibling test that ran immediately before this
	// one (e.g. TestWHEP_ConcurrentViewers_AllReceiveMedia's t.Cleanup
	// closing several viewer PeerConnections at once) can still have its own
	// Closed-state notifications in flight: those arrive on Pion's own
	// callback goroutine (OnConnectionStateChange -> whepHandlePeerState ->
	// whepCloseSession), asynchronously with that sibling test's own return,
	// so a baseline captured immediately after this test starts can catch
	// that residue mid-drain. settleWhepRegistry waits for both maps to stop
	// changing size before treating a snapshot as the baseline -- this
	// reproduced for real on 2026-09-10 (Windows, full-package run: baseline
	// 2, final 1, from exactly this kind of cross-test straggler, not from
	// anything this test's own rounds did).
	baselineSessions, baselineByClient := settleWhepRegistry(t)

	const rounds = 120
	for i := 0; i < rounds; i++ {
		runWhepConnectDisconnectRound(t, httpServer, streamName, fmt.Sprintf("leak-round-%d", i))
	}

	if got := producerReceiverCount(); got != baselineReceivers {
		t.Fatalf("producer ReceiverCount=%d after %d rounds, want unchanged %d -- "+
			"GetTrack is creating a new Receiver per viewer instead of reusing the existing one",
			got, rounds, baselineReceivers)
	}

	// Settle again (same rationale as the baseline capture above), then
	// require the count did not GROW past a small slack -- not exact
	// equality against baseline, because this test's own rounds are not the
	// only thing that can still be touching these two maps at this instant.
	// A real per-round leak would fail this anyway: it would add one entry
	// per round, i.e. +120, far past the slack any amount of sibling-test
	// residue could plausibly account for.
	gotSessions, gotByClient := settleWhepRegistry(t)
	const registrySlack = 3
	if gotSessions > baselineSessions+registrySlack {
		t.Fatalf("whepSessions has %d entries after %d rounds, want <= baseline %d + %d slack -- "+
			"a resource is not being removed on disconnect", gotSessions, rounds, baselineSessions, registrySlack)
	}
	if gotByClient > baselineByClient+registrySlack {
		t.Fatalf("whepByClient has %d entries after %d rounds, want <= baseline %d + %d slack",
			gotByClient, rounds, baselineByClient, registrySlack)
	}

	waitFor(t, 5*time.Second, func() bool {
		runtime.GC()
		// Same slack rationale as apps/camd/internal/whep/server_test.go's
		// TestGoroutineCount_ReturnsToBaselineAfterManyConnectCycles: a few
		// runtime/GC housekeeping goroutines come and go on their own and are
		// not evidence of a per-round leak, which would instead grow linearly
		// with `rounds` (a real leak of even one goroutine per round would be
		// +120, far past this slack).
		return runtime.NumGoroutine() <= baselineGoroutines+3
	}, fmt.Sprintf("goroutine count to return to baseline+3 after %d connect/disconnect rounds", rounds))
}

// settleWhepRegistry waits for whepSessions/whepByClient to stop changing
// size before returning a snapshot -- see its call sites in
// TestWHEP_ManyConnectDisconnectRounds_NoLeaks for why an UNSETTLED snapshot
// of this process-global state is not trustworthy as a baseline or a final
// reading. Gives up and returns whatever it last saw if nothing ever
// stabilizes within the deadline, rather than hanging the test -- a test
// timeout with no useful message is worse than a comparison against a
// possibly-still-moving number.
func settleWhepRegistry(t testing.TB) (sessions, byClient int) {
	t.Helper()
	snapshot := func() (int, int) {
		whepMu.Lock()
		defer whepMu.Unlock()
		return len(whepSessions), len(whepByClient)
	}
	lastS, lastC := snapshot()
	stable := 0
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
		s, c := snapshot()
		if s == lastS && c == lastC {
			if stable++; stable >= 3 {
				return s, c
			}
		} else {
			stable = 0
			lastS, lastC = s, c
		}
	}
	return lastS, lastC
}

// runWhepConnectDisconnectRound drives one real POST -> wait-Connected ->
// DELETE -> close-client-PC -> wait-removed cycle. Waiting for Connected
// (not just a 201 response) matters: a leak in the RTCP-reader goroutines
// (startRTCPReaders) only starts existing once the PeerConnection actually
// reaches PeerConnectionStateConnected (pkg/webrtc/conn.go's
// OnConnectionStateChange).
func runWhepConnectDisconnectRound(t testing.TB, httpServer *httptest.Server, streamName, clientID string) {
	t.Helper()
	viewerPC, offerSDP := newWhepViewer(t)
	defer func() { _ = viewerPC.Close() }() // idempotent alongside the explicit Close below; belt and suspenders if an assertion above this fails first

	resp := postWhepOffer(t, httpServer, streamName, offerSDP, clientID, 1)
	answer, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read WHEP answer: %v", err)
	}
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("WHEP POST status=%d body=%s", resp.StatusCode, answer)
	}
	location := resp.Header.Get("Location")
	resourceID, ok := whepResourceID(location)
	if !ok {
		t.Fatalf("Location %q did not parse as a WHEP resource", location)
	}
	if err = viewerPC.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeAnswer, SDP: string(answer)}); err != nil {
		t.Fatalf("set WHEP answer: %v", err)
	}
	waitFor(t, 10*time.Second, func() bool { return viewerPC.ConnectionState() == pion.PeerConnectionStateConnected }, "viewer connected")

	deleteReq, err := http.NewRequest(http.MethodDelete, httpServer.URL+location, nil)
	if err != nil {
		t.Fatalf("create DELETE: %v", err)
	}
	deleteResp, err := http.DefaultClient.Do(deleteReq)
	if err != nil {
		t.Fatalf("DELETE resource: %v", err)
	}
	_ = deleteResp.Body.Close()
	if deleteResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE status=%d, want 200", deleteResp.StatusCode)
	}
	_ = viewerPC.Close()
	waitFor(t, 5*time.Second, func() bool { return whepSessionByID(resourceID) == nil }, "resource removed after DELETE")
}

// Regression test for M5: outputWebRTC must bound SDP offer bodies to 256 KiB
// and answer 413 Request Entity Too Large on oversized offers.
func TestOutputWebRTCRejectsOversizedOfferWith413(t *testing.T) {
	ensureTestWebRTCAPI(t)
	newRaceTestStream(t, "oversized-offer-stream")

	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	oversized := strings.Repeat("a", (256<<10)+1)
	resp, err := http.Post(httpServer.URL+"/api/webrtc?src=oversized-offer-stream", MimeSDP, strings.NewReader(oversized))
	if err != nil {
		t.Fatalf("POST oversized offer: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized SDP offer status = %d, want 413", resp.StatusCode)
	}
}
