package datasession

// datasession_test.go covers what createHandler can prove WITHOUT a real
// PeerConnection: max_sessions/scope validation both short-circuit (by
// construction -- see createHandler's own ordering) before webrtc.
// NewDataPeerConnection is ever called, so these tests need no serverAPI/
// pionConf setup at all (unlike internal/webrtc's own whep_test.go, which
// has to bootstrap a loopback-only pion API for exactly that reason). The
// REAL end-to-end proof -- a genuine browser-shaped client negotiating a
// full data session against a running go2rtc process -- is
// PLAN_GO2RTC_DATA.md §2.6's real-transport e2e harness, deliberately not
// reproduced here a second time as an in-process fake.

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// withTestModuleState saves and restores every package-level var Init would
// otherwise set, so tests never depend on run order or leak state into each
// other (the same discipline internal/webrtc's own ensureTestWebRTCAPI/
// withUnrestrictedServerCandidates use for their package's globals).
func withTestModuleState(t *testing.T, sources map[string]sourceKind, maxSessions int) {
	t.Helper()
	previousSources, previousMax := moduleSources, moduleMaxSessions
	previousCount := activeSessionsCount.Load()
	moduleSources = sources
	moduleMaxSessions = maxSessions
	activeSessionsCount.Store(0)
	t.Cleanup(func() {
		moduleSources, moduleMaxSessions = previousSources, previousMax
		activeSessionsCount.Store(previousCount)
	})
}

func TestCreateHandlerRejectsNonPOST(t *testing.T) {
	withTestModuleState(t, testSources(), defaultMaxSessions)
	recorder := httptest.NewRecorder()
	createHandler(recorder, httptest.NewRequest(http.MethodGet, "/api/datasession", nil))
	if recorder.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET /api/datasession = %d, want 405", recorder.Code)
	}
}

func TestCreateHandlerRejectsInvalidJSON(t *testing.T) {
	withTestModuleState(t, testSources(), defaultMaxSessions)
	recorder := httptest.NewRecorder()
	createHandler(recorder, httptest.NewRequest(http.MethodPost, "/api/datasession", strings.NewReader("not json")))
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("invalid JSON body = %d, want 400", recorder.Code)
	}
}

func TestCreateHandlerRejectsMissingOffer(t *testing.T) {
	withTestModuleState(t, testSources(), defaultMaxSessions)
	recorder := httptest.NewRecorder()
	body := `{"offer":"","scope":{"entries":[]}}`
	createHandler(recorder, httptest.NewRequest(http.MethodPost, "/api/datasession", strings.NewReader(body)))
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("missing offer = %d, want 400", recorder.Code)
	}
}

func TestCreateHandlerRejectsInvalidScopeAndNeverEchoesThePath(t *testing.T) {
	withTestModuleState(t, testSources(), defaultMaxSessions)
	recorder := httptest.NewRecorder()
	// An absolute path -- validateScope must refuse this before any
	// PeerConnection work happens.
	body := `{"offer":"v=0","scope":{"entries":[{"key":"rec:x","kind":"media","source":"recordings","path":"D:\\cctv\\secret.mkv"}]}}`
	createHandler(recorder, httptest.NewRequest(http.MethodPost, "/api/datasession", strings.NewReader(body)))
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("invalid scope = %d, want 400", recorder.Code)
	}
	if strings.Contains(recorder.Body.String(), "cctv") || strings.Contains(recorder.Body.String(), "secret") {
		t.Fatalf("response body echoed the path: %q", recorder.Body.String())
	}
}

func TestCreateHandlerReturns503WhenMaxSessionsIsReached(t *testing.T) {
	withTestModuleState(t, testSources(), 2)
	if !acquireSessionSlot() || !acquireSessionSlot() {
		t.Fatal("could not fill the session pool for this test")
	}
	defer func() { releaseSessionSlot(); releaseSessionSlot() }()

	recorder := httptest.NewRecorder()
	body := `{"offer":"v=0","scope":{"entries":[{"key":"rec:x","kind":"media","source":"recordings","path":"clip.mkv"}]}}`
	createHandler(recorder, httptest.NewRequest(http.MethodPost, "/api/datasession", strings.NewReader(body)))
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("max_sessions reached = %d, want 503", recorder.Code)
	}
}

func TestAcquireAndReleaseSessionSlotRoundTrip(t *testing.T) {
	withTestModuleState(t, testSources(), 1)
	if !acquireSessionSlot() {
		t.Fatal("first acquire should succeed")
	}
	if acquireSessionSlot() {
		t.Fatal("second acquire should fail once max_sessions is reached")
	}
	releaseSessionSlot()
	if !acquireSessionSlot() {
		t.Fatal("acquire should succeed again after release")
	}
	if got := ActiveSessions(); got != 1 {
		t.Fatalf("ActiveSessions() = %d, want 1", got)
	}
}

func TestAcquireSessionSlotIsSafeUnderConcurrentCallers(t *testing.T) {
	withTestModuleState(t, testSources(), 4)
	var wg sync.WaitGroup
	successes := make(chan struct{}, 64)
	for i := 0; i < 64; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if acquireSessionSlot() {
				successes <- struct{}{}
			}
		}()
	}
	wg.Wait()
	close(successes)
	count := 0
	for range successes {
		count++
	}
	if count != 4 {
		t.Fatalf("%d of 64 concurrent acquires succeeded, want exactly 4 (max_sessions)", count)
	}
}

func TestResourceHandlerReturns404ForAnEmptyID(t *testing.T) {
	recorder := httptest.NewRecorder()
	resourceHandler(recorder, httptest.NewRequest(http.MethodGet, "/api/datasession/", nil))
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("empty resource id = %d, want 404", recorder.Code)
	}
}

func TestResourceHandlerReturns404ForAnUnknownID(t *testing.T) {
	recorder := httptest.NewRecorder()
	resourceHandler(recorder, httptest.NewRequest(http.MethodGet, "/api/datasession/does-not-exist", nil))
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("unknown resource id = %d, want 404", recorder.Code)
	}
}
