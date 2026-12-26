package control

import (
	"sync"
	"time"
)

// IDRLimiter rate-limits forced IDRs (PLAN_CAMERA.md §6.2.3④) from two very
// different callers: a new viewer's post-connect insurance IDR
// (internal/whep's requestInitialIDR) and RTCP PLI/FIR storms from any
// viewer. Forcing an IDR is exactly as disruptive to the bitrate budget as
// the encoder resets BitrateController exists to avoid triggering from the
// other direction (see bitrate.go's doc comment on reconfig_encoder()), so
// a buggy or hostile client sending a PLI storm must not turn into an IDR
// storm. Minimum interval between two applied forced IDRs, once a viewer's
// early budget (below) is spent, is 1s.
//
// Real incident (2026-09-08, PLAN_CAMERA.md §9.3 end-to-end p90 gate): a
// single GLOBAL last-applied-timestamp gate is right for steady-state PLI
// storms, but wrong for a viewer that has not yet received a usable
// keyframe. The initial insurance IDR consumed the gate; if it did not
// actually reach that viewer's decoder (a real, separate failure -- see
// §10, not fixed here), that viewer's own recovery PLI arrived well within
// 1s and was silently dropped by the SAME gate, leaving the viewer to wait
// for whichever PLI happened to land just after the window finally
// cleared. Measured effect: ~1.3-2.5s connected->framesDecoded>0, a
// reproducible ~2x miss of the <1s bar.
//
// Fix, and WHY it is an early-request BUDGET rather than a "has this
// viewer received a keyframe yet" boolean: decode is client-side state
// camd cannot observe. The only thing camd can observe is "did I send this
// viewer a keyframe" -- and that observation diverges from the true
// decode state in exactly the failure above (sent, but not delivered). A
// boolean gated on "already sent one" would have been consumed by the
// undelivered initial IDR and would then block that viewer's own first
// PLI exactly like the bug being fixed. An early budget per viewer
// (independent of whether any of those early requests actually produced a
// decoded frame) is robust to that failure by construction: the viewer's
// first several requests -- initial IDR plus a few immediate PLI retries
// while it has nothing to show yet -- all bypass the global gate
// regardless of whether an earlier one in that same budget was delivered.
// Total exposure stays bounded because the budget is per-viewer and
// camd's own target viewer count is tiny (PLAN_CAMERA.md §6.2: N=1~2).
// Once a viewer's budget is spent, it (like everyone else) is governed by
// the same global minInterval gate that protects the encoder from an
// unbounded PLI storm -- that property is unchanged.
type IDRLimiter struct {
	minInterval time.Duration
	earlyBudget int

	mu        sync.Mutex
	last      time.Time
	hasLast   bool
	remaining map[string]int
}

// NewIDRLimiter returns a limiter whose global gate's first Allow() call
// always succeeds (there is no "last IDR" yet to measure against), and
// where every viewer additionally gets earlyBudget requests that bypass
// the global gate entirely regardless of global state.
func NewIDRLimiter() *IDRLimiter {
	return &IDRLimiter{minInterval: time.Second, earlyBudget: 3, remaining: make(map[string]int)}
}

// Allow reports whether a forced-IDR request for viewerID at `now` should
// proceed. viewerID's early budget (lazily initialized to earlyBudget the
// first time this viewerID is seen) is consumed first, unconditionally --
// while budget remains, the global gate is not even consulted. Once a
// viewer's budget is exhausted, it falls back to the shared global
// minInterval gate, same semantics as before this type gained per-viewer
// state: a rejected call does NOT move the global deadline (a PLI storm
// arriving faster than the window must not be able to push the deadline
// out indefinitely and suppress every IDR).
//
// Every accepted call (budget or gate) advances the global `last` --
// bypassing the gate does not mean the resulting IDR was free; it still
// counts as the most recent real encoder-cost event for whoever next
// exhausts their own budget and falls through to the global gate.
func (l *IDRLimiter) Allow(now time.Time, viewerID string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()

	remaining, seen := l.remaining[viewerID]
	if !seen {
		remaining = l.earlyBudget
	}
	if remaining > 0 {
		l.remaining[viewerID] = remaining - 1
		l.last, l.hasLast = now, true
		return true
	}

	if l.hasLast && now.Sub(l.last) < l.minInterval {
		return false
	}
	l.last, l.hasLast = now, true
	return true
}

// TrackedViewers reports how many distinct viewer IDs currently have
// tracked early-budget state. Exists for exactly one reason: leak testing
// and ops observability need SOME way to see this map's size from outside
// package control (internal/nvenc/loop_test.go's PLAN_GO2RTC.md WP5 part A
// leak test in particular -- it drives Allow/Forget through Loop/HandlePLI/
// HandleDisconnect, a different package, so it cannot read l.remaining
// directly the way this package's own idr_test.go can). Not itself part of
// the rate-limiting decision -- Allow/Forget never call this.
func (l *IDRLimiter) TrackedViewers() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.remaining)
}

// Forget releases viewerID's tracked early-budget state. Every viewer ID
// (internal/whep's session.id) is a fresh random value per connection
// (randomID(), never reused), so without this a long-running camd process
// serving many short-lived viewers over its lifetime would grow this map
// without bound. Callers should invoke this once a viewer's session is
// fully closed (internal/whep.ServerConfig.OnSessionClosed).
func (l *IDRLimiter) Forget(viewerID string) {
	l.mu.Lock()
	delete(l.remaining, viewerID)
	l.mu.Unlock()
}
