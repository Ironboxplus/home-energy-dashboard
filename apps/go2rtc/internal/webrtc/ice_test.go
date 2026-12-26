package webrtc

// ice_test.go is WP2's own test file (PLAN_GO2RTC.md §4 WP2). Every server
// spun up here (STUN, TURN) is a REAL implementation over a real UDP
// socket, in the same spirit as whep_test.go's real Pion peers -- not a
// mock or a canned SDP fixture. A canned answer could not distinguish "the
// injected ice_servers header actually reached pion's ICE agent" from "the
// test asserts on a string it wrote itself", which is exactly the
// distinction WP2's black/white-box requirements care about.
//
// Test helpers already defined in whep_test.go (ensureTestWebRTCAPI,
// newTestMux, newLoopbackProducer, newWhepViewer, gatherOffer, waitFor,
// mustNewRequest, postWhepOffer) are reused as-is; this file only adds what
// WP2 needs on top: real STUN/TURN servers, a way to attach WP2's own
// headers to a WHEP POST, and SDP candidate-type extraction.

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/pion/stun/v3"
	turn "github.com/pion/turn/v5"
	pion "github.com/pion/webrtc/v4"
)

// --- shared helpers -----------------------------------------------------

// candidateTypeLine matches one SDP "a=candidate:..." attribute and
// captures its "typ <foo>" token -- the only part any test below needs.
var candidateTypeLine = regexp.MustCompile(`(?m)^a=candidate:\S+ \d+ \S+ \d+ \S+ \d+ typ (\S+)`)

// candidateTypesIn extracts every "typ X" value from an SDP's candidate
// lines. A full SDP parse would work too, but this is all these tests
// actually need to assert on.
func candidateTypesIn(sdpText string) []string {
	var out []string
	for _, m := range candidateTypeLine.FindAllStringSubmatch(sdpText, -1) {
		out = append(out, m[1])
	}
	return out
}

func containsType(types []string, want string) bool {
	for _, typ := range types {
		if typ == want {
			return true
		}
	}
	return false
}

// testReachableIPv4 returns a non-loopback IPv4 address of this machine,
// for the STUN/TURN test servers below to advertise themselves at.
//
// This is NOT the obvious choice (127.0.0.1) on purpose, and the reason is
// itself a finding worth recording: pion's SettingEngine excludes loopback
// from ICE candidate gathering by default, so every host candidate go2rtc's
// answerer actually gathers is bound to a real interface address (this
// test harness's own first run produced candidates on five different real
// interfaces, zero on 127.0.0.1). On Windows, a UDP socket already bound to
// one specific real interface address cannot then be used to reach
// 127.0.0.1 as a destination -- unlike Linux, which is generally more
// permissive about it -- so a STUN/TURN test server that only listens on
// 127.0.0.1 is a destination pion's own gathering sockets can never
// actually reach. It fails silently too: no error surfaces anywhere, the
// STUN request just never gets a reply and the srflx/relay candidate never
// appears, which is what the very first run of these tests against a
// loopback-only server actually showed. Binding the server to 0.0.0.0 and
// advertising a real interface address sidesteps the restriction entirely,
// and is also closer to how a real STUN/TURN server is actually reached in
// production (never via 127.0.0.1).
func testReachableIPv4(t testing.TB) net.IP {
	t.Helper()
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatalf("enumerate interface addresses: %v", err)
	}
	for _, addr := range addrs {
		ipNet, ok := addr.(*net.IPNet)
		// IsLinkLocalUnicast excludes 169.254.0.0/16 (APIPA) -- this
		// machine has several such addresses on disconnected/unconfigured
		// adapters, and binding a socket to one fails outright ("address
		// not valid in its context"), which is what the first version of
		// this helper actually hit: it happened to enumerate one of those
		// before a real, usable address.
		if !ok || ipNet.IP.IsLoopback() || ipNet.IP.IsLinkLocalUnicast() {
			continue
		}
		if ip4 := ipNet.IP.To4(); ip4 != nil {
			return ip4
		}
	}
	t.Fatal("no routable IPv4 interface address found -- needed so pion's host-bound gathering sockets (which exclude loopback by default) can reach a local test STUN/TURN server")
	return nil
}

