package datasession

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/opra"
	pion "github.com/pion/webrtc/v4"
)

// connectThreeChannelPair builds a real loopback PeerConnection pair wired with
// wireDataChannels and returns both sides plus the sessionHolder.
func connectThreeChannelPair(t *testing.T, catalog *Catalog) (clientPC, serverPC *pion.PeerConnection, ctrl, media, img *pion.DataChannel, holder *sessionHolder, ctrlMsgs chan map[string]any) {
	t.Helper()
	var err error
	clientPC, err = pion.NewPeerConnection(pion.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	serverPC, err = pion.NewPeerConnection(pion.Configuration{})
	if err != nil {
		_ = clientPC.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = clientPC.Close(); _ = serverPC.Close() })

	ctrl, _ = clientPC.CreateDataChannel("opra-control", nil)
	unordered := false
	media, _ = clientPC.CreateDataChannel("opra-media", &pion.DataChannelInit{Ordered: &unordered})
	img, _ = clientPC.CreateDataChannel("opra-image", nil)

	ctrlMsgs = make(chan map[string]any, 128)
	ctrl.OnMessage(func(m pion.DataChannelMessage) {
		var v map[string]any
		if json.Unmarshal(m.Data, &v) == nil {
			ctrlMsgs <- v
		}
	})

	holder = &sessionHolder{}
	wireDataChannels(serverPC, catalog, holder, func() {})
	t.Cleanup(holder.close)

	offer, err := clientPC.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = clientPC.SetLocalDescription(offer)
	<-pion.GatheringCompletePromise(clientPC)
	_ = serverPC.SetRemoteDescription(*clientPC.LocalDescription())
	answer, err := serverPC.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = serverPC.SetLocalDescription(answer)
	<-pion.GatheringCompletePromise(serverPC)
	_ = clientPC.SetRemoteDescription(*serverPC.LocalDescription())

	deadline := time.After(10 * time.Second)
	for {
		select {
		case m := <-ctrlMsgs:
			if m["type"] == "HELLO" {
				return
			}
		case <-deadline:
			t.Fatal("timed out waiting for HELLO")
		}
	}
}

// Regression test for H3: wireDataChannels must size per-session imageSlots to
// cap(moduleImageSemaphore)+1, NOT len(moduleImageSemaphore)+1 (which is 1 when idle).
func TestWireDataChannelsUsesSemaphoreCapacityNotLen(t *testing.T) {
	prev := moduleImageSemaphore
	moduleImageSemaphore = make(chan struct{}, 4) // len=0, cap=4
	t.Cleanup(func() { moduleImageSemaphore = prev })

	catalog := NewCatalog(nil, nil, nil, newImageCache(1<<20), moduleImageSemaphore)
	_, _, _, _, _, holder, _ := connectThreeChannelPair(t, catalog)

	holder.mu.Lock()
	s := holder.s
	holder.mu.Unlock()
	if s == nil {
		t.Fatal("session was not constructed")
	}
	want := cap(moduleImageSemaphore) + 1
	if got := cap(s.imageSlots); got != want {
		t.Fatalf("cap(session.imageSlots) = %d, want %d (cap(moduleImageSemaphore)+1)", got, want)
	}
}

