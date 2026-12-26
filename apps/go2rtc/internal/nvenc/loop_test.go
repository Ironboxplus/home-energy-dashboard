package nvenc

// loop_test.go covers PLAN_GO2RTC.md WP4's control-loop wiring.
//
// Split the same way loop.go itself is split:
//   - Tick/OnPLI/ForgetViewer are pure decision orchestration (delegating
//     to pkg/control, already fully unit-tested on its own) -- tested here
//     directly with a fake Target and an injected clock, no ticker, no
//     real stream, no sleeping. This is deliberate: PLAN_GO2RTC.md WP4
//     requires injecting a clock for time-dependent logic rather than
//     sleeping in tests, the same way camd's own control tests do.
//   - collectEstimates is the pure filter (skip non-WebRTC consumers, skip
//     zero estimates); CollectEstimates and Run are thin glue over a real
//     *streams.Stream, covered by a lighter real-stream/real-ticker check
//     since the decision logic underneath is already covered elsewhere.
//   - Register/Unregister/HandlePLI/HandleDisconnect are the registry
//     internal/webrtc/webrtc.go's generic wiring depends on.

import (
	"fmt"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/AlexxIT/go2rtc/pkg/core"
	nvencpkg "github.com/AlexxIT/go2rtc/pkg/nvenc"
	"github.com/AlexxIT/go2rtc/pkg/webrtc"
	"github.com/stretchr/testify/require"
)

// pkg/nvenc.Producer (WP3a) must keep satisfying Target without any change
// here -- a compile-time pin, not a runtime assertion, since Loop only
// ever reaches a producer through this interface (type assertion, per
// core.BitrateSetter/KeyframeRequester's own doc comments), never the
// concrete type.
var _ Target = (*nvencpkg.Producer)(nil)

// *webrtc.Conn must keep satisfying feedbackConsumer -- same compile-time
// pin for the consumer side.
var _ feedbackConsumer = (*webrtc.Conn)(nil)

// --- fakes --------------------------------------------------------------

// fakeTarget is not a mock in the "asserts calls happened" sense: it only
// records what it was told, the same style pkg/nvenc/producer_test.go's
// fakeAUSource uses.
type fakeTarget struct {
	mu       sync.Mutex
	bitrates []int
	idrCalls int
}

func (f *fakeTarget) SetBitrate(bps int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.bitrates = append(f.bitrates, bps)
	return nil
}

func (f *fakeTarget) RequestIDR() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.idrCalls++
	return nil
}

func (f *fakeTarget) snapshot() (bitrates []int, idrCalls int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]int(nil), f.bitrates...), f.idrCalls
}

// fakeFeedbackConsumer is a stand-in for *webrtc.Conn that reports
// whatever TargetBitrate a test wants, without a real PeerConnection.
type fakeFeedbackConsumer struct {
	fb webrtc.Feedback
}

func (fakeFeedbackConsumer) GetMedias() []*core.Media { return nil }
func (fakeFeedbackConsumer) AddTrack(*core.Media, *core.Codec, *core.Receiver) error {
	return nil
}
func (fakeFeedbackConsumer) Stop() error { return nil }
func (f fakeFeedbackConsumer) Feedback() webrtc.Feedback {
	return f.fb
}

// fakeNonFeedbackConsumer is a core.Consumer that is NOT a WebRTC viewer
// (e.g. an RTSP relay consumer on the same stream) -- collectEstimates
// must skip it, not panic on the failed type assertion.
type fakeNonFeedbackConsumer struct{}

func (fakeNonFeedbackConsumer) GetMedias() []*core.Media { return nil }
func (fakeNonFeedbackConsumer) AddTrack(*core.Media, *core.Codec, *core.Receiver) error {
	return nil
}
func (fakeNonFeedbackConsumer) Stop() error { return nil }

var loopEpoch = time.Date(2026, 9, 8, 12, 0, 0, 0, time.UTC)

// --- Tick -----------------------------------------------------------

func TestLoop_Tick_NoEstimates_LeavesEncoderAlone(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)

	l.Tick(loopEpoch.Add(time.Hour), nil)

	bitrates, _ := target.snapshot()
	require.Empty(t, bitrates, "control.TargetBitrate's own doc comment: nothing to target with zero estimates, must not invent one")
}

func TestLoop_Tick_WithholdsWhenBelowDeadband(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)

	// +5%, well past the 3s interval -- must not apply, below the 15% bar.
	l.Tick(loopEpoch.Add(time.Hour), []int{2_100_000})

	bitrates, _ := target.snapshot()
	require.Empty(t, bitrates)
}

func TestLoop_Tick_WithholdsBeforeMinInterval(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)

	// +50%, but only 1s since open -- must wait out the 3s minimum.
	l.Tick(loopEpoch.Add(time.Second), []int{3_000_000})

	bitrates, _ := target.snapshot()
	require.Empty(t, bitrates)
}

func TestLoop_Tick_AppliesWhenBothConditionsClear(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)

	l.Tick(loopEpoch.Add(3*time.Second), []int{3_000_000})

	bitrates, _ := target.snapshot()
	require.Equal(t, []int{3_000_000}, bitrates)
}

