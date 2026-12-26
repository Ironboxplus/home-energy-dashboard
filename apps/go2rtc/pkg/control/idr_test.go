package control

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

// PLAN_CAMERA.md §6.2.3④: any one viewer's PLI should force an IDR, but a
// buggy or hostile client sending a PLI storm must not turn into an IDR
// storm -- minimum 1s between two applied forced IDRs, once a viewer's
// early budget (idr.go's doc comment) is spent.

var epoch = time.Date(2026, 9, 8, 12, 0, 0, 0, time.UTC)

func TestIDRLimiter_FirstRequestPerViewerAlwaysAllowed(t *testing.T) {
	l := NewIDRLimiter()
	if !l.Allow(epoch, "viewer-1") {
		t.Fatalf("the very first request for a viewer must always trigger an IDR")
	}
}

// Exhausts one viewer's entire early budget in immediate succession -- all
// of it must go through the global gate untouched, this is the mechanism
// that makes the fix below robust to an undelivered initial IDR.
func TestIDRLimiter_EarlyBudgetBypassesGlobalGate(t *testing.T) {
	l := NewIDRLimiter()
	for i := 0; i < l.earlyBudget; i++ {
		now := epoch.Add(time.Duration(i) * time.Millisecond) // all well within 1s of each other
		if !l.Allow(now, "viewer-1") {
			t.Fatalf("request %d is within the early budget (%d) and must bypass the global gate", i, l.earlyBudget)
		}
	}
}

// This is the test that pins the actual bug: an initial IDR is requested
// (and, per the real incident, may not even reach the viewer's decoder --
// this limiter cannot know that either way), and the SAME viewer's very
// next request -- its first PLI, arriving well within the global 1s gate
// -- must still be allowed. A boolean "already sent this viewer a
// keyframe" gate would fail this test exactly as the real bug did; the
// early-budget design passes it because budget consumption does not
// depend on whether an earlier request in that budget was ever delivered
// or decoded (camd cannot observe that).
func TestIDRLimiter_InitialIDRUndelivered_FirstPLIStillAllowedImmediately(t *testing.T) {
	l := NewIDRLimiter()
	if !l.Allow(epoch, "viewer-1") {
		t.Fatalf("initial IDR request must be allowed")
	}
	// The viewer's decoder never showed anything for this (simulating the
	// real "sent but undelivered" failure) -- its browser sends a PLI
	// 150ms later, well inside the global 1s gate.
	pliAt := epoch.Add(150 * time.Millisecond)
	if !l.Allow(pliAt, "viewer-1") {
		t.Fatalf("a same-viewer PLI arriving 150ms after an initial IDR request must still be allowed " +
			"(this is the exact real-incident scenario: the initial IDR was requested but not delivered, " +
			"and the viewer's own recovery PLI must not be blocked by the global gate)")
	}
}

// Once a viewer's early budget is fully spent, further requests from that
// SAME viewer fall back to the global minInterval gate -- the storm
// protection the limiter exists for is preserved for a stabilized viewer.
func TestIDRLimiter_PLIStormAfterBudgetExhausted_StillLimited(t *testing.T) {
	l := NewIDRLimiter()
	now := epoch
	for i := 0; i < l.earlyBudget; i++ {
		if !l.Allow(now, "viewer-1") {
			t.Fatalf("request %d should still be within the early budget", i)
		}
		now = now.Add(time.Millisecond)
	}
	// Budget is spent. The next request, still within 1s of the last
	// applied IDR, must be rejected.
	if l.Allow(now.Add(500*time.Millisecond), "viewer-1") {
		t.Fatalf("a PLI storm arriving after the early budget is spent, within 1s of the last applied IDR, must be dropped")
	}
	// A rejected request must not push the deadline out (see
	// TestIDRLimiter_RejectedRequestsDoNotResetTheGlobalClock below for the
	// full version of this property).
	if !l.Allow(now.Add(time.Second), "viewer-1") {
		t.Fatalf("a request exactly 1s after the last applied IDR must be allowed")
	}
}

func TestIDRLimiter_RejectedRequestsDoNotResetTheGlobalClock(t *testing.T) {
	l := NewIDRLimiter()
	now := epoch
	for i := 0; i < l.earlyBudget; i++ {
		l.Allow(now, "viewer-1")
		now = now.Add(time.Millisecond)
	}
	lastApplied := now // approx -- the budget-exhausting call above set l.last near here
	// Both of these are within 1s of lastApplied, not of each other -- a
	// rejected request must not push the deadline further out (that would
	// let a fast enough storm suppress every IDR forever).
	l.Allow(lastApplied.Add(300*time.Millisecond), "viewer-1")
	if l.Allow(lastApplied.Add(900*time.Millisecond), "viewer-1") {
		t.Fatalf("a rejected request must not reset the 1s window")
	}
	if !l.Allow(lastApplied.Add(time.Second), "viewer-1") {
		t.Fatalf("the window must still be measured from the original applied IDR")
	}
}