// Regression test for H2: if sessionHolder.close() runs BEFORE sessionHolder.set(s),
// the late-arriving session must be closed immediately instead of leaking.
func TestSessionHolderCloseBeforeSetClosesLateSession(t *testing.T) {
	pc, err := pion.NewPeerConnection(pion.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	c, _ := pc.CreateDataChannel("opra-control", nil)
	m, _ := pc.CreateDataChannel("opra-media", nil)
	i, _ := pc.CreateDataChannel("opra-image", nil)
	s := newSession(c, m, i, NewCatalog(nil, nil, nil, newImageCache(1<<20), make(chan struct{}, 1)), 2)

	var holder sessionHolder
	holder.close()
	holder.set(s)

	select {
	case <-s.done:
	case <-time.After(1 * time.Second):
		t.Fatal("late session passed to holder.set() after holder.close() was never closed")
	}
}

// Regression test for H2: duplicate DataChannel labels after session construction
// must be closed and MUST NOT overwrite or construct a second session.
func TestWireDataChannelsClosesDuplicateChannelAfterBuilt(t *testing.T) {
	prev := moduleImageSemaphore
	moduleImageSemaphore = make(chan struct{}, 2)
	t.Cleanup(func() { moduleImageSemaphore = prev })

	catalog := NewCatalog(nil, nil, nil, newImageCache(1<<20), moduleImageSemaphore)
	clientPC, _, _, _, _, holder, _ := connectThreeChannelPair(t, catalog)

	holder.mu.Lock()
	firstSession := holder.s
	holder.mu.Unlock()

	dupClosed := make(chan struct{}, 1)
	dup, err := clientPC.CreateDataChannel("opra-control", nil)
	if err != nil {
		t.Fatal(err)
	}
	dup.OnClose(func() {
		select {
		case dupClosed <- struct{}{}:
		default:
		}
	})

	select {
	case <-dupClosed:
	case <-time.After(3 * time.Second):
		t.Fatal("duplicate opra-control channel was not closed by server")
	}

	holder.mu.Lock()
	afterSession := holder.s
	holder.mu.Unlock()
	if afterSession != firstSession {
		t.Fatal("duplicate opra-control channel overwrote the existing session")
	}
}

// Regression test for M2: missing IMAGE key must return unified error code "not_found"
// (not "not-found").
func TestSessionImageNotFoundUsesUnderscoreCode(t *testing.T) {
	prev := moduleImageSemaphore
	moduleImageSemaphore = make(chan struct{}, 2)
	t.Cleanup(func() { moduleImageSemaphore = prev })

	catalog := NewCatalog(nil, nil, nil, newImageCache(1<<20), moduleImageSemaphore)
	_, _, ctrl, _, _, _, ctrlMsgs := connectThreeChannelPair(t, catalog)

	req, _ := opra.Control{V: opra.Version, Type: opra.Image, RequestID: 77, Key: "thumb:missing", Width: 240}.Encode()
	if err := ctrl.SendText(string(req)); err != nil {
		t.Fatal(err)
	}

	select {
	case m := <-ctrlMsgs:
		if m["type"] != "ERROR" || m["code"] != "not_found" || m["requestId"].(float64) != 77 {
			t.Fatalf("got control message %v, want ERROR code=not_found requestId=77", m)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for ERROR")
	}
}

// Regression test for M2: excess concurrent IMAGE requests beyond the per-session
// pending cap must be rejected immediately with ERROR code="busy" instead of spawning
// unbounded goroutines.
func TestSessionImageFloodReturnsBusyImmediately(t *testing.T) {
	prev := moduleImageSemaphore
	moduleImageSemaphore = make(chan struct{}, 2)
	t.Cleanup(func() { moduleImageSemaphore = prev })

	unblock := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-unblock:
		case <-r.Context().Done():
		}
		http.Error(w, "done", http.StatusNotFound)
	}))
	t.Cleanup(func() { close(unblock); srv.Close() })

	src, err := newHTTPImageSource(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	entries := []ScopeEntry{{
		Key:    "poster:0123456789abcdef0123456789abcdef",
		Kind:   "image",
		Source: "jellyfin",
		Path:   "/Items/0123456789abcdef0123456789abcdef/Images/Primary",
	}}
	catalog := NewCatalog(entries, nil, map[string]*httpImageSource{"jellyfin": src}, newImageCache(1<<20), moduleImageSemaphore)
	_, _, ctrl, _, _, _, ctrlMsgs := connectThreeChannelPair(t, catalog)

	// Send 32 concurrent IMAGE requests while the upstream is blocked; cap is max(16, cap*4).
	for i := uint32(1); i <= 32; i++ {
		req, _ := opra.Control{V: opra.Version, Type: opra.Image, RequestID: i, Key: entries[0].Key, Width: 240}.Encode()
		if err := ctrl.SendText(string(req)); err != nil {
			t.Fatal(err)
		}
	}

	busyCount := 0
	deadline := time.After(2 * time.Second)
	for busyCount == 0 {
		select {
		case m := <-ctrlMsgs:
			if m["type"] == "ERROR" && m["code"] == "busy" {
				busyCount++
			}
		case <-deadline:
			t.Fatal("expected immediate ERROR code=busy when pending IMAGE requests exceed per-session bound")
		}
	}
}