func TestLoop_Tick_TakesMinimumAcrossEstimatesBeforeDeadband(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)

	// One viewer on a great link (9M), one on a bad one (2.1M): the weak
	// one must win -- WP4's "取 min 不取平均". 2.1M is only +5% over the
	// 2M baseline, so this must NOT apply even though 9M alone would have
	// cleared the deadband.
	l.Tick(loopEpoch.Add(time.Hour), []int{9_000_000, 2_100_000})

	bitrates, _ := target.snapshot()
	require.Empty(t, bitrates, "the minimum across viewers, not the maximum, must drive the deadband decision")
}

func TestLoop_Tick_ClampsToFloorAndCeilingBeforeDeadband(t *testing.T) {
	target := &fakeTarget{}
	// startBps sits mid-range so a floor-clamped estimate is still a large
	// enough relative move to clear the 15% deadband.
	l := NewLoop(streams.NewStream(nil), target, 1_000_000, loopEpoch, 500_000, 12_000_000)

	// Raw estimate is far below the floor; TargetBitrate clamps it to
	// 500,000 before BitrateController ever sees it.
	l.Tick(loopEpoch.Add(3*time.Second), []int{10_000})

	bitrates, _ := target.snapshot()
	require.Equal(t, []int{500_000}, bitrates)
}

func TestLoop_Tick_CommitsAppliedValueAsNewBaseline(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)

	firstApply := loopEpoch.Add(5 * time.Second)
	l.Tick(firstApply, []int{3_000_000})

	// Relative to the OLD baseline (2M) this would clear 15%, but relative
	// to the just-applied 3M it does not, and not enough time has passed
	// either -- BitrateController's own contract, exercised here through
	// Loop instead of directly.
	l.Tick(firstApply.Add(time.Second), []int{3_100_000})

	bitrates, _ := target.snapshot()
	require.Equal(t, []int{3_000_000}, bitrates, "only the first Tick should have applied")
}

// --- OnPLI / ForgetViewer --------------------------------------------

func TestLoop_OnPLI_FirstRequestAlwaysAllowed(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)
	l.now = func() time.Time { return loopEpoch }

	l.OnPLI("viewer-1")

	_, idrCalls := target.snapshot()
	require.Equal(t, 1, idrCalls)
}

// This is the same real-incident scenario control.IDRLimiter's own test
// pins, exercised through Loop: an initial IDR that may not have reached
// the viewer's decoder must not block that SAME viewer's own recovery PLI
// arriving well within the global 1s gate.
func TestLoop_OnPLI_UndeliveredInitialIDR_FollowUpPLIStillAllowed(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)

	now := loopEpoch
	l.now = func() time.Time { return now }
	l.OnPLI("viewer-1")

	now = loopEpoch.Add(150 * time.Millisecond)
	l.OnPLI("viewer-1")

	_, idrCalls := target.snapshot()
	require.Equal(t, 2, idrCalls, "both the initial IDR and the 150ms-later recovery PLI must have been allowed")
}

func TestLoop_OnPLI_BudgetExhausted_FallsBackToGlobalGate(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)

	now := loopEpoch
	l.now = func() time.Time { return now }
	for i := 0; i < 3; i++ { // control.NewIDRLimiter's earlyBudget
		l.OnPLI("viewer-1")
		now = now.Add(time.Millisecond)
	}
	// Budget spent; still within 1s of the last applied IDR -- must be
	// dropped.
	now = now.Add(500 * time.Millisecond)
	l.OnPLI("viewer-1")

	_, idrCalls := target.snapshot()
	require.Equal(t, 3, idrCalls, "the 4th request, within the 1s gate, must not have reached the target")
}

func TestLoop_ForgetViewer_ResetsBudget(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)

	now := loopEpoch
	l.now = func() time.Time { return now }
	for i := 0; i < 3; i++ {
		l.OnPLI("viewer-1")
	}
	l.ForgetViewer("viewer-1")

	// Still within what would have been the global gate's window, but the
	// viewer is "new" again after Forget -- must be allowed via its fresh
	// budget, not dropped by the gate.
	now = now.Add(10 * time.Millisecond)
	l.OnPLI("viewer-1")

	_, idrCalls := target.snapshot()
	require.Equal(t, 4, idrCalls)
}

func TestLoop_OnPLI_ConcurrentDifferentViewers_AllFirstRequestsAllowed(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)
	l.now = func() time.Time { return loopEpoch }

	const viewers = 25
	var wg sync.WaitGroup
	for v := 0; v < viewers; v++ {
		viewerID := fmt.Sprintf("viewer-%d", v)
		wg.Add(1)
		go func() {
			defer wg.Done()
			l.OnPLI(viewerID)
		}()
	}
	wg.Wait()

	_, idrCalls := target.snapshot()
	require.Equal(t, viewers, idrCalls, "every distinct viewer's very first PLI must be allowed")
}

// --- collectEstimates / CollectEstimates ------------------------------

func TestCollectEstimates_SkipsNonFeedbackConsumers(t *testing.T) {
	got := collectEstimates([]core.Consumer{fakeNonFeedbackConsumer{}})
	require.Empty(t, got)
}

func TestCollectEstimates_SkipsZeroTargetBitrate(t *testing.T) {
	got := collectEstimates([]core.Consumer{
		fakeFeedbackConsumer{fb: webrtc.Feedback{TargetBitrate: 0}},
	})
	require.Empty(t, got, "TargetBitrate==0 means disabled/not-yet-available, per Feedback's own doc comment")
}

