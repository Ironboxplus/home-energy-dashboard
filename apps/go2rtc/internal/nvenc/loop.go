// loop.go is PLAN_GO2RTC.md §4 WP4's control-loop wiring:
//
//	every viewer's own GCC estimate -> min + clamp -> BitrateController
//	(>15% AND >=3s)                                        | true
//	                                                        v
//	                                                media_set_bitrate
//
//	Conn.OnPLI -> IDRLimiter (global 1s gate + per-viewer early budget 3)
//	                                                        | true
//	                                                        v
//	                                                 media_request_idr
//
// pkg/control (bitrate.go/idr.go/target.go) holds the pure decision logic
// -- ported from apps/camd/internal/control, zero dependencies, fully
// unit-testable on its own. This file is the wiring pkg/control cannot
// contain: it has to reach BOTH the consumer side (every *webrtc.Conn
// viewer's own Feedback().TargetBitrate, which hangs off
// internal/streams.Stream) and the producer side (the encoder's
// core.BitrateSetter/KeyframeRequester, PLAN_GO2RTC.md WP3a) -- and pkg/
// may not import internal/, so this cannot live in pkg/control either.
// It lives in internal/nvenc specifically because that package already
// owns the encoder producer's lifecycle (PLAN_GO2RTC.md WP3a/WP3b), the
// same rationale the plan gives for not splitting the wiring out further.
//
// internal/webrtc/webrtc.go's generic AddConsumer wiring (every stream
// type it serves, not just nvenc-encoded ones) calls the package-level
// HandlePLI/HandleDisconnect functions below -- it has no way to know
// which streams even have an encoder behind them, so those functions look
// up a per-*streams.Stream registry. Two ways a stream ends up in it:
// Register/Unregister (explicit, below) for a caller that already has both
// the Stream and the Loop in hand; and lazyLookup (this file's own
// "lazy discovery" section, added by PLAN_GO2RTC.md WP3b) for the actual
// production case, nvenc.go's nvencHandle, which structurally CANNOT call
// Register itself -- see that section's doc comment for why. A stream with
// neither makes HandlePLI/HandleDisconnect silent no-ops, identical to
// leaving Conn.OnPLI nil (that field's own doc comment, pkg/webrtc/conn.go).
package nvenc

import (
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/AlexxIT/go2rtc/pkg/control"
	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/webrtc"
)

// Target is what Loop needs from the encoder side of the control loop.
// pkg/nvenc.Producer implements both by forwarding to its AUSource (see
// that package's RequestIDR/SetBitrate); Loop depends only on the two
// OPTIONAL core interfaces WP3a added, not the concrete Producer type, so
// any future producer implementing both plugs in with zero changes here --
// same "type-assert a capability, not a concrete type" reasoning
// core.BitrateSetter/KeyframeRequester's own doc comments give.
type Target interface {
	core.BitrateSetter
	core.KeyframeRequester
}

// feedbackConsumer is satisfied by *webrtc.Conn (pkg/webrtc) via duck
// typing -- see (*webrtc.Conn).Feedback. CollectEstimates asserts against
// this narrow interface instead of the concrete *webrtc.Conn type so this
// package's own tests can supply a fake reporting whatever TargetBitrate
// they want without constructing a real PeerConnection -- again the same
// "assert a capability" pattern, applied to a consumer instead of a
// producer this time.
type feedbackConsumer interface {
	Feedback() webrtc.Feedback
}

// CollectEstimates reads every consumer's live GCC estimate off stream --
// PLAN_GO2RTC.md WP4's "consumers' Feedback().TargetBitrate". A consumer
// that is not a WebRTC viewer (e.g. an RTSP relay consumer on the same
// stream) is skipped, and so is a WebRTC viewer whose estimate is not
// live yet (TargetBitrate == 0 means "estimation disabled" or "no report
// yet", per Feedback's own doc comment, pkg/webrtc/conn.go) -- there is
// nothing usable to report for either case, and control.TargetBitrate's
// own "no viewers" empty-slice handling already covers what happens once
// every consumer has been skipped.
func CollectEstimates(stream *streams.Stream) []int {
	return collectEstimates(stream.Consumers())
}

