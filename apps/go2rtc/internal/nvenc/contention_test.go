package nvenc

import (
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

type sentReport struct {
	contended bool
	reason    string
}

type reportLog struct {
	mu   sync.Mutex
	sent []sentReport
	got  chan struct{}
}

func (r *reportLog) post(contended bool, reason string) {
	r.mu.Lock()
	r.sent = append(r.sent, sentReport{contended, reason})
	r.mu.Unlock()
	select {
	case r.got <- struct{}{}:
	default:
	}
}

func (r *reportLog) all() []sentReport {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]sentReport(nil), r.sent...)
}

// useNotifier installs a notifier driven by an injected clock for the
// length of one test, the same "inject the clock, never sleep for logic"
// rule loop_test.go follows. The first-frame timer is the one real timer.
func useNotifier(t *testing.T, opts ContentionOptions, clock *time.Time) *reportLog {
	t.Helper()
	log := &reportLog{got: make(chan struct{}, 16)}
	n := newContentionNotifier(opts, func() time.Time { return *clock }, log.post)
	contentionPtr.Store(n)
	t.Cleanup(func() { contentionPtr.Store(nil) })
	return log
}

var testOpts = ContentionOptions{
	URL:              "http://127.0.0.1:0/unused",
	FirstFrameBudget: time.Hour, // tests that need the timer set their own
	LagBudget:        500 * time.Millisecond,
	ResendInterval:   10 * time.Second,
}

// frames feeds `count` AUs at 15 fps; extra(i) is how much later than
// on-time AU i leaves the encoder.
func frames(w *encoderWatch, start time.Time, count int, extra func(i int) time.Duration) time.Time {
	const ptsBase = int64(987_654_321) // the camera's own, unrelated PTS origin
	step := time.Second / 15
	var now time.Time
	for i := 0; i < count; i++ {
		now = start.Add(time.Duration(i)*step + extra(i))
		w.Frame(now, ptsBase+int64(i)*step.Microseconds())
	}
	return now
}

func TestContention_DisabledIsANoOp(t *testing.T) {
	contentionPtr.Store(nil)
	w := watchEncoder()
	w.Frame(time.Now(), 0)
	w.Closed()
}

func TestContention_SteadyEncoderNeverReports(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	log := useNotifier(t, testOpts, &clock)
	w := watchEncoder()
	// A constant 120 ms pipeline delay plus +-40 ms jitter: normal, not stutter.
	frames(w, clock, 15*60*5, func(i int) time.Duration {
		return 120*time.Millisecond + time.Duration((i*37)%80-40)*time.Millisecond
	})
	require.Empty(t, log.all())
}

func TestContention_FallingBehindReportsOnce(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	log := useNotifier(t, testOpts, &clock)
	w := watchEncoder()
	// Healthy for 10 s, then every frame 30 ms later than the last: the
	// encoder cannot keep up and a backlog grows.
	frames(w, clock, 15*30, func(i int) time.Duration {
		if i < 150 {
			return 0
		}
		return time.Duration(i-150) * 30 * time.Millisecond
	})
	sent := log.all()
	require.Len(t, sent, 1, "re-reports are held back by ResendInterval")
	require.True(t, sent[0].contended)
	require.Contains(t, sent[0].reason, "behind the camera")
}

func TestContention_SlowClockDriftOverHoursIsNotStutter(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	log := useNotifier(t, testOpts, &clock)
	w := watchEncoder()
	// 100 ppm drift between camera and PC for 3 h = 1.08 s total, far past
	// LagBudget in absolute terms, but only ~6 ms per minute.
	frames(w, clock, 15*3600*3, func(i int) time.Duration {
		return time.Duration(float64(i) / 15 * 100e-6 * float64(time.Second))
	})
	require.Empty(t, log.all())
}

func TestContention_FirstFrameTooLateReports(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	opts := testOpts
	opts.FirstFrameBudget = 30 * time.Millisecond
	log := useNotifier(t, opts, &clock)
	w := watchEncoder()
	select {
	case <-log.got:
	case <-time.After(5 * time.Second):
		t.Fatal("no report for an encoder that never produced a frame")
	}
	require.Contains(t, log.all()[0].reason, "first frame")
	w.Closed()
}

func TestContention_FirstFrameInTimeStopsTheTimer(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	opts := testOpts
	opts.FirstFrameBudget = 50 * time.Millisecond
	log := useNotifier(t, opts, &clock)
	w := watchEncoder()
	w.Frame(clock, 0)
	time.Sleep(150 * time.Millisecond) // past the budget: the stopped timer must not fire
	require.Empty(t, log.all())
}

func TestContention_AllClearOnlyWhenTheLastEncoderCloses(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	log := useNotifier(t, testOpts, &clock)
	a, b := watchEncoder(), watchEncoder()
	contentionPtr.Load().report("test")
	a.Closed()
	a.Closed() // twice: still one encoder gone
	require.Len(t, log.all(), 1, "one encoder still open: no all-clear yet")
	b.Closed()
	sent := log.all()
	require.Len(t, sent, 2)
	require.False(t, sent[1].contended)
}

func TestContention_NoAllClearWhenNothingWasReported(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	log := useNotifier(t, testOpts, &clock)
	w := watchEncoder()
	w.Closed()
	require.Empty(t, log.all())
}

func TestContention_StillContendedResendsAfterTheInterval(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	log := useNotifier(t, testOpts, &clock)
	n := contentionPtr.Load()
	n.report("a")
	n.report("b")
	clock = clock.Add(11 * time.Second)
	n.report("c")
	require.Equal(t, []sentReport{{true, "a"}, {true, "c"}}, log.all())
}

func TestContention_SingleFrameJitterBurstDoesNotReport(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	log := useNotifier(t, testOpts, &clock)
	w := watchEncoder()
	// Normal frames with isolated 1-frame and 2-frame arrival bursts past
	// LagBudget must not false-trigger contention once the next frame recovers.
	frames(w, clock, 15*20, func(i int) time.Duration {
		if i == 50 || i == 100 || i == 101 {
			return 700 * time.Millisecond
		}
		return 0
	})
	require.Empty(t, log.all())
}