func TestCollectEstimates_ReturnsPositiveEstimatesInOrder(t *testing.T) {
	got := collectEstimates([]core.Consumer{
		fakeFeedbackConsumer{fb: webrtc.Feedback{TargetBitrate: 4_000_000}},
		fakeNonFeedbackConsumer{},
		fakeFeedbackConsumer{fb: webrtc.Feedback{TargetBitrate: 0}},
		fakeFeedbackConsumer{fb: webrtc.Feedback{TargetBitrate: 1_500_000}},
	})
	require.Equal(t, []int{4_000_000, 1_500_000}, got)
}

func TestCollectEstimates_RealEmptyStreamReturnsEmpty(t *testing.T) {
	// Black-box: the thin glue over a real *streams.Stream, as opposed to
	// collectEstimates' own filter logic above.
	got := CollectEstimates(streams.NewStream(nil))
	require.Empty(t, got)
}

// --- Run ----------------------------------------------------------------

func TestLoop_Run_StopsPromptlyWhenStopClosed(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)

	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		l.Run(5*time.Millisecond, stop)
		close(done)
	}()

	time.Sleep(30 * time.Millisecond) // let a handful of ticks fire
	close(stop)

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not return after stop was closed")
	}
}

// --- registry -----------------------------------------------------------

func TestHandlePLI_UnregisteredStream_NoOp(t *testing.T) {
	// Must not panic -- every stream today has nothing registered (WP3b
	// has not run), and internal/webrtc/webrtc.go calls this
	// unconditionally for every consumer of every stream.
	HandlePLI(streams.NewStream(nil), "viewer-1")
	HandleDisconnect(streams.NewStream(nil), "viewer-1")
}

func TestRegister_HandlePLI_ReachesTheRegisteredLoopsTarget(t *testing.T) {
	stream := streams.NewStream(nil)
	target := &fakeTarget{}
	l := NewLoop(stream, target, 2_000_000, loopEpoch, 500_000, 12_000_000)
	l.now = func() time.Time { return loopEpoch }

	Register(stream, l)
	t.Cleanup(func() { Unregister(stream) })

	HandlePLI(stream, "viewer-1")

	_, idrCalls := target.snapshot()
	require.Equal(t, 1, idrCalls)
}

func TestUnregister_HandlePLI_StopsReachingTheLoop(t *testing.T) {
	stream := streams.NewStream(nil)
	target := &fakeTarget{}
	l := NewLoop(stream, target, 2_000_000, loopEpoch, 500_000, 12_000_000)
	l.now = func() time.Time { return loopEpoch }

	Register(stream, l)
	Unregister(stream)

	HandlePLI(stream, "viewer-1")

	_, idrCalls := target.snapshot()
	require.Zero(t, idrCalls, "after Unregister, HandlePLI must no-op like an unregistered stream")
}

func TestHandleDisconnect_CallsForgetViewerOnTheRegisteredLoop(t *testing.T) {
	stream := streams.NewStream(nil)
	target := &fakeTarget{}
	l := NewLoop(stream, target, 2_000_000, loopEpoch, 500_000, 12_000_000)
	now := loopEpoch
	l.now = func() time.Time { return now }

	Register(stream, l)
	t.Cleanup(func() { Unregister(stream) })

	for i := 0; i < 3; i++ {
		l.OnPLI("viewer-1")
	}
	// Budget exhausted -- next OnPLI within 1s would normally be dropped.
	HandleDisconnect(stream, "viewer-1")
	now = now.Add(10 * time.Millisecond)
	l.OnPLI("viewer-1")

	_, idrCalls := target.snapshot()
	require.Equal(t, 4, idrCalls, "HandleDisconnect must have reached Loop.ForgetViewer, resetting the budget")
}

// --- ViewerID -------------------------------------------------------

func TestViewerID_ConvertsConnID(t *testing.T) {
	require.Equal(t, "42", ViewerID(42))
	require.Equal(t, "0", ViewerID(0))
}

// --- lazy discovery (PLAN_GO2RTC.md WP3b) --------------------------------
//
// WP4 assumed nvenc.go's nvencHandle would call Register(stream, loop)
// itself. That is not actually possible: streams.Handler
// (internal/streams/handlers.go) never receives the *streams.Stream a
// producer is being dialed for. loop.go's lazyLookup is the fallback --
// see its own doc comment. These tests reset the package-level
// defaultLoopOptionsPtr around every case that touches it, since it is a
// global shared across this whole test file.

// fakeTargetProducer is a minimal core.Producer that also implements
// Target -- stands in for pkg/nvenc.Producer in these tests without
// needing cgo. Embeds *fakeTarget (defined earlier in this file) for its
// SetBitrate/RequestIDR bookkeeping.
type fakeTargetProducer struct {
	*fakeTarget
}

func newFakeTargetProducer() *fakeTargetProducer {
	return &fakeTargetProducer{fakeTarget: &fakeTarget{}}
}

func (*fakeTargetProducer) GetMedias() []*core.Media { return nil }
func (*fakeTargetProducer) GetTrack(*core.Media, *core.Codec) (*core.Receiver, error) {
	return nil, nil
}
func (*fakeTargetProducer) Start() error { return nil }
func (*fakeTargetProducer) Stop() error  { return nil }

// fakeNonTargetProducer is a core.Producer that does NOT implement Target
// -- stands in for an ordinary (non-nvenc) producer on the same stream.
type fakeNonTargetProducer struct{}

func (fakeNonTargetProducer) GetMedias() []*core.Media { return nil }
func (fakeNonTargetProducer) GetTrack(*core.Media, *core.Codec) (*core.Receiver, error) {
	return nil, nil
}
func (fakeNonTargetProducer) Start() error { return nil }
func (fakeNonTargetProducer) Stop() error  { return nil }