// newTestSTUNServer starts a real RFC 5389 STUN server (Binding
// request/response only -- pion's ICE agent needs nothing else to
// synthesize a srflx candidate), so the black-box test below can prove an
// injected ice_servers STUN URL changes what candidate types actually show
// up in a WHEP answer -- without depending on a real network or an
// external STUN service. Depending on a real public STUN server here would
// be both flaky (network-dependent) and a quiet violation of
// PLAN_GO2RTC.md §3.3①'s traffic gate, which exists specifically so go2rtc
// never talks to third-party STUN on its own. Returns the "stun:host:port"
// URL to inject -- see testReachableIPv4 for why that host is not
// 127.0.0.1 even though the server also listens there (via 0.0.0.0).
func newTestSTUNServer(t testing.TB) string {
	t.Helper()
	conn, err := net.ListenPacket("udp4", "0.0.0.0:0")
	if err != nil {
		t.Fatalf("listen STUN: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	go func() {
		buf := make([]byte, 1500)
		for {
			n, addr, err := conn.ReadFrom(buf)
			if err != nil {
				return // conn closed by t.Cleanup -- ordinary shutdown, not an error to report
			}
			var msg stun.Message
			if _, err := msg.Write(buf[:n]); err != nil || msg.Type != stun.BindingRequest {
				continue
			}
			udpAddr, ok := addr.(*net.UDPAddr)
			if !ok {
				continue
			}
			resp := stun.MustBuild(
				stun.NewTransactionIDSetter(msg.TransactionID),
				stun.BindingSuccess,
				stun.XORMappedAddress{IP: udpAddr.IP, Port: udpAddr.Port},
			)
			_, _ = conn.WriteTo(resp.Raw, addr)
		}
	}()

	_, port, _ := net.SplitHostPort(conn.LocalAddr().String())
	return "stun:" + net.JoinHostPort(testReachableIPv4(t).String(), port)
}

const (
	testTURNUser  = "ice-test-user"
	testTURNPass  = "ice-test-pass"
	testTURNRealm = "go2rtc-ice-test"
)

// newTestTURNServer starts a real pion/turn relay server, so the
// white/grey-box tests below can prove ICETransportPolicyRelay forces an
// actual TURN ALLOCATION end to end -- not just a config field flip, which
// a fake/mocked TURN response could not be distinguished from. Returns the
// "turn:host:port" URL to inject (see testReachableIPv4 for why that host
// is not 127.0.0.1); credentials are the package consts above.
func newTestTURNServer(t testing.TB) string {
	t.Helper()
	reachable := testReachableIPv4(t)
	udpListener, err := net.ListenPacket("udp4", "0.0.0.0:0")
	if err != nil {
		t.Fatalf("listen TURN: %v", err)
	}

	key := turn.GenerateAuthKey(testTURNUser, testTURNRealm, testTURNPass)
	server, err := turn.NewServer(turn.ServerConfig{
		Realm: testTURNRealm,
		AuthHandler: func(ra *turn.RequestAttributes) (string, []byte, bool) {
			if ra.Username != testTURNUser {
				return "", nil, false
			}
			return ra.Username, key, true
		},
		PacketConnConfigs: []turn.PacketConnConfig{
			{
				PacketConn: udpListener,
				RelayAddressGenerator: &turn.RelayAddressGeneratorStatic{
					// RelayAddress is what the server hands BACK to clients
					// as their allocated relay candidate -- it must be
					// reachable by the viewer peer too (same restriction
					// testReachableIPv4 documents), not just by go2rtc.
					RelayAddress: reachable,
					Address:      "0.0.0.0",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("start TURN server: %v", err)
	}
	t.Cleanup(func() { _ = server.Close() })

	_, port, _ := net.SplitHostPort(udpListener.LocalAddr().String())
	return "turn:" + net.JoinHostPort(reachable.String(), port)
}

// postWhepOfferWithHeaders is postWhepOffer (whep_test.go) plus WP2's own
// X-Go2rtc-Ice-* headers, kept local to this file rather than changing
// postWhepOffer's signature -- every WP1 test calling that one already has
// a fixed, working call shape this file has no reason to disturb. The
// client has an explicit timeout (unlike postWhepOffer's use of
// http.DefaultClient) because a misbehaving relay-only gather with no
// reachable TURN server could otherwise hang the whole test binary instead
// of failing the one test that triggered it.
func postWhepOfferWithHeaders(t testing.TB, httpServer *httptest.Server, streamName, offerSDP string, headers map[string]string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, httpServer.URL+"/api/webrtc?src="+streamName, strings.NewReader(offerSDP))
	if err != nil {
		t.Fatalf("create WHEP POST: %v", err)
	}
	req.Header.Set("Content-Type", MimeSDP)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("POST WHEP: %v", err)
	}
	return resp
}

// iceServersHeaderValue hand-builds the X-Go2rtc-Ice-Servers wire form
// rather than json.Marshal-ing a []pion.ICEServer: requestICEOptions
// decodes through pkg/webrtc.UnmarshalICEServers, which has its own
// (deliberately looser, "urls" can be a string or an array) shape --
// round-tripping through the same Go struct on both ends would test
// encoder/decoder symmetry, not the actual wire protocol.
func iceServersHeaderValue(entries ...pion.ICEServer) string {
	var parts []string
	for _, e := range entries {
		urls := make([]string, len(e.URLs))
		for i, u := range e.URLs {
			urls[i] = fmt.Sprintf("%q", u)
		}
		// e.Credential is `any` in pion's own ICEServer (it accepts
		// non-string OAuth credential objects per the WebRTC spec, though
		// this repo only ever uses shared-secret strings) -- its zero value
		// is a nil interface, not "". A direct %q on that produced the
		// literal text "%!q(<nil>)" the first time this test was run,
		// which is not valid JSON and made every test using an ICEServer
		// with no credential fail with a parse error that had nothing to
		// do with what the test was actually checking. The type assertion
		// below is what fixes it: ok is false for nil (or any non-string),
		// which is exactly when an empty credential is correct.
		credential, _ := e.Credential.(string)
		parts = append(parts, fmt.Sprintf(
			`{"urls":[%s],"username":%q,"credential":%q}`,
			strings.Join(urls, ","), e.Username, credential,
		))
	}
	return "[" + strings.Join(parts, ",") + "]"
}

// --- unit tests: requestICEOptions, no network at all -------------------

func TestRequestICEOptions_AbsentHeaders_ZeroValue(t *testing.T) {
	req, err := http.NewRequest(http.MethodPost, "http://go2rtc-ice-test.invalid/api/webrtc", nil)
	if err != nil {
		t.Fatalf("create request: %v", err)
	}
	opts, err := requestICEOptions(req)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if opts.Servers != nil || opts.TransportPolicy != pion.ICETransportPolicyAll {
		t.Fatalf("requestICEOptions with no headers = %+v, want the zero value (nil Servers, TransportPolicy All)", opts)
	}
}

func TestRequestICEOptions_DecodesBothHeaders(t *testing.T) {
	req, err := http.NewRequest(http.MethodPost, "http://go2rtc-ice-test.invalid/api/webrtc", nil)
	if err != nil {
		t.Fatalf("create request: %v", err)
	}
	req.Header.Set(iceServersHeader, iceServersHeaderValue(pion.ICEServer{URLs: []string{"stun:go2rtc-ice-test.invalid:3478"}}))
	req.Header.Set(iceTransportPolicyHeader, "RELAY") // case-insensitive

	opts, err := requestICEOptions(req)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(opts.Servers) != 1 || len(opts.Servers[0].URLs) != 1 || opts.Servers[0].URLs[0] != "stun:go2rtc-ice-test.invalid:3478" {
		t.Fatalf("Servers = %+v, want one entry with that URL", opts.Servers)
	}
	if opts.TransportPolicy != pion.ICETransportPolicyRelay {
		t.Fatalf("TransportPolicy = %v, want Relay", opts.TransportPolicy)
	}
}

func TestRequestICEOptions_MalformedTransportPolicy_Errors(t *testing.T) {
	req, _ := http.NewRequest(http.MethodPost, "http://go2rtc-ice-test.invalid/api/webrtc", nil)
	req.Header.Set(iceTransportPolicyHeader, "not-a-real-policy")
	if _, err := requestICEOptions(req); err == nil {
		t.Fatal("expected an error for an unrecognized transport policy, got nil")
	}
}

func TestRequestICEOptions_MalformedICEServersJSON_Errors(t *testing.T) {
	req, _ := http.NewRequest(http.MethodPost, "http://go2rtc-ice-test.invalid/api/webrtc", nil)
	req.Header.Set(iceServersHeader, "{not valid json")
	if _, err := requestICEOptions(req); err == nil {
		t.Fatal("expected an error for malformed ice_servers JSON, got nil")
	}
}

// --- WP2 regression: no override headers -> host candidates only, exactly
// pre-WP2 behaviour. PLAN_GO2RTC.md WP2: "流量闸不能破" -- this is that
// gate's own regression test. ---------------------------------------------

func TestICE_NoOverrideHeaders_HostCandidatesOnly(t *testing.T) {
	ensureTestWebRTCAPI(t)
	streamName := "ice-regression"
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

	types := candidateTypesIn(string(answerBody))
	if len(types) == 0 {
		t.Fatal("answer carried no candidates at all")
	}
	for _, typ := range types {
		if typ != "host" {
			t.Fatalf("answer carried a non-host candidate (%q) with no ice_servers configured -- "+
				"this is exactly the traffic-gate leak PLAN_GO2RTC.md §3.3① exists to prevent: %s", typ, answerBody)
		}
	}

	// Connect for real and confirm Feedback() agrees: neither half of the
	// selected pair is srflx/relay -- the only two types that would mean an
	// external STUN/TURN service got touched despite no ice_servers being
	// configured, which is the actual thing this regression test guards.
	location := resp.Header.Get("Location")
	resourceID, ok := whepResourceID(location)
	if !ok {
		t.Fatalf("Location %q did not parse as a WHEP resource", location)
	}
	if err = viewerPC.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeAnswer, SDP: string(answerBody)}); err != nil {
		t.Fatalf("set WHEP answer: %v", err)
	}
	waitFor(t, 10*time.Second, func() bool { return viewerPC.ConnectionState() == pion.PeerConnectionStateConnected }, "viewer connected")

	item := whepSessionByID(resourceID)
	if item == nil {
		t.Fatal("resource not registered")
	}
	waitFor(t, 10*time.Second, func() bool {
		fb := item.conn.Feedback()
		return fb.CandidateTypes.Local != "" && fb.CandidateTypes.Remote != ""
	}, "Feedback().CandidateTypes populated")

	fb := item.conn.Feedback()
	// "prflx" (peer-reflexive), not just "host", is accepted here: this
	// dev machine has five simultaneously-active, non-link-local
	// interfaces (10.100.100.233, 10.10.10.3, 192.168.83.1, 192.168.189.1,
	// 192.168.101.9 as of this writing), and Pion legitimately classifies
	// a connectivity check as peer-reflexive whenever it arrives from an
	// address that was not exactly the one signaled -- routine on a
	// multi-homed host, and NOT evidence of STUN/TURN involvement (a
	// peer-reflexive candidate is discovered from the connectivity check
	// itself, never from an external server). srflx/relay are what this
	// test actually needs to rule out.
	acceptable := func(typ string) bool { return typ == "host" || typ == "prflx" }
	if !acceptable(fb.CandidateTypes.Local) || !acceptable(fb.CandidateTypes.Remote) {
		t.Fatalf("Feedback().CandidateTypes = %+v, want both in {host, prflx} with no ice_servers configured -- "+
			"srflx/relay would mean an external STUN/TURN service got touched despite no ice_servers being configured",
			fb.CandidateTypes)
	}
}

// --- WP2 black box: injected ice_servers changes what the answer offers -

// TestICE_InjectedSTUNServer_AnswerGetsSrflxCandidate is PLAN_GO2RTC.md
// WP2's black-box target: "带 ice_servers 的 WHEP 请求,answer 里应出现对应
// 候选类型". A real, local STUN server proves the header actually reached
// pion's ICE agent -- a synthetic/mocked response could not.
func TestICE_InjectedSTUNServer_AnswerGetsSrflxCandidate(t *testing.T) {
	ensureTestWebRTCAPI(t)
	streamName := "ice-stun-inject"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	// Producer setup happens under the loopback-only default (both sides
	// matching, fast and reliable -- see ensureTestWebRTCAPI). Only the WHEP
	// exchange below, whose answer is what's actually under test, needs
	// serverAPI's candidates unrestricted; see withUnrestrictedServerCandidates's
	// own doc comment for why swapping serverAPI here (not before the
	// producer connects) is required, not just tidier.
	newLoopbackProducer(t, httpServer, streamName)
	withUnrestrictedServerCandidates(t)

	stunURL := newTestSTUNServer(t)

	_, offerSDP := newWhepViewer(t)
	headers := map[string]string{
		iceServersHeader: iceServersHeaderValue(pion.ICEServer{URLs: []string{stunURL}}),
	}
	resp := postWhepOfferWithHeaders(t, httpServer, streamName, offerSDP, headers)
	answerBody, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read WHEP answer: %v", err)
	}
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("WHEP POST status=%d body=%s", resp.StatusCode, answerBody)
	}

	types := candidateTypesIn(string(answerBody))
	if !containsType(types, "host") {
		t.Fatalf("answer lost its host candidates just from injecting a STUN server (policy is still \"all\"): %v", types)
	}
	if !containsType(types, "srflx") {
		t.Fatalf("answer has no srflx candidate despite an injected, reachable STUN server -- "+
			"the ice_servers header did not reach pion's ICE agent. types=%v\nanswer=%s", types, answerBody)
	}
}

