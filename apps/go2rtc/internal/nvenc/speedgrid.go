package nvenc

// SpeedGrid is the reference implementation of speedgrid.h (the C copy that
// media.c really runs). No cgo, so it is unit-tested on any machine, and
// speedgrid_c_test.go proves the C header agrees with it.
//
// For playback at N times, the source arrives N times faster than real time
// and the output must still leave at the normal fps. A decoded frame is kept
// only when its source timestamp reaches the next grid point (N/fps of source
// time apart); its output timestamp is the source timestamp divided by N.
// Selecting by timestamp rather than "every Nth frame" keeps the output
// cadence steady when the source frame rate wobbles.

const (
	speedGridToleranceUs = 2000    // absorbs 90 kHz -> us rounding of 15 fps spacing
	speedGridRebaseUs    = 1000000 // a backwards jump larger than this re-anchors
)

type SpeedGrid struct {
	speed    int64
	fps      int64
	started  bool
	firstUs  int64
	lastUs   int64
	lastSlot int64
}

func NewSpeedGrid(speed, fps int) *SpeedGrid {
	return &SpeedGrid{speed: int64(speed), fps: int64(fps), lastSlot: -1}
}

// Select reports whether the frame with source pts ptsUs (microseconds) is
// kept, and if so its output timestamp in microseconds starting near 0.
// hasPTS=false means the decoder gave no timestamp; the frame is placed one
// nominal frame after the previous one.
func (g *SpeedGrid) Select(ptsUs int64, hasPTS bool) (outUs int64, keep bool) {
	var rel int64
	switch {
	case !g.started:
		g.started = true
		if hasPTS {
			g.firstUs = ptsUs
		}
	case hasPTS:
		rel = ptsUs - g.firstUs
		if rel < g.lastUs-speedGridRebaseUs {
			g.firstUs = ptsUs - g.lastUs
			rel = g.lastUs
		}
	default:
		rel = g.lastUs + 1000000/g.fps
	}

	if rel < g.lastUs {
		return 0, false
	}
	slot := (rel + speedGridToleranceUs) * g.fps / (g.speed * 1000000)
	g.lastUs = rel
	if slot <= g.lastSlot {
		return 0, false
	}
	g.lastSlot = slot
	return rel / g.speed, true
}