// collectEstimates is CollectEstimates' pure half, split out so
// loop_test.go can drive it with literal []core.Consumer fakes instead of
// a real *streams.Stream.
func collectEstimates(consumers []core.Consumer) []int {
	var estimates []int
	for _, cons := range consumers {
		fc, ok := cons.(feedbackConsumer)
		if !ok {
			continue
		}
		if bps := fc.Feedback().TargetBitrate; bps > 0 {
			estimates = append(estimates, bps)
		}
	}
	return estimates
}

// Loop owns one stream's control-loop state: the two camd-derived decision
// objects (control.BitrateController, control.IDRLimiter) plus what they
// need to reach on both sides -- see this file's own package doc comment
// for why that combination has to live here rather than in pkg/control.
type Loop struct {
	stream *streams.Stream
	target Target

	floorBps   int
	ceilingBps int

	bitrate *control.BitrateController
	idr     *control.IDRLimiter

	// now is time.Now by default; tests override it so Loop's own clock
	// dependency (OnPLI's `l.now()`) is exercised without sleeping, the
	// same "inject a clock" requirement PLAN_GO2RTC.md WP4 states for the
	// pkg/control tests this wraps.
	now func() time.Time
}

// NewLoop wires stream's consumers and target's encoder hooks together.
// startBps/openedAt seed the BitrateController exactly the way
// control.NewBitrateController documents: the bitrate the caller already
// applied when it opened the encoder, not a fictitious "first call always
// applies" special case.
func NewLoop(stream *streams.Stream, target Target, startBps int, openedAt time.Time, floorBps, ceilingBps int) *Loop {
	return &Loop{
		stream:     stream,
		target:     target,
		floorBps:   floorBps,
		ceilingBps: ceilingBps,
		bitrate:    control.NewBitrateController(startBps, openedAt),
		idr:        control.NewIDRLimiter(),
		now:        time.Now,
	}
}

// Tick applies one bitrate-control decision at `now` for the given
// estimates (one per connected viewer's live GCC estimate -- see
// CollectEstimates for the production source of that slice). It is pure
// with respect to time: nothing here reads a clock internally, so tests
// can drive control.BitrateController's 3s deadband deterministically.
// Split from Run so the decision itself is testable without a real ticker
// or a real stream.
func (l *Loop) Tick(now time.Time, estimates []int) {
	target, ok := control.TargetBitrate(estimates, l.floorBps, l.ceilingBps)
	if !ok {
		// No viewer has a live estimate right now -- control.TargetBitrate's
		// own doc comment is explicit that the caller should leave the
		// encoder alone rather than invent a value.
		return
	}
	if l.bitrate.ShouldApply(now, target) {
		_ = l.target.SetBitrate(target)
	}
}

// Run calls Tick on a fixed cadence, sourcing estimates fresh from
// l.stream's live consumers each time, until stop is closed. Production
// wiring (WP3b's nvenc.go, once it constructs a Loop and calls Register
// below) is expected to run this in its own goroutine and close stop when
// the producer is torn down.
func (l *Loop) Run(interval time.Duration, stop <-chan struct{}) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case now := <-ticker.C:
			l.Tick(now, CollectEstimates(l.stream))
		case <-stop:
			return
		}
	}
}

// OnPLI is what a viewer's PLI/FIR should feed into (see HandlePLI /
// internal/webrtc/webrtc.go's wiring). viewerID must identify the SAME
// viewer across repeated calls for the life of one connection --
// internal/webrtc/webrtc.go derives it from core.Connection.ID via
// ViewerID below -- so IDRLimiter's per-viewer early budget tracks the
// right identity (control.IDRLimiter's own doc comment explains why that
// budget must be a per-viewer count, not a global boolean: a boolean would
// reproduce the 2026-09-08 incident this port is required to pin).
func (l *Loop) OnPLI(viewerID string) {
	if l.idr.Allow(l.now(), viewerID) {
		_ = l.target.RequestIDR()
	}
}

// ForgetViewer releases viewerID's IDRLimiter state. Callers MUST invoke
// this once a viewer's session is fully closed -- see
// control.IDRLimiter.Forget's own doc comment: every viewer ID is fresh
// per connection and never reused, so skipping this leaks one map entry
// per viewer for the life of the process.
func (l *Loop) ForgetViewer(viewerID string) {
	l.idr.Forget(viewerID)
}