// --- WP2 white box: ICETransportPolicy: relay produces no host candidate

// TestICE_TransportPolicyRelay_ProducesNoHostCandidates is PLAN_GO2RTC.md
// WP2's white-box target: "ICETransportPolicy: relay 时不产出 host 候选".
// A real local TURN server is used (rather than an unreachable one) so a
// pass here proves relay actually works end to end, not merely that host
// candidates got suppressed while nothing usable replaced them.
func TestICE_TransportPolicyRelay_ProducesNoHostCandidates(t *testing.T) {
	ensureTestWebRTCAPI(t)
	streamName := "ice-relay-policy"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	newLoopbackProducer(t, httpServer, streamName)

	// Same incompatibility withUnrestrictedServerCandidates was introduced
	// for, applied to the relay tests too (2026-09-10). A TURN relay
	// candidate is allocated at the TURN server's own address, and
	// newTestTURNServer deliberately does NOT bind loopback (see its doc
	// comment: on Windows a socket bound to a LAN interface cannot use
	// 127.0.0.1 as a destination). Under the loopback-only default that
	// relay candidate is filtered away, so this test's own
	// "produced no relay candidate either" assertion fires -- on Windows.
	// On Linux it passed, which is why it was missed: the loopback fix was
	// verified on .88 only.
	//
	// Ordering: after newLoopbackProducer (which must really connect),
	// before the POST whose answer this test inspects. The viewer below is
	// never connected -- only its offer SDP is used -- so the disjoint
	// candidate-set hazard in this helper's doc comment does not apply.
	withUnrestrictedServerCandidates(t)

	turnURL := newTestTURNServer(t)

	_, offerSDP := newWhepViewer(t)
	headers := map[string]string{
		iceServersHeader: iceServersHeaderValue(pion.ICEServer{
			URLs: []string{turnURL}, Username: testTURNUser, Credential: testTURNPass,
		}),
		iceTransportPolicyHeader: "relay",
	}
	resp := postWhepOfferWithHeaders(t, httpServer, streamName, offerSDP, headers)
	answerBody, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read WHEP answer: %v", err)
	}
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("WHEP POST status=%d body=%s", resp.StatusCode, answerBody)
	}

	types := candidateTypesIn(string(answerBody))
	if containsType(types, "host") {
		t.Fatalf("ICETransportPolicy: relay still produced a host candidate: %v\nanswer=%s", types, answerBody)
	}
	if !containsType(types, "relay") {
		t.Fatalf("ICETransportPolicy: relay produced no relay candidate either -- "+
			"the injected TURN server was never used. types=%v\nanswer=%s", types, answerBody)
	}
}