func TestFindTarget_NoProducers_NotFound(t *testing.T) {
	_, _, ok := FindTarget(streams.NewStream(nil))
	require.False(t, ok)
}

func TestFindTarget_SkipsNonTargetProducers(t *testing.T) {
	stream := streams.NewStream(nil)
	stream.AddProducer(fakeNonTargetProducer{})

	_, _, ok := FindTarget(stream)
	require.False(t, ok, "a producer that does not implement Target must be skipped, not picked as a false match")
}

func TestFindTarget_FindsTargetAmongProducers(t *testing.T) {
	stream := streams.NewStream(nil)
	stream.AddProducer(fakeNonTargetProducer{})
	target := newFakeTargetProducer()
	stream.AddProducer(target)

	found, prod, ok := FindTarget(stream)
	require.True(t, ok)
	require.Same(t, target, found)
	require.Same(t, target, prod)
}

func TestRecordOpen_ForgetOpen_RoundTrip(t *testing.T) {
	prod := newFakeTargetProducer()
	stop := make(chan struct{})
	defer close(stop)

	_, ok := loadOpenSeed(prod)
	require.False(t, ok, "expected no seed before RecordOpen")

	RecordOpen(prod, 1_500_000, loopEpoch, stop)
	seed, ok := loadOpenSeed(prod)
	require.True(t, ok)
	require.Equal(t, 1_500_000, seed.startBps)
	require.True(t, seed.openedAt.Equal(loopEpoch))
	require.True(t, seed.stop == stop, "expected the exact same stop channel back")

	ForgetOpen(prod)
	_, ok = loadOpenSeed(prod)
	require.False(t, ok, "expected no seed after ForgetOpen")
}

func TestHandlePLI_NoDefaultLoopOptions_LazyDiscoveryDisabled(t *testing.T) {
	// Explicit reset regardless of test execution order -- this is the
	// zero-value / not-yet-configured state WP4's original tests all run
	// under, and this test pins that lazy discovery does not silently
	// change that default.
	SetDefaultLoopOptions(nil)

	stream := streams.NewStream(nil)
	target := newFakeTargetProducer()
	stream.AddProducer(target)

	HandlePLI(stream, "viewer-1") // must not panic, must not reach target

	_, idrCalls := target.snapshot()
	require.Zero(t, idrCalls, "lazy discovery must stay off until SetDefaultLoopOptions is called")
}

func TestLazyLookup_WithDefaultOptions_ConstructsAndCachesLoop(t *testing.T) {
	SetDefaultLoopOptions(&LoopOptions{FloorBps: 500_000, CeilingBps: 12_000_000, Interval: time.Hour})
	t.Cleanup(func() { SetDefaultLoopOptions(nil) })

	stream := streams.NewStream(nil)
	target := newFakeTargetProducer()
	stream.AddProducer(target)

	HandlePLI(stream, "viewer-1")
	HandlePLI(stream, "viewer-1") // still within the per-viewer early budget

	_, idrCalls := target.snapshot()
	require.Equal(t, 2, idrCalls, "both requests should have reached the SAME lazily-constructed loop's target")
}

func TestLazyLookup_ExplicitRegisterTakesPriorityOverLazyDiscovery(t *testing.T) {
	SetDefaultLoopOptions(&LoopOptions{FloorBps: 500_000, CeilingBps: 12_000_000, Interval: time.Hour})
	t.Cleanup(func() { SetDefaultLoopOptions(nil) })

	stream := streams.NewStream(nil)
	lazyTarget := newFakeTargetProducer()
	stream.AddProducer(lazyTarget) // discoverable via FindTarget, but must NOT be used

	registeredTarget := &fakeTarget{}
	registeredLoop := NewLoop(stream, registeredTarget, 2_000_000, loopEpoch, 500_000, 12_000_000)
	registeredLoop.now = func() time.Time { return loopEpoch }
	Register(stream, registeredLoop)
	t.Cleanup(func() { Unregister(stream) })

	HandlePLI(stream, "viewer-1")

	_, registeredCalls := registeredTarget.snapshot()
	_, lazyCalls := lazyTarget.snapshot()
	require.Equal(t, 1, registeredCalls, "the explicitly Register()'d loop must handle the PLI")
	require.Zero(t, lazyCalls, "the lazily-discoverable target must not be reached while an explicit Register exists")
}

// This is the reconnect-safety property lazyLookup exists to provide over
// a naive "construct once, cache forever" version: streams.Producer.
// reconnect() (internal/streams/producer.go) replaces a stream's producer
// instance in place (e.g. after a brief RTSP drop), and a Loop bound to
// the OLD, now-dead instance must not keep absorbing SetBitrate/RequestIDR
// calls that can never reach a real encoder again.
func TestLazyLookup_ReconnectBuildsFreshLoopForNewProducer(t *testing.T) {
	SetDefaultLoopOptions(&LoopOptions{FloorBps: 500_000, CeilingBps: 12_000_000, Interval: time.Hour})
	t.Cleanup(func() { SetDefaultLoopOptions(nil) })

	stream := streams.NewStream(nil)
	target1 := newFakeTargetProducer()
	stream.AddProducer(target1)

	HandlePLI(stream, "viewer-1")
	_, calls1 := target1.snapshot()
	require.Equal(t, 1, calls1, "setup: target1 should receive the first PLI")

	// Simulate streams.Producer.reconnect(): target1 is replaced by
	// target2 as this stream's producer.
	stream.RemoveProducer(target1)
	target2 := newFakeTargetProducer()
	stream.AddProducer(target2)

	HandlePLI(stream, "viewer-2")

	_, calls1After := target1.snapshot()
	_, calls2 := target2.snapshot()
	require.Equal(t, 1, calls1After, "target1 must not receive any further calls after being replaced")
	require.Equal(t, 1, calls2, "the NEW producer must receive the PLI after reconnect")
}