// ViewerID derives IDRLimiter's per-viewer identity from a
// core.Connection.ID (core.NewID(), pkg/core/connection.go: a
// process-lifetime-unique monotonic counter, never reused) -- shared here
// so internal/webrtc/webrtc.go's two wiring call sites (the OnPLI closure
// and the disconnect-cleanup branch of the same conn.Listen callback)
// derive the identical string without duplicating the conversion inline at
// each site.
func ViewerID(connID uint32) string {
	return strconv.FormatUint(uint64(connID), 10)
}

// --- registry ---------------------------------------------------------
//
// internal/webrtc/webrtc.go wires conn.OnPLI generically, after EVERY
// AddConsumer, for every stream type it serves -- RTSP relays, exec, WHIP
// producers viewed over WebRTC, not just nvenc-encoded ones -- and has no
// way to know which streams even have an encoder behind them. Register/
// Unregister let WP3b's nvenc.go (which owns the producer's lifecycle,
// this file's own package doc comment) associate a *streams.Stream with
// its Loop once it builds one; HandlePLI/HandleDisconnect look that
// association up so webrtc.go's hook can stay generic instead of importing
// this package's concrete Loop type. A stream with nothing registered
// (every stream today, since nothing calls Register until WP3b lands)
// makes both functions silent no-ops, identical to leaving Conn.OnPLI nil.

var (
	registryMu sync.Mutex
	registry   = map[*streams.Stream]*Loop{}
)

// Register associates loop with stream. Intended caller: WP3b's nvenc.go,
// once it constructs both the encoder Producer and a Loop for the same
// stream and starts loop.Run in its own goroutine.
func Register(stream *streams.Stream, loop *Loop) {
	registryMu.Lock()
	registry[stream] = loop
	registryMu.Unlock()
}

// Unregister removes stream's association. Intended caller: WP3b's
// nvenc.go, from whatever teardown stops the producer -- mirrors Register.
func Unregister(stream *streams.Stream) {
	registryMu.Lock()
	delete(registry, stream)
	registryMu.Unlock()
}

// lookup checks the explicit registry first (Register/Unregister above,
// unchanged from WP4) and only falls back to lazyLookup below when nothing
// was ever explicitly registered for stream -- explicit registration
// always wins, so this is purely additive over WP4's original behavior.
func lookup(stream *streams.Stream) *Loop {
	registryMu.Lock()
	loop, ok := registry[stream]
	registryMu.Unlock()
	if ok {
		return loop
	}
	return lazyLookup(stream)
}

// HandlePLI is internal/webrtc/webrtc.go's OnPLI wiring target -- see the
// registry doc comment above for why a lookup, not a direct call, is what
// keeps that wiring generic.
func HandlePLI(stream *streams.Stream, viewerID string) {
	if loop := lookup(stream); loop != nil {
		loop.OnPLI(viewerID)
	}
}

// HandleConnect makes sure stream's control loop EXISTS (and, for a lazily
// built one, that its Run goroutine is ticking) as soon as a viewer
// connects, instead of whenever that viewer first happens to ask for a
// keyframe. Callers: the three places in internal/webrtc that assign
// conn.OnPLI, right beside that assignment -- they run exactly once per
// viewer and are the earliest points that hold both the *streams.Stream and
// a live consumer.
//
// Why this has to exist (found 2026-09-10 by re-reading the call graph, not
// by a failing test -- every test passed):
//
//	lookup() had exactly two callers, HandlePLI and HandleDisconnect. Loop
//	construction in production happens only in lazyLookup (nvencHandle
//	structurally cannot call Register -- see the lazy-discovery section
//	above), and `go loop.Run(...)` is started only there. So the entire
//	BITRATE half of the loop -- the ticker that reads each viewer's
//	Feedback().TargetBitrate and calls SetBitrate -- was bootstrapped by a
//	PLI. A viewer on a clean network never sends one, so for that viewer
//	the GCC/TWCC estimate was recomputed every second and read by nobody,
//	and SetBitrate was never called for the life of the connection.
//
// The IDR half was never affected: it is PLI-driven by definition, so its
// trigger and its bootstrap were the same event. That is exactly what made
// this hard to see -- the half that worked was the half doing the
// bootstrapping for the half that did not.
//
// A no-op for a stream with no encoder behind it (lazyLookup's FindTarget
// finds no Target and returns nil), which is most streams.
func HandleConnect(stream *streams.Stream) {
	_ = lookup(stream)
}