// --- WP2 grey box: Feedback() agrees with what Pion actually selected ---

// TestICE_TransportPolicyRelay_FeedbackMatchesActualSelectedPair is
// PLAN_GO2RTC.md WP2's grey-box target: "真 pion peer 连上后 Feedback()
// 报告的候选类型与实际选中的一致". Ground truth is read directly off Pion's
// own ICETransport.GetSelectedCandidatePair -- NOT through Conn.Feedback()
// -- so this test cannot pass merely because both readings share a bug.
func TestICE_TransportPolicyRelay_FeedbackMatchesActualSelectedPair(t *testing.T) {
	ensureTestWebRTCAPI(t)
	streamName := "ice-relay-feedback"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	newLoopbackProducer(t, httpServer, streamName)

	// See the same call in TestICE_TransportPolicyRelay_ProducesNoHostCandidates
	// above: the relay candidate lives at the TURN server's non-loopback
	// address, so the loopback-only default filters away the very thing
	// this test waits to connect through. Unlike that test, this one does
	// drive a real connection, and it works because the viewer only needs
	// to REACH the relay address -- its own gathering staying loopback-only
	// does not prevent that.
	withUnrestrictedServerCandidates(t)

	turnURL := newTestTURNServer(t)

	viewerPC, offerSDP := newWhepViewer(t)
	headers := map[string]string{
		iceServersHeader: iceServersHeaderValue(pion.ICEServer{
			URLs: []string{turnURL}, Username: testTURNUser, Credential: testTURNPass,
		}),
		iceTransportPolicyHeader: "relay",
	}
	resp := postWhepOfferWithHeaders(t, httpServer, streamName, offerSDP, headers)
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
	waitFor(t, 15*time.Second, func() bool { return viewerPC.ConnectionState() == pion.PeerConnectionStateConnected }, "viewer connected through TURN relay")

	item := whepSessionByID(resourceID)
	if item == nil {
		t.Fatal("resource not registered")
	}

	waitFor(t, 10*time.Second, func() bool {
		pair, _ := item.pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
		return pair != nil
	}, "Pion selected a candidate pair")
	pair, err := item.pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	if err != nil || pair == nil {
		t.Fatalf("GetSelectedCandidatePair: pair=%v err=%v", pair, err)
	}

	fb := item.conn.Feedback()
	if fb.CandidateTypes.Local != pair.Local.Typ.String() {
		t.Fatalf("Feedback().CandidateTypes.Local=%q, Pion's actual selected pair.Local.Typ=%q -- structured field disagrees with ground truth",
			fb.CandidateTypes.Local, pair.Local.Typ.String())
	}
	if fb.CandidateTypes.Remote != pair.Remote.Typ.String() {
		t.Fatalf("Feedback().CandidateTypes.Remote=%q, Pion's actual selected pair.Remote.Typ=%q -- structured field disagrees with ground truth",
			fb.CandidateTypes.Remote, pair.Remote.Typ.String())
	}
	// The whole point of forcing relay: go2rtc's OWN half of the selected
	// pair really is "relay", not merely "not host".
	if fb.CandidateTypes.Local != "relay" {
		t.Fatalf("ICETransportPolicy: relay was set, but go2rtc's own selected candidate type is %q, not relay", fb.CandidateTypes.Local)
	}
}