// RecordOpen's baseline actually reaching the lazily-built Loop, not just
// being recorded: floorBps is deliberately set so an UNSEEDED construction
// (baseline = floorBps) would reject the same Tick that a correctly-seeded
// one (baseline = RecordOpen's startBps) accepts -- see the inline
// comments below for the exact numbers and why they distinguish the two.
func TestRecordOpen_SeedsLazyLoopBaseline(t *testing.T) {
	SetDefaultLoopOptions(&LoopOptions{FloorBps: 3_000_000, CeilingBps: 12_000_000, Interval: time.Hour})
	t.Cleanup(func() { SetDefaultLoopOptions(nil) })

	stream := streams.NewStream(nil)
	target := newFakeTargetProducer()
	stream.AddProducer(target)

	openedAt := loopEpoch
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	RecordOpen(target, 1_000_000, openedAt, stop)

	loop := lazyLookup(stream)
	require.NotNil(t, loop, "expected a lazily-constructed loop")

	// Relative to the recorded 1,000,000 baseline, 3,000,000 is a +200%
	// move -- must apply. Relative to opts.FloorBps (3,000,000, what an
	// UNSEEDED construction would have used instead), it would be a 0%
	// move -- rejected. Observing SetBitrate fire is what proves
	// RecordOpen's value, not the floor, seeded this loop's baseline.
	loop.Tick(openedAt.Add(3*time.Second), []int{3_000_000})
	bitrates, _ := target.snapshot()
	require.Equal(t, []int{3_000_000}, bitrates, "RecordOpen's baseline was not used to seed the lazily-built loop")
}

// lazyLookup must not start an unstoppable Run goroutine when no stop
// channel is available (i.e. RecordOpen was never called for this
// target) -- Interval > 0 alone is not enough to start Run, `stop != nil`
// is required too (loop.go's own `if stop != nil && opts.Interval > 0`
// guard). This test cannot directly observe "no goroutine was started";
// what it CAN check is that lazyLookup still returns a perfectly usable
// Loop either way (Tick/OnPLI do not depend on Run ever having been
// called), so the guard existing has no functional downside for a caller
// that never seeded a stop channel.
func TestLazyLookup_NoRecordOpen_StillReturnsUsableLoop(t *testing.T) {
	SetDefaultLoopOptions(&LoopOptions{FloorBps: 500_000, CeilingBps: 12_000_000, Interval: time.Millisecond})
	t.Cleanup(func() { SetDefaultLoopOptions(nil) })

	stream := streams.NewStream(nil)
	target := newFakeTargetProducer()
	stream.AddProducer(target)
	// Deliberately no RecordOpen call for target.

	HandlePLI(stream, "viewer-1")

	_, idrCalls := target.snapshot()
	require.Equal(t, 1, idrCalls, "a loop lazily built with no recorded open-seed must still work for OnPLI")
}

// Concurrent first-time lookups for the same never-before-seen stream must
// not construct two different Loops (which would give two independent
// IDRLimiters/BitrateControllers silently splitting one viewer's state) --
// this is lazyLookup's own double-checked-locking race, exercised for
// real with concurrent goroutines rather than reasoned about.
func TestLazyLookup_ConcurrentFirstLookups_ConstructExactlyOneLoop(t *testing.T) {
	SetDefaultLoopOptions(&LoopOptions{FloorBps: 500_000, CeilingBps: 12_000_000, Interval: time.Hour})
	t.Cleanup(func() { SetDefaultLoopOptions(nil) })

	stream := streams.NewStream(nil)
	target := newFakeTargetProducer()
	stream.AddProducer(target)

	const racers = 20
	loops := make([]*Loop, racers)
	var wg sync.WaitGroup
	for i := 0; i < racers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			loops[i] = lazyLookup(stream)
		}(i)
	}
	wg.Wait()

	for i, loop := range loops {
		require.NotNil(t, loop, "racer %d got a nil loop", i)
		require.Same(t, loops[0], loop, "racer %d got a different *Loop instance than racer 0 -- lazyLookup constructed more than one", i)
	}
}

// --- WP5 part A: leak coverage (PLAN_GO2RTC.md §4) -----------------------
//
// Both tests below drive the WIRING (HandlePLI/HandleDisconnect, the
// registry, lazyLookup) that real callers (internal/webrtc/webrtc.go) go
// through, not pkg/control.IDRLimiter's Allow/Forget in isolation --
// pkg/control/idr_test.go's own TestIDRLimiter_ConcurrentAllowAndForget_
// NoRaceAndConsistentState already proves IDRLimiter itself does not leak;
// what it CANNOT prove is that this package's own disconnect-cleanup
// wiring actually calls Forget on every real disconnect path. That is the
// gap these two close.