// Regression test for M2: sendImage must send an ERROR control message if encoding
// or writing to opra-image fails, instead of silently dropping the request.
func TestSessionSendImageFailureSendsError(t *testing.T) {
	prev := moduleImageSemaphore
	moduleImageSemaphore = make(chan struct{}, 2)
	t.Cleanup(func() { moduleImageSemaphore = prev })

	catalog := NewCatalog(nil, nil, nil, newImageCache(1<<20), moduleImageSemaphore)
	_, _, _, _, _, holder, ctrlMsgs := connectThreeChannelPair(t, catalog)

	holder.mu.Lock()
	s := holder.s
	holder.mu.Unlock()

	// Oversized payload (> opra.MaxRead) makes opra.EncodeFrame fail deterministically
	// while opra-control is still open.
	oversized := make([]byte, opra.MaxRead+1)
	s.sendImage(99, oversized)

	select {
	case m := <-ctrlMsgs:
		if m["type"] != "ERROR" || m["requestId"].(float64) != 99 {
			t.Fatalf("got %v, want ERROR for requestId 99", m)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("sendImage silently returned without sending ERROR on frame failure")
	}
}

// Regression test for M2: streamSink.Init and streamSink.Part must propagate
// sendMap errors instead of continuing to emit orphaned binary frames.
func TestStreamSinkInitAndPartPropagateControlSendError(t *testing.T) {
	prev := moduleImageSemaphore
	moduleImageSemaphore = make(chan struct{}, 2)
	t.Cleanup(func() { moduleImageSemaphore = prev })

	catalog := NewCatalog(nil, nil, nil, newImageCache(1<<20), moduleImageSemaphore)
	_, _, _, clientMedia, _, holder, _ := connectThreeChannelPair(t, catalog)

	mediaGotFrame := make(chan struct{}, 1)
	clientMedia.OnMessage(func(m pion.DataChannelMessage) {
		select {
		case mediaGotFrame <- struct{}{}:
		default:
		}
	})

	// Build an isolated session sharing the live media channel but an unconnected control
	// channel so control.SendText deterministically returns an error without racing wireDataChannels' onOpen.
	dummyPC, err := pion.NewPeerConnection(pion.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer dummyPC.Close()
	unopenedCtrl, err := dummyPC.CreateDataChannel("unopened", nil)
	if err != nil {
		t.Fatal(err)
	}

	holder.mu.Lock()
	liveSession := holder.s
	holder.mu.Unlock()
	testSession := newSession(unopenedCtrl, liveSession.media, liveSession.image, liveSession.catalog, 1)
	t.Cleanup(testSession.close)

	sink := &streamSink{s: testSession, ctx: t.Context(), id: 5, started: time.Now()}
	if err := sink.Init("video/mp4", []byte{1, 2, 3, 4}); err == nil {
		t.Fatal("streamSink.Init returned nil when SINIT send failed")
	}
	if err := sink.Part(0, "rec:a", 0, 0); err == nil {
		t.Fatal("streamSink.Part returned nil when SPART send failed")
	}

	select {
	case <-mediaGotFrame:
		t.Fatal("streamSink.Init emitted orphaned binary frames after SINIT failed")
	case <-time.After(150 * time.Millisecond):
	}
}

// Sanity helper check for non-empty error body formatting.
var _ = strings.Contains