// HandleDisconnect is webrtc.go's cleanup counterpart to HandlePLI -- see
// Loop.ForgetViewer's own doc comment for why skipping this leaks memory.
func HandleDisconnect(stream *streams.Stream, viewerID string) {
	if loop := lookup(stream); loop != nil {
		loop.ForgetViewer(viewerID)
	}
}

// --- lazy discovery (PLAN_GO2RTC.md WP3b) --------------------------------
//
// WP4's own plan assumed WP3b's nvencHandle would call Register(stream,
// loop) directly once it built a Loop. That turns out not to be possible:
// streams.Handler (internal/streams/handlers.go) has the signature
// `func(source string) (core.Producer, error)` -- it NEVER receives the
// *streams.Stream a producer is being dialed for, and nothing else in the
// current call graph has both the Stream and the concrete producer
// together outside internal/streams' own Dial() (internal/streams/
// producer.go), which is out of every work package's declared file scope
// so far, WP3b included.
//
// The fallback below is what makes the registry usable anyway, entirely
// from the CONSUMER side, which DOES have the Stream (HandlePLI/
// HandleDisconnect's caller, internal/webrtc/webrtc.go): the first time a
// stream with nothing explicitly Register()'d is looked up, search its
// current producers (Stream.Producers(), the producer-side counterpart of
// Consumers() WP4 already added) for one implementing Target, and lazily
// build a Loop for it. Re-checked on EVERY call, not cached forever: an
// nvenc producer can be replaced by a NEW instance after
// streams.Producer.reconnect() (e.g. a brief RTSP drop), and a Loop bound
// to the old, now-dead instance must not keep silently absorbing
// SetBitrate/RequestIDR calls that can never reach an encoder again.
// FindTarget itself is cheap (a slice copy plus a handful of type
// assertions), so re-running it on every lookup is not a meaningful cost
// next to a network PLI/disconnect event.

// LoopOptions is the policy lazy construction needs and camd's own
// URL/options do not carry: the [floor, ceiling] clamp
// pkg/control.TargetBitrate applies and the poll cadence Loop.Run ticks
// at. Set once via SetDefaultLoopOptions (nvenc.go's Init, from module
// YAML config).
type LoopOptions struct {
	FloorBps   int
	CeilingBps int
	Interval   time.Duration
}

var defaultLoopOptionsPtr atomic.Pointer[LoopOptions]

// SetDefaultLoopOptions configures the policy lazyLookup uses. Until
// called (nil), lazy construction is disabled entirely and lookup behaves
// exactly like WP4's original registry-only version -- every existing WP4
// test keeps passing unmodified because none of them call this.
func SetDefaultLoopOptions(opts *LoopOptions) {
	defaultLoopOptionsPtr.Store(opts)
}

// FindTarget searches stream's current producers (Stream.Producers()) for
// one implementing Target, returning both the narrow Target view and the
// underlying core.Producer (loadOpenSeed below is keyed on the latter,
// since Target itself is too narrow an interface to usefully compare
// identity against RecordOpen's caller, which only has a core.Producer).
func FindTarget(stream *streams.Stream) (target Target, prod core.Producer, ok bool) {
	for _, p := range stream.Producers() {
		if t, isTarget := p.(Target); isTarget {
			return t, p, true
		}
	}
	return nil, nil, false
}

// openSeed is the bitrate/time a producer's encoder was actually opened
// with, plus the stop channel that bounds a lazily-started Loop.Run's
// goroutine lifetime to that SAME producer's lifetime -- see RecordOpen's
// own doc comment.
type openSeed struct {
	startBps int
	openedAt time.Time
	stop     chan struct{}
}

var (
	openSeedsMu sync.Mutex
	openSeeds   = map[core.Producer]openSeed{}
)