// settleGoroutines gives any goroutines that were told to stop a moment to
// actually observe it and exit before NumGoroutine is read -- select on a
// closed channel does not fire synchronously with the close() call from
// another goroutine's point of view, so reading immediately after would be
// a race against the very thing being measured, not a real leak check.
// runtime.GC() first so a goroutine blocked only on being collected (none
// of this file's code does that, but background runtime goroutines can)
// does not add noise.
func settleGoroutines() int {
	runtime.GC()
	time.Sleep(30 * time.Millisecond)
	return runtime.NumGoroutine()
}

// TestLoop_RepeatedConnectDisconnect_IDRLimiterStateStaysBounded is WP5
// part A item 1's viewer-churn half: many distinct viewers connecting
// (their first PLI/insurance IDR) and disconnecting, through the SAME
// registered Loop a single long-lived nvenc stream would have in
// production. This is the leak control.IDRLimiter.Forget's own doc comment
// warns about (every viewer ID is fresh, never reused) and that WP4's
// HandleDisconnect wiring exists specifically to prevent -- proven here via
// IDRLimiter.TrackedViewers(), not by reasoning that ForgetViewer must be
// getting called because the code says so.
func TestLoop_RepeatedConnectDisconnect_IDRLimiterStateStaysBounded(t *testing.T) {
	stream := streams.NewStream(nil)
	target := &fakeTarget{}
	l := NewLoop(stream, target, 2_000_000, loopEpoch, 500_000, 12_000_000)
	now := loopEpoch
	l.now = func() time.Time { return now }

	Register(stream, l)
	t.Cleanup(func() { Unregister(stream) })

	baseline := settleGoroutines()

	const rounds = 150
	for i := 0; i < rounds; i++ {
		viewerID := fmt.Sprintf("leak-viewer-%d", i)
		now = now.Add(time.Second)         // clears the global IDR gate every round, isolating this from IDRLimiter's own rate-limiting
		HandlePLI(stream, viewerID)        // viewer connects, sends its insurance IDR
		HandleDisconnect(stream, viewerID) // viewer disconnects
	}

	require.Zero(t, l.idr.TrackedViewers(), "every one of %d viewers disconnected -- IDRLimiter must not still be tracking any of them", rounds)

	after := settleGoroutines()
	require.LessOrEqual(t, after, baseline+5, "goroutine count must stay stable across %d connect/disconnect rounds (got %d -> %d) -- HandlePLI/HandleDisconnect must not spawn a goroutine per call", rounds, baseline, after)
}

// TestLazyLookup_RepeatedProducerReplacement_DoesNotLeakRunGoroutines is WP5
// part A item 1's other half, at the surface that can ACTUALLY leak a
// goroutine in this package: lazyLookup starts `go loop.Run(...)`
// (loop.go's own comment on that line) whenever it lazily constructs a NEW
// Loop for a producer with a recorded stop channel. streams.Producer.
// reconnect() (internal/streams/producer.go) replaces a stream's producer
// in place -- e.g. a brief RTSP drop -- many times over a long-running
// process's life, and each replacement this package sees as a "new target"
// triggers exactly that path (TestLazyLookup_ReconnectBuildsFreshLoopFor
// NewProducer already proves ONE such replacement rebinds correctly; this
// proves MANY in a row do not accumulate Run goroutines that never exit).
func TestLazyLookup_RepeatedProducerReplacement_DoesNotLeakRunGoroutines(t *testing.T) {
	SetDefaultLoopOptions(&LoopOptions{FloorBps: 500_000, CeilingBps: 12_000_000, Interval: time.Millisecond})
	t.Cleanup(func() { SetDefaultLoopOptions(nil) })

	stream := streams.NewStream(nil)
	baseline := settleGoroutines()

	const rounds = 120
	for i := 0; i < rounds; i++ {
		target := newFakeTargetProducer()
		stream.AddProducer(target)

		stop := make(chan struct{})
		RecordOpen(target, 1_000_000, loopEpoch, stop)

		HandlePLI(stream, "viewer-1") // first lookup for this target -- lazily constructs a Loop and starts Run since Interval>0 and stop!=nil

		stream.RemoveProducer(target) // simulates reconnect() swapping the producer out
		ForgetOpen(target)
		close(stop) // simulates mediaAUSource.Close -- Run's select on stop must observe this and return
	}

	after := settleGoroutines()
	require.LessOrEqual(t, after, baseline+10, "expected goroutine count to stay roughly stable across %d producer-replacement rounds, each starting a Run goroutine (got %d -> %d) -- a Run goroutine is leaking instead of exiting when its stop channel closes", rounds, baseline, after)
}

// --- WP5 part A item 2: bitrate deadband under adversarial estimates -----

// TestLoop_Tick_OscillatingEstimates_DeadbandPreventsThrashing feeds a
// single viewer's estimate oscillating +-7.5% around the baseline, every
// 500ms, well past the 3s minInterval on every tick -- so ONLY the 15%
// relative-move condition is what has to hold this back. A naive "apply on
// any changed estimate" implementation would call SetBitrate on every one
// of the 20 ticks below; the real deadband must call it zero times, since
// no single tick's move from the (never-changing, because nothing ever
// applies) 2,000,000 baseline exceeds 15%.
func TestLoop_Tick_OscillatingEstimates_DeadbandPreventsThrashing(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)

	now := loopEpoch
	for i := 0; i < 20; i++ {
		now = now.Add(500 * time.Millisecond)
		bps := 2_150_000 // +7.5%
		if i%2 == 1 {
			bps = 1_850_000 // -7.5%
		}
		l.Tick(now, []int{bps})
	}

	bitrates, _ := target.snapshot()
	require.Empty(t, bitrates, "oscillation within the 15%% deadband must never apply, no matter how many ticks accumulate")
}

