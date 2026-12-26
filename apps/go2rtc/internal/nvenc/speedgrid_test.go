package nvenc

import (
	"math/rand"
	"testing"
)

// ticksToUs converts a 90 kHz RTP clock to microseconds, the way the decoder
// hands timestamps to media.c.
func ticksToUs(ticks int64) int64 { return ticks * 1000000 / 90000 }

func selectAll(g *SpeedGrid, ptsUs []int64) (kept []int, out []int64) {
	for i, p := range ptsUs {
		if o, ok := g.Select(p, true); ok {
			kept = append(kept, i)
			out = append(out, o)
		}
	}
	return
}

func steadySource(n int, fps int64, startUs int64) []int64 {
	pts := make([]int64, n)
	for i := range pts {
		// 90 kHz ticks, rounded like a real RTP clock
		ticks := int64(i) * 90000 / fps
		pts[i] = startUs + ticksToUs(ticks)
	}
	return pts
}

func TestSpeedGrid_15fpsSourceKeepsEveryNthFrame(t *testing.T) {
	for _, n := range []int{2, 4, 10} {
		pts := steadySource(600, 15, 123456789) // 40 s of source, arbitrary non-zero start
		kept, out := selectAll(NewSpeedGrid(n, 15), pts)
		for k, idx := range kept {
			if idx != k*n {
				t.Fatalf("N=%d: kept[%d]=%d, want %d", n, k, idx, k*n)
			}
		}
		if want := (600 + n - 1) / n; len(kept) != want {
			t.Fatalf("N=%d: kept %d frames, want %d", n, len(kept), want)
		}
		// output pts start at 0 and are spaced 1/15 s (within 1 us of rounding)
		if out[0] != 0 {
			t.Fatalf("N=%d: first output pts %d, want 0", n, out[0])
		}
		for k := 1; k < len(out); k++ {
			d := out[k] - out[k-1]
			if d < 66665 || d > 66669 {
				t.Fatalf("N=%d: output spacing %d us at %d, want ~66667", n, d, k)
			}
		}
	}
}

func TestSpeedGrid_SourceAdvancesNTimesFasterThanOutput(t *testing.T) {
	pts := steadySource(1500, 15, 0) // 100 s of source
	for _, n := range []int{4, 10} {
		kept, out := selectAll(NewSpeedGrid(n, 15), pts)
		srcSpan := pts[kept[len(kept)-1]] - pts[kept[0]]
		outSpan := out[len(out)-1] - out[0]
		ratio := float64(srcSpan) / float64(outSpan)
		if ratio < float64(n)-0.001 || ratio > float64(n)+0.001 {
			t.Fatalf("N=%d: source/output span ratio %.4f", n, ratio)
		}
	}
}

func TestSpeedGrid_JitterStillGivesOneFramePerSlot(t *testing.T) {
	r := rand.New(rand.NewSource(1))
	pts := steadySource(1500, 15, 5_000_000)
	for i := range pts {
		pts[i] += int64(r.Intn(20001)) - 10000 // +-10 ms
	}
	pts[0] = 5_000_000 // anchor frame is the reference
	for _, n := range []int{4, 10} {
		kept, out := selectAll(NewSpeedGrid(n, 15), pts)
		// at most one frame per grid slot, and no slot skipped on a steady source
		if want := 1500 / n; len(kept) < want-1 || len(kept) > want+1 {
			t.Fatalf("N=%d: kept %d, want about %d", n, len(kept), want)
		}
		for k := 1; k < len(out); k++ {
			d := out[k] - out[k-1]
			if d < 66667-2*10000 || d > 66667+2*10000 {
				t.Fatalf("N=%d: spacing %d us at %d outside jitter bounds", n, d, k)
			}
			if d <= 0 {
				t.Fatalf("N=%d: output pts not increasing at %d", n, k)
			}
		}
	}
}

func TestSpeedGrid_30fpsSourceStillOutputsOneFramePerSlot(t *testing.T) {
	pts := steadySource(900, 30, 0) // 30 s
	kept, out := selectAll(NewSpeedGrid(4, 15), pts)
	// slot is 4/15 s = 8 source frames at 30 fps
	for k, idx := range kept {
		if idx != k*8 {
			t.Fatalf("kept[%d]=%d, want %d", k, idx, k*8)
		}
	}
	_ = out
}

func TestSpeedGrid_GapInSourceIsKeptOnceAndStaysMonotonic(t *testing.T) {
	pts := steadySource(300, 15, 0)
	for i := 100; i < len(pts); i++ {
		pts[i] += 20_000_000 // 20 s hole in the recording
	}
	kept, out := selectAll(NewSpeedGrid(4, 15), pts)
	var afterGap int
	for k, idx := range kept {
		if idx == 100 {
			afterGap = k
		}
	}
	if afterGap == 0 {
		t.Fatalf("first frame after the gap must be kept (kept=%v)", kept)
	}
	// the hole is compressed by N in the output, not skipped over silently
	if d := out[afterGap] - out[afterGap-1]; d < 20_000_000/4 || d > 20_000_000/4+300_000 {
		t.Fatalf("gap spacing in output %d us, want about %d", d, 20_000_000/4)
	}
	for k := 1; k < len(out); k++ {
		if out[k] <= out[k-1] {
			t.Fatalf("output pts not increasing at %d", k)
		}
	}
}

func TestSpeedGrid_BackwardsStepsAreDroppedAndBigRewindReanchors(t *testing.T) {
	g := NewSpeedGrid(4, 15)
	pts := steadySource(60, 15, 0)
	_, out := selectAll(g, pts)
	last := out[len(out)-1]
	// small step back: dropped
	if _, ok := g.Select(pts[59]-300_000, true); ok {
		t.Fatalf("a frame slightly behind the previous one must be dropped")
	}
	// big rewind (file restarted): re-anchored, output keeps increasing
	var got []int64
	for _, p := range steadySource(60, 15, 0) {
		if o, ok := g.Select(p, true); ok {
			got = append(got, o)
		}
	}
	if len(got) < 10 {
		t.Fatalf("after a rewind the grid must keep selecting, got %d frames", len(got))
	}
	if got[0] < last {
		t.Fatalf("output pts went backwards after rewind: %d < %d", got[0], last)
	}
	for k := 1; k < len(got); k++ {
		if got[k] <= got[k-1] {
			t.Fatalf("output pts not increasing after rewind at %d", k)
		}
	}
}

func TestSpeedGrid_MissingPTSFallsBackToNominalCadence(t *testing.T) {
	g := NewSpeedGrid(4, 15)
	var kept []int
	for i := 0; i < 40; i++ {
		if _, ok := g.Select(0, false); ok {
			kept = append(kept, i)
		}
	}
	for k, idx := range kept {
		if idx != k*4 {
			t.Fatalf("kept[%d]=%d, want %d", k, idx, k*4)
		}
	}
}
