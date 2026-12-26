package webrtc

import (
	"fmt"
	"regexp"
	"strings"
	"sync"
	"testing"

	"github.com/pion/interceptor"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// transportCCExtURI is the header extension advertised for send-side BWE.
// See RFC draft-holmer-rmcat-transport-wide-cc-extensions-01.
const transportCCExtURI = "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01"

// rtcpFBTransportCC matches an "a=rtcp-fb:<pt> transport-cc" line regardless
// of which payload type won negotiation, so the test doesn't hardcode one.
var rtcpFBTransportCC = regexp.MustCompile(`a=rtcp-fb:\d+ transport-cc`)

// clientRecvOnlyVideoOffer builds a browser-like SDP offer for a single
// recvonly video m= line, through a real pion client API rather than a
// hand-written SDP fixture -- see client_test.go's TestClient for the same
// approach applied to an answer. It reuses go2rtc's own RegisterDefaultCodecs
// so the offer's payload types and rtcp-fb lines match what the server side
// expects to negotiate against.
func clientRecvOnlyVideoOffer(t *testing.T) string {
	t.Helper()

	m := &webrtc.MediaEngine{}
	require.NoError(t, RegisterDefaultCodecs(m))

	i := &interceptor.Registry{}
	require.NoError(t, webrtc.ConfigureTWCCHeaderExtensionSender(m, i))
	require.NoError(t, webrtc.RegisterDefaultInterceptors(m, i))

	clientAPI := webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithInterceptorRegistry(i))
	pc, err := clientAPI.NewPeerConnection(webrtc.Configuration{})
	require.NoError(t, err)
	t.Cleanup(func() { _ = pc.Close() })

	_, err = pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{
		Direction: webrtc.RTPTransceiverDirectionRecvonly,
	})
	require.NoError(t, err)

	offer, err := pc.CreateOffer(nil)
	require.NoError(t, err)
	require.NoError(t, pc.SetLocalDescription(offer))

	return offer.SDP
}

func TestServerAPIAnswerAdvertisesTransportCC(t *testing.T) {
	api, err := NewServerAPI("", "", nil, BWE{})
	require.NoError(t, err)

	conn, err := api.NewServerConn(webrtc.Configuration{})
	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.Close() })

	require.NoError(t, conn.SetOffer(clientRecvOnlyVideoOffer(t)))

	answer, err := conn.GetAnswer()
	require.NoError(t, err)

	assert.True(t, rtcpFBTransportCC.MatchString(answer),
		"answer missing an \"a=rtcp-fb:<pt> transport-cc\" line:\n%s", answer)
	assert.True(t, strings.Contains(answer, transportCCExtURI),
		"answer missing the transport-cc extmap:\n%s", answer)
}

func TestServerConnBindsEstimator(t *testing.T) {
	// A non-default value, so a pass here can't be confused with the zero
	// value Feedback() would return if the estimator were never captured.
	api, err := NewServerAPI("", "", nil, BWE{Initial: 3_000_000})
	require.NoError(t, err)

	conn, err := api.NewServerConn(webrtc.Configuration{})
	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.Close() })

	require.NotNil(t, conn.bwe, "estimator was not bound onto the Conn")
	assert.Equal(t, 3_000_000, conn.Feedback().TargetBitrate)
}

func TestBWEDisableRestoresUpstream(t *testing.T) {
	api, err := NewServerAPI("", "", nil, BWE{Disable: true})
	require.NoError(t, err)

	conn, err := api.NewServerConn(webrtc.Configuration{})
	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.Close() })

	// This is the only observable difference Disable makes. It is tempting to
	// also assert the answer has no transport-cc extmap, but that assertion
	// would be false: webrtc.RegisterDefaultInterceptors (called unconditionally
	// in NewServerAPI, exactly like upstream) pulls in pion's
	// ConfigureTWCCSenderWithOptions for receive-side TWCC report generation,
	// which registers the very same header extension on the MediaEngine and
	// mutates every registered codec's RTCPFeedback to include "transport-cc" --
	// regardless of whether our own cc/gcc interceptor (registerBWE) ran at all.
	// Confirmed by probing a from-scratch MediaEngine whose codec table never
	// mentioned transport-cc: the answer still carried both the rtcp-fb line and
	// the extmap, from RegisterDefaultInterceptors alone. So SDP content cannot
	// distinguish "BWE disabled" from "BWE enabled" -- only conn.bwe/Feedback()
	// can, which is what this test checks.
	require.Nil(t, conn.bwe)
	assert.Equal(t, 0, conn.Feedback().TargetBitrate)
}

func TestBWEUnknownPacerFails(t *testing.T) {
	_, err := NewServerAPI("", "", nil, BWE{Pacer: "nope"})
	assert.Error(t, err)
}

// TestSerializedCreateKeepsEstimatorsDistinct guards the one reason createMu
// exists: pion's cc factory hands back estimators through a registry-wide
// callback with no PeerConnection identity attached, so concurrent creation
// without serialization can hand one viewer another viewer's estimator.
func TestSerializedCreateKeepsEstimatorsDistinct(t *testing.T) {
	api, err := NewServerAPI("", "", nil, BWE{})
	require.NoError(t, err)

	const n = 8

	var wg sync.WaitGroup
	var mu sync.Mutex
	seen := make(map[string]bool, n)

	for range n {
		wg.Add(1)
		go func() {
			defer wg.Done()

			conn, err := api.NewServerConn(webrtc.Configuration{})
			if !assert.NoError(t, err) {
				return
			}
			t.Cleanup(func() { _ = conn.Close() })

			if !assert.NotNil(t, conn.bwe) {
				return
			}

			ptr := fmt.Sprintf("%p", conn.bwe)

			mu.Lock()
			defer mu.Unlock()
			assert.False(t, seen[ptr], "estimator pointer %s seen twice -- createMu did not keep creations serialized", ptr)
			seen[ptr] = true
		}()
	}

	wg.Wait()

	assert.Len(t, seen, n)
}