// TestLoop_Tick_AdversarialDescendingSeries_AppliesOnlyWhenBothConditionsClear
// is WP5 part A item 2's other half: a single viewer's estimate that
// genuinely does need to come down, evaluated on a tick schedule and value
// series deliberately chosen so BOTH the 15% delta gate and the 3s interval
// gate independently reject at least one tick each, proving the two
// conditions are checked together, not just "either one is enough":
//
//	t=1s  9,000,000 (+350% vs 2M baseline)  -- interval gate rejects (1s<3s)
//	t=4s  1,900,000 (-5% vs 2M baseline)    -- delta gate rejects (5%<=15%)... [see inline table]
//
// (exact numbers and the resulting apply/reject sequence are documented
// inline below, since this is the test that would catch a "delta OR
// interval, not delta AND interval" regression that none of the simpler
// single-tick WP4 tests above can distinguish).
func TestLoop_Tick_AdversarialDescendingSeries_AppliesOnlyWhenBothConditionsClear(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)

	now := loopEpoch
	tick := func(d time.Duration, bps int) {
		now = loopEpoch.Add(d)
		l.Tick(now, []int{bps})
	}

	tick(1*time.Second, 2_100_000)  // +5% vs 2M: delta gate rejects
	tick(2*time.Second, 1_900_000)  // -5% vs 2M: delta gate rejects
	tick(3*time.Second, 2_000_000)  // 0%: delta gate rejects
	tick(4*time.Second, 1_600_000)  // -20% vs 2M, 4s since open: BOTH clear -> applies, baseline becomes 1,600,000 @ t4s
	tick(5*time.Second, 1_550_000)  // -3.1% vs new 1.6M baseline: delta gate rejects
	tick(6*time.Second, 1_900_000)  // +18.75% vs 1.6M (delta clears) but only 2s since t4 apply: interval gate rejects
	tick(7*time.Second, 1_900_000)  // same +18.75%, now 3s since t4 apply: BOTH clear -> applies, baseline becomes 1,900,000 @ t7s
	tick(8*time.Second, 1_850_000)  // -2.6% vs new 1.9M baseline: delta gate rejects
	tick(9*time.Second, 2_050_000)  // +7.9% vs 1.9M: delta gate rejects
	tick(10*time.Second, 1_900_000) // 0%: delta gate rejects

	bitrates, _ := target.snapshot()
	require.Equal(t, []int{1_600_000, 1_900_000}, bitrates,
		"expected exactly 2 applies out of 10 ticks (t4 and t7) -- a naive implementation, or one missing either the delta or the interval gate, would produce a different count or different values")
}

// --- WP5 part A item 3: min-not-average across viewers, under churn ------

// TestLoop_Tick_MinNotAverageAcrossViewers_UnderChurn simulates three
// viewers (A=9M good link, B=1.5M bad link, C=4M medium) joining and
// leaving over time by varying the estimates slice Tick receives between
// calls -- exactly what Loop.Run does each poll (CollectEstimates re-reads
// stream.Consumers() fresh every tick, loop.go's own doc comment), so
// varying the slice IS how a real join/leave is observed from Tick's point
// of view; this package's own header comment documents that Tick/collect
// are tested at this layer specifically so CollectEstimates' "thin glue
// over a real *streams.Stream" does not have to be re-proven here.
//
// The sequence is chosen so EVERY apply's exact value proves it tracked the
// MINIMUM of whoever was live at that instant, not an average and not
// whichever viewer joined last:
//
//	t=1s  A only            (9M)         -- interval gate rejects (1s<3s)
//	t=4s  A+B                (min=1.5M)  -- BOTH clear -> applies 1,500,000 (NOT 9M, NOT avg 5.25M)
//	t=5s  A+C (B left)       (min=4M)    -- interval gate rejects (1s since t4)
//	t=7s  A+C (B still gone) (min=4M)    -- BOTH clear -> applies 4,000,000 (proves B's departure stopped influencing the min)
//	t=8s  A only (C left)    (min=9M)    -- interval gate rejects (1s since t7)
//	t=10s A only              (9M)        -- BOTH clear -> applies 9,000,000 (proves the target correctly rises once every weak viewer is gone)
func TestLoop_Tick_MinNotAverageAcrossViewers_UnderChurn(t *testing.T) {
	target := &fakeTarget{}
	l := NewLoop(streams.NewStream(nil), target, 2_000_000, loopEpoch, 500_000, 12_000_000)

	viewerA := fakeFeedbackConsumer{fb: webrtc.Feedback{TargetBitrate: 9_000_000}}
	viewerB := fakeFeedbackConsumer{fb: webrtc.Feedback{TargetBitrate: 1_500_000}}
	viewerC := fakeFeedbackConsumer{fb: webrtc.Feedback{TargetBitrate: 4_000_000}}

	tickWith := func(d time.Duration, present ...core.Consumer) {
		l.Tick(loopEpoch.Add(d), collectEstimates(present))
	}

	tickWith(1*time.Second, viewerA)
	tickWith(4*time.Second, viewerA, viewerB)
	tickWith(5*time.Second, viewerA, viewerC) // B left
	tickWith(7*time.Second, viewerA, viewerC)
	tickWith(8*time.Second, viewerA) // C left
	tickWith(10*time.Second, viewerA)

	bitrates, _ := target.snapshot()
	require.Equal(t, []int{1_500_000, 4_000_000, 9_000_000}, bitrates,
		"expected the min-of-currently-connected-viewers value at each apply -- B's 1.5M while connected, then A/C's min 4M once B left, then A's own 9M once C left too; an average or last-joined implementation would produce different values")
}