// RecordOpen publishes the bitrate/time prod's encoder was actually opened
// with, and a channel lazyLookup will close loop.Run's stop with when this
// producer is torn down. nvencHandle (nvenc.go) calls this immediately
// after a successful pkg/nvenc.Open, and media_cgo.go's
// mediaAUSource.Close calls ForgetOpen AND closes that same channel when
// the producer stops -- together these bound a lazily-constructed Loop's
// ticker goroutine to the producer's real lifetime instead of leaking it
// for the rest of the process, and give BitrateController a real baseline
// (control.NewBitrateController's own doc comment: "the bitrate the caller
// already applied when it opened the encoder") instead of an arbitrary one
// picked at whatever moment the first PLI happens to arrive.
func RecordOpen(prod core.Producer, startBps int, openedAt time.Time, stop chan struct{}) {
	openSeedsMu.Lock()
	openSeeds[prod] = openSeed{startBps: startBps, openedAt: openedAt, stop: stop}
	openSeedsMu.Unlock()
}

// ForgetOpen releases prod's open-seed bookkeeping. Callers (media_cgo.go's
// mediaAUSource.Close) must invoke this once the producer is torn down,
// mirroring control.IDRLimiter.Forget's own "every key is fresh, never
// reused, so skipping this leaks" reasoning.
func ForgetOpen(prod core.Producer) {
	openSeedsMu.Lock()
	delete(openSeeds, prod)
	openSeedsMu.Unlock()
	forgetLazyLoopFor(prod)
}

// forgetLazyLoopFor drops any lazily-built Loop whose target is prod. Paired
// with ForgetOpen above because the two are one piece of state in two maps:
// before this existed, ForgetOpen cleaned openSeeds and lazyRegistry kept its
// entry -- a *Loop holding a *streams.Stream -- for the life of the process,
// for every stream that ever had an encoder.
//
// It was never a correctness bug (lazyLookup re-verifies entry.target against
// the stream's CURRENT producer on every call, so a stale entry is rebuilt
// rather than reused), which is exactly why it could sit there unnoticed.
// Cleaning only half of a paired state is where the next bug hides.
func forgetLazyLoopFor(prod core.Producer) {
	target, isTarget := prod.(Target)
	if !isTarget {
		return
	}
	lazyMu.Lock()
	defer lazyMu.Unlock()
	for stream, entry := range lazyRegistry {
		if entry.target == target {
			delete(lazyRegistry, stream)
		}
	}
}

func loadOpenSeed(prod core.Producer) (openSeed, bool) {
	openSeedsMu.Lock()
	defer openSeedsMu.Unlock()
	seed, ok := openSeeds[prod]
	return seed, ok
}

// lazyEntry pairs a lazily-built Loop with the exact Target it was built
// for, so the next lazyLookup call can tell a still-current Loop from one
// left over from a producer that has since been replaced (reconnect).
type lazyEntry struct {
	target Target
	loop   *Loop
}

var (
	lazyMu       sync.Mutex
	lazyRegistry = map[*streams.Stream]lazyEntry{}
)

// lazyLookup is lookup's fallback for a stream with nothing explicitly
// Register()'d -- see this section's own package-level doc comment for why
// it exists and why it re-verifies on every call instead of caching
// forever.
func lazyLookup(stream *streams.Stream) *Loop {
	opts := defaultLoopOptionsPtr.Load()
	if opts == nil {
		return nil // no lazy-construction policy configured -- see SetDefaultLoopOptions
	}
	target, prod, ok := FindTarget(stream)
	if !ok {
		return nil
	}

	lazyMu.Lock()
	if entry, exists := lazyRegistry[stream]; exists && entry.target == target {
		lazyMu.Unlock()
		return entry.loop
	}
	lazyMu.Unlock()

	startBps, openedAt := opts.FloorBps, time.Now()
	var stop chan struct{}
	if seed, seeded := loadOpenSeed(prod); seeded {
		startBps, openedAt, stop = seed.startBps, seed.openedAt, seed.stop
	}
	loop := NewLoop(stream, target, startBps, openedAt, opts.FloorBps, opts.CeilingBps)

	lazyMu.Lock()
	if entry, exists := lazyRegistry[stream]; exists && entry.target == target {
		lazyMu.Unlock()
		return entry.loop // lost the construction race to a concurrent caller
	}
	lazyRegistry[stream] = lazyEntry{target: target, loop: loop}
	lazyMu.Unlock()

	if stop != nil && opts.Interval > 0 {
		go loop.Run(opts.Interval, stop)
	}
	return loop
}
