// contention.go tells the camera narrator (deploy/camera-vlm/live_narrator.py,
// whose llama-server shares `.11`'s GTX 1060 with these encoders) when an
// encoded live tier is ACTUALLY being held back by the GPU, so description
// yields only then -- never merely because someone is watching. Passthrough
// viewing never opens an encoder, so it can never pause anything.
//
// Pushed on the event, never polled. Two events count as "the GPU is making
// live stutter":
//
//   - an encoder that has not produced its first access unit FirstFrameBudget
//     after it was asked to open: the viewer is looking at a spinner. The
//     budget has to sit above the camera's own keyframe wait -- the first AU
//     needs an IDR, and cam158's GOP is 60 frames (4 s) with occasional 90
//     (6 s), measured 2026-09-11 (PLAN_ENCODER_REBUILD.MD BUG-2) -- or every
//     ordinary start would count;
//   - a running encoder whose output falls LagBudget further behind the
//     camera's clock than the best it managed over the last minute: frames
//     reach the viewer late, which is what stutter is. Comparing against a
//     recent best, not a fixed number, cancels the unknown offset between
//     the camera's PTS origin and this machine's clock, and the one-minute
//     window keeps slow clock drift between the two from accumulating into a
//     false alarm over a long viewing.
//
// The all-clear goes out when the last encoder closes: nobody is watching an
// encoded tier any more. One goes out at startup too, so a narrator still
// paused from before a go2rtc restart is released. A still-lagging encoder
// re-reports at most once per ResendInterval, so a narrator restarted in the
// middle of a viewing learns again instead of resuming against it.
package nvenc

import (
	"bytes"
	"encoding/json"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/rs/zerolog"
)

type ContentionOptions struct {
	URL              string
	FirstFrameBudget time.Duration
	LagBudget        time.Duration
	ResendInterval   time.Duration
}

// lagWindow is how far back the "best lag" baseline reaches: two buckets of
// half this each, rotated, so the baseline is the minimum over the last
// 30-60 s.
const lagWindow = time.Minute

// lagConsecutiveFrames requires sustained lag across consecutive frames so a
// single-frame camera arrival burst does not trigger a false contention event.
const lagConsecutiveFrames = 3

type contentionNotifier struct {
	opts   ContentionOptions
	now    func() time.Time
	post   func(contended bool, reason string)
	logger zerolog.Logger

	mu        sync.Mutex
	open      int
	contended bool
	lastSent  time.Time
}

var contentionPtr atomic.Pointer[contentionNotifier]

// SetContentionOptions enables reporting (nvenc.go's Init, from YAML). An
// empty URL leaves it disabled: watchEncoder then hands back a watch whose
// methods do nothing.
func SetContentionOptions(opts ContentionOptions, logger zerolog.Logger) {
	if opts.URL == "" {
		contentionPtr.Store(nil)
		return
	}
	n := newContentionNotifier(opts, time.Now, httpPoster(opts.URL, logger))
	n.logger = logger
	contentionPtr.Store(n)
	n.send(false, "go2rtc started")
}

func newContentionNotifier(opts ContentionOptions, now func() time.Time, post func(bool, string)) *contentionNotifier {
	return &contentionNotifier{opts: opts, now: now, post: post, logger: zerolog.Nop()}
}

// httpPoster sends each report on its own goroutine: an encoder's frame path
// must never wait on the narrator, and a narrator that is down is simply
// not listening (logged at debug, nothing retried -- the next event or the
// resend interval carries the state again).
func httpPoster(url string, logger zerolog.Logger) func(bool, string) {
	client := &http.Client{Timeout: 2 * time.Second}
	return func(contended bool, reason string) {
		body, _ := json.Marshal(map[string]any{"contended": contended, "reason": reason})
		go func() {
			res, err := client.Post(url, "application/json", bytes.NewReader(body))
			if err != nil {
				logger.Debug().Err(err).Bool("contended", contended).Msg("[nvenc] contention report not delivered")
				return
			}
			_ = res.Body.Close()
		}()
	}
}

func (n *contentionNotifier) send(contended bool, reason string) {
	n.post(contended, reason)
	n.logger.Info().Bool("contended", contended).Str("reason", reason).Msg("[nvenc] gpu contention")
}

func (n *contentionNotifier) report(reason string) {
	n.mu.Lock()
	now := n.now()
	if n.contended && now.Sub(n.lastSent) < n.opts.ResendInterval {
		n.mu.Unlock()
		return
	}
	n.contended = true
	n.lastSent = now
	n.mu.Unlock()
	n.send(true, reason)
}

func (n *contentionNotifier) opened() {
	n.mu.Lock()
	n.open++
	n.mu.Unlock()
}

func (n *contentionNotifier) closed() {
	n.mu.Lock()
	n.open--
	clear := n.open == 0 && n.contended
	if clear {
		n.contended = false
	}
	n.mu.Unlock()
	if clear {
		n.send(false, "no encoded viewer left")
	}
}

// encoderWatch is one encoder's view: its first-frame timer and its lag
// baseline. Frame is called from that encoder's own read loop only, so the
// baseline needs no lock; Closed may come from another goroutine, hence once.
type encoderWatch struct {
	n          *contentionNotifier
	firstFrame *time.Timer
	seenFrame  bool

	bucketStart    time.Time
	curMin         int64
	prevMin        int64
	haveCur        bool
	havePrev       bool
	consecutiveLag int

	closeOnce sync.Once
}

// watchEncoder starts watching an encoder that is about to open. Never nil.
func watchEncoder() *encoderWatch {
	n := contentionPtr.Load()
	w := &encoderWatch{n: n}
	if n == nil {
		return w
	}
	n.opened()
	w.firstFrame = time.AfterFunc(n.opts.FirstFrameBudget, func() {
		n.report("first frame not out " + n.opts.FirstFrameBudget.String() + " after open")
	})
	return w
}

// Frame records one access unit leaving the encoder: wall-clock now, and the
// camera PTS (microseconds) it carries.
func (w *encoderWatch) Frame(now time.Time, ptsMicros int64) {
	if w.n == nil {
		return
	}
	if !w.seenFrame {
		w.seenFrame = true
		w.firstFrame.Stop()
	}
	lag := now.UnixMicro() - ptsMicros
	if !w.haveCur || now.Sub(w.bucketStart) >= lagWindow/2 {
		if w.haveCur {
			w.prevMin, w.havePrev = w.curMin, true
		}
		w.curMin, w.haveCur, w.bucketStart = lag, true, now
	} else if lag < w.curMin {
		w.curMin = lag
	}
	best := w.curMin
	if w.havePrev && w.prevMin < best {
		best = w.prevMin
	}
	if behind := time.Duration(lag-best) * time.Microsecond; behind > w.n.opts.LagBudget {
		w.consecutiveLag++
		if w.consecutiveLag >= lagConsecutiveFrames {
			w.n.report("output " + behind.Round(time.Millisecond).String() + " behind the camera")
		}
	} else {
		w.consecutiveLag = 0
	}
}

// Closed: the encoder is gone (opened and closed, or failed to open).
func (w *encoderWatch) Closed() {
	if w.n == nil {
		return
	}
	w.closeOnce.Do(func() {
		w.firstFrame.Stop()
		w.n.closed()
	})
}