// --- HandleConnect: the loop must not be bootstrapped by a PLI ----------

// TestHandleConnect_BuildsLoopWithoutAnyPLI pins the fix for a hole found on
// 2026-09-10 by reading the call graph rather than by a failing test.
//
// Before HandleConnect existed, lookup() had exactly two callers, HandlePLI
// and HandleDisconnect, and lazyLookup (the only thing that constructs a
// Loop in production, and the only thing that starts loop.Run) was reachable
// only through them. So the BITRATE half of the control loop -- Run's ticker
// reading Feedback().TargetBitrate and calling SetBitrate -- did not exist
// until a viewer asked for a keyframe. A viewer on a clean link never does,
// and for that viewer SetBitrate was never called at all.
//
// What this test proves and what it deliberately does not: it proves the
// Loop is CONSTRUCTED at connect with no PLI anywhere in the test. It does
// not re-prove that Run then ticks or that Tick then applies -- lazyLookup
// starts Run on exactly the `stop != nil && Interval > 0` condition seeded
// below, and Run/Tick have their own tests above. Re-asserting them here
// through a real stream.AddConsumer would test streams' consumer
// negotiation, not this wiring.
func TestHandleConnect_BuildsLoopWithoutAnyPLI(t *testing.T) {
	SetDefaultLoopOptions(&LoopOptions{FloorBps: 500_000, CeilingBps: 12_000_000, Interval: 50 * time.Millisecond})
	t.Cleanup(func() { SetDefaultLoopOptions(nil) })

	stream := streams.NewStream(nil)
	target := newFakeTargetProducer()
	stream.AddProducer(target)

	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	RecordOpen(target, 1_000_000, loopEpoch, stop)
	t.Cleanup(func() { ForgetOpen(target) })

	lazyMu.Lock()
	_, existedBefore := lazyRegistry[stream]
	lazyMu.Unlock()
	require.False(t, existedBefore, "no loop should exist for a stream nobody has connected to yet")

	HandleConnect(stream) // the whole test: connect, and never send a PLI

	lazyMu.Lock()
	entry, existsNow := lazyRegistry[stream]
	delete(lazyRegistry, stream)
	lazyMu.Unlock()
	require.True(t, existsNow,
		"HandleConnect did not construct a loop -- the bitrate half is still waiting for a PLI that a healthy viewer never sends")
	require.NotNil(t, entry.loop)
	require.Equal(t, Target(target), entry.target, "the loop was built for a different target than the stream's own encoder producer")

	_, idrCalls := target.snapshot()
	require.Zero(t, idrCalls,
		"HandleConnect must not request a keyframe -- it only ensures the loop exists; requesting one here would make every connect cost an IDR")
}

// TestForgetOpen_AlsoDropsTheLazyLoop pins that the two halves of one piece
// of state are cleaned together. openSeeds and lazyRegistry are both keyed
// off the same producer; ForgetOpen used to clear only the first, leaving a
// *Loop (and through it a *streams.Stream) alive for every stream that ever
// had an encoder.
//
// This was never a correctness bug -- lazyLookup re-verifies entry.target
// against the stream's current producer, so a stale entry is rebuilt, never
// reused -- which is exactly why nothing failed while it accumulated.
func TestForgetOpen_AlsoDropsTheLazyLoop(t *testing.T) {
	SetDefaultLoopOptions(&LoopOptions{FloorBps: 500_000, CeilingBps: 12_000_000, Interval: 50 * time.Millisecond})
	t.Cleanup(func() { SetDefaultLoopOptions(nil) })

	stream := streams.NewStream(nil)
	target := newFakeTargetProducer()
	stream.AddProducer(target)

	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	RecordOpen(target, 1_000_000, loopEpoch, stop)

	HandleConnect(stream)

	lazyMu.Lock()
	_, exists := lazyRegistry[stream]
	lazyMu.Unlock()
	require.True(t, exists, "precondition: HandleConnect should have built a loop")

	ForgetOpen(target) // what mediaAUSource.Close calls when the producer dies

	lazyMu.Lock()
	_, stillThere := lazyRegistry[stream]
	lazyMu.Unlock()
	require.False(t, stillThere,
		"ForgetOpen cleared openSeeds but left lazyRegistry holding a Loop -> Stream for this dead producer")
}

// TestHandleConnect_NoEncoderOnStreamIsANoOp: most streams in this process
// are passthrough and have no Target behind them at all. HandleConnect runs
// for every WebRTC viewer of every stream, so it has to be free and silent
// on those, not just harmless.
func TestHandleConnect_NoEncoderOnStreamIsANoOp(t *testing.T) {
	SetDefaultLoopOptions(&LoopOptions{FloorBps: 500_000, CeilingBps: 12_000_000, Interval: 50 * time.Millisecond})
	t.Cleanup(func() { SetDefaultLoopOptions(nil) })

	stream := streams.NewStream(nil)
	stream.AddProducer(fakeNonTargetProducer{})

	HandleConnect(stream)

	lazyMu.Lock()
	_, exists := lazyRegistry[stream]
	lazyMu.Unlock()
	require.False(t, exists, "a stream with no encoder must not get a control loop")
}
