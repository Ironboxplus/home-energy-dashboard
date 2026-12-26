package control

import (
	"testing"
	"time"
)

// PLAN_CAMERA.md §6.2.3②: NVENC's own reconfig_encoder() forces
// resetEncoder=1 + forceIDR=1 on every bit_rate change (confirmed by reading
// nvenc.c, §2.7) -- applying every small GCC estimate wiggle directly turns
// the encoder itself into an involuntary keyframe generator. Only apply a
// change that is both a >15% relative move from the currently-applied value
// AND at least 3s after the last applied change.

func TestBitrateController_FirstEvaluationUsesStartAsBaseline(t *testing.T) {
	opened := time.Date(2026, 9, 8, 12, 0, 0, 0, time.UTC)
	b := NewBitrateController(2_000_000, opened)

	// 5% above the start bitrate, evaluated 10s after open: relative move is
	// too small, must not apply even though plenty of time has passed.
	if b.ShouldApply(opened.Add(10*time.Second), 2_100_000) {
		t.Fatalf("must not apply a 5%% move -- below the 15%% deadband")
	}
}

func TestBitrateController_RejectsBelowThresholdEvenAfterLongDelay(t *testing.T) {
	opened := time.Date(2026, 9, 8, 12, 0, 0, 0, time.UTC)
	b := NewBitrateController(2_000_000, opened)

	if b.ShouldApply(opened.Add(time.Hour), 2_200_000) { // +10%
		t.Fatalf("10%% move must not apply regardless of elapsed time -- both conditions are required")
	}
}

func TestBitrateController_RejectsAboveThresholdBeforeMinInterval(t *testing.T) {
	opened := time.Date(2026, 9, 8, 12, 0, 0, 0, time.UTC)
	b := NewBitrateController(2_000_000, opened)

	// +50% relative move clears the 15% bar, but only 1s has passed.
	if b.ShouldApply(opened.Add(time.Second), 3_000_000) {
		t.Fatalf("large move must still wait out the 3s minimum interval")
	}
}

func TestBitrateController_AppliesWhenBothConditionsMet(t *testing.T) {
	opened := time.Date(2026, 9, 8, 12, 0, 0, 0, time.UTC)
	b := NewBitrateController(2_000_000, opened)

	applyAt := opened.Add(3 * time.Second)
	if !b.ShouldApply(applyAt, 3_000_000) { // +50%, exactly 3s
		t.Fatalf("50%% move at exactly the 3s mark must apply")
	}
}

func TestBitrateController_CommitsAppliedValueAsNewBaseline(t *testing.T) {
	opened := time.Date(2026, 9, 8, 12, 0, 0, 0, time.UTC)
	b := NewBitrateController(2_000_000, opened)

	firstApply := opened.Add(5 * time.Second)
	if !b.ShouldApply(firstApply, 3_000_000) {
		t.Fatalf("setup: expected the first +50%% move to apply")
	}

	// Immediately after, a further move relative to the OLD baseline
	// (2,000,000) would be large enough, but relative to the newly-applied
	// baseline (3,000,000) it is not -- and not enough time has passed
	// either. Both must be evaluated against the just-applied value/time,
	// not the original open-time baseline.
	if b.ShouldApply(firstApply.Add(time.Second), 3_100_000) {
		t.Fatalf("must evaluate against the just-applied baseline, not the original start value")
	}
}

// Every test above only ever moves the target UP -- none exercises
// ShouldApply's abs-value branch (delta < 0 -> delta = -delta), so a
// shrinking target (a real GCC estimate drop under congestion, not just
// growth) is untested by camd's own original suite. Add it here: a large
// DECREASE must apply exactly like a large increase once both conditions
// clear, proving the relative-move check is symmetric, not "only larger
// than current counts".
func TestBitrateController_AppliesOnLargeDecrease(t *testing.T) {
	opened := time.Date(2026, 9, 8, 12, 0, 0, 0, time.UTC)
	b := NewBitrateController(4_000_000, opened)

	applyAt := opened.Add(3 * time.Second)
	if !b.ShouldApply(applyAt, 2_000_000) { // -50%, exactly 3s
		t.Fatalf("a -50%% move at exactly the 3s mark must apply just like a +50%% move does")
	}
}

func TestBitrateController_RejectsNonPositiveTarget(t *testing.T) {
	opened := time.Date(2026, 9, 8, 12, 0, 0, 0, time.UTC)
	b := NewBitrateController(2_000_000, opened)

	if b.ShouldApply(opened.Add(time.Hour), 0) {
		t.Fatalf("a zero/negative bitrate target must never be applied")
	}
	if b.ShouldApply(opened.Add(time.Hour), -1) {
		t.Fatalf("a zero/negative bitrate target must never be applied")
	}
}