// A new viewer's early budget must be independent of another viewer's
// state -- an exhausted, rate-limited viewer A must not block viewer B's
// own early requests, and vice versa the global `last` that A's grants
// advance must not let A "spend" B's budget.
func TestIDRLimiter_DifferentViewersHaveIndependentBudgets(t *testing.T) {
	l := NewIDRLimiter()
	now := epoch
	for i := 0; i < l.earlyBudget; i++ {
		if !l.Allow(now, "viewer-A") {
			t.Fatalf("viewer-A request %d should be within its own early budget", i)
		}
	}
	// viewer-A is now exhausted and gated for the next second. viewer-B,
	// arriving in the very same instant, must still get its own full
	// budget regardless of viewer-A's state or the global `last` viewer-A
	// just advanced.
	for i := 0; i < l.earlyBudget; i++ {
		if !l.Allow(now, "viewer-B") {
			t.Fatalf("viewer-B request %d should be within its own independent early budget, unaffected by viewer-A", i)
		}
	}
}

// Forget releases a departed viewer's tracked state so a long-running camd
// process serving many short-lived viewers does not grow this map without
// bound (every session ID is a fresh random value, never reused).
func TestIDRLimiter_ForgetReleasesViewerState(t *testing.T) {
	l := NewIDRLimiter()
	now := epoch
	for i := 0; i < l.earlyBudget; i++ {
		l.Allow(now, "viewer-1")
	}
	if len(l.remaining) != 1 {
		t.Fatalf("expected exactly one tracked viewer before Forget, got %d", len(l.remaining))
	}
	l.Forget("viewer-1")
	if _, ok := l.remaining["viewer-1"]; ok {
		t.Fatalf("Forget must remove the viewer's tracked entry")
	}
	// Re-using the same ID after Forget (never happens in practice --
	// session IDs are never reused -- but the limiter must not misbehave
	// if it did) starts a fresh full budget again, independent of the
	// global gate state left behind by the earlier viewer.
	if !l.Allow(now.Add(500*time.Millisecond), "viewer-1") {
		t.Fatalf("after Forget, the same viewer ID must be treated as brand new with a full early budget")
	}
}

func TestIDRLimiter_TrackedViewers_ReflectsAllowAndForget(t *testing.T) {
	l := NewIDRLimiter()
	if got := l.TrackedViewers(); got != 0 {
		t.Fatalf("expected 0 tracked viewers on a fresh limiter, got %d", got)
	}

	l.Allow(epoch, "viewer-1")
	l.Allow(epoch, "viewer-2")
	if got := l.TrackedViewers(); got != 2 {
		t.Fatalf("expected 2 tracked viewers after two distinct viewers' first Allow, got %d", got)
	}

	l.Forget("viewer-1")
	if got := l.TrackedViewers(); got != 1 {
		t.Fatalf("expected 1 tracked viewer after Forget released one of them, got %d", got)
	}
}

// TestIDRLimiter_ConcurrentAllowAndForget_NoRaceAndConsistentState is the
// disconnect-cleanup test PLAN_GO2RTC.md WP4 asked this port to add beyond
// camd's own coverage. camd's TestIDRLimiter_ForgetReleasesViewerState
// above (kept unmodified) only exercises Forget from a single goroutine,
// sequenced neatly after the Allow calls it cleans up -- but
// internal/nvenc/loop.go's real callers are NOT sequenced that way: Allow
// runs from whichever goroutine is draining a viewer's RTCP reader
// (pkg/webrtc/conn.go's readRTCP, one per connection) and Forget runs from
// whatever goroutine notices that SAME connection closed (webrtc.go's
// conn.Listen callback) -- for MANY viewers, all concurrently, all sharing
// this one IDRLimiter. This test drives that shape directly: many
// goroutines, each repeatedly calling Allow and periodically Forget on
// their OWN viewerID while every other goroutine does the same for a
// DIFFERENT viewerID, and asserts the end state is exactly what sequential
// reasoning predicts (every viewer Forgot itself last -> empty map) --
// IDRLimiter's own mu already makes this data-race-free by construction,
// so what this test actually checks is that concurrent Allow/Forget on
// independent viewers cannot corrupt each other's budget bookkeeping.
func TestIDRLimiter_ConcurrentAllowAndForget_NoRaceAndConsistentState(t *testing.T) {
	l := NewIDRLimiter()

	const viewers = 20
	const rounds = 50

	var wg sync.WaitGroup
	for v := 0; v < viewers; v++ {
		viewerID := fmt.Sprintf("viewer-%d", v)
		wg.Add(1)
		go func(viewerID string) {
			defer wg.Done()
			now := epoch
			for r := 0; r < rounds; r++ {
				l.Allow(now, viewerID)
				now = now.Add(time.Millisecond)
				if r%7 == 0 {
					// A viewer that disconnects and reconnects mid-stream
					// (or a spurious PeerConnection Closed/re-created cycle)
					// -- Forget must be safe to call while this same
					// viewerID keeps calling Allow afterward.
					l.Forget(viewerID)
				}
			}
			l.Forget(viewerID) // final disconnect cleanup
		}(viewerID)
	}
	wg.Wait()

	if len(l.remaining) != 0 {
		t.Fatalf("expected no tracked viewers after every goroutine's final Forget, got %d: %v", len(l.remaining), l.remaining)
	}
}