// --- WP2 white box: malformed override headers fail the request, not the
// traffic gate --------------------------------------------------------

func TestICE_MalformedTransportPolicyHeader_RejectsRequest(t *testing.T) {
	ensureTestWebRTCAPI(t)
	streamName := "ice-bad-policy-header"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	newLoopbackProducer(t, httpServer, streamName)

	_, offerSDP := newWhepViewer(t)
	headers := map[string]string{iceTransportPolicyHeader: "not-a-real-policy"}
	resp := postWhepOfferWithHeaders(t, httpServer, streamName, offerSDP, headers)
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("malformed %s status=%d body=%s, want 400", iceTransportPolicyHeader, resp.StatusCode, body)
	}
}

func TestICE_MalformedICEServersHeader_RejectsRequest(t *testing.T) {
	ensureTestWebRTCAPI(t)
	streamName := "ice-bad-servers-header"
	httpServer := httptest.NewServer(newTestMux())
	defer httpServer.Close()

	newLoopbackProducer(t, httpServer, streamName)

	_, offerSDP := newWhepViewer(t)
	headers := map[string]string{iceServersHeader: "{not valid json"}
	resp := postWhepOfferWithHeaders(t, httpServer, streamName, offerSDP, headers)
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("malformed %s status=%d body=%s, want 400", iceServersHeader, resp.StatusCode, body)
	}
}
