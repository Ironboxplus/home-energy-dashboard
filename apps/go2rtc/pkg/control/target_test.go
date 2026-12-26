package control

import "testing"

// PLAN_CAMERA.md §6.2.3③/§2.5: agriculture's ffstreamer/main.go:173 and
// whep/server.go:485 both use Store() on a single shared bandwidth-estimate
// pointer -- "last one connected wins". That is fine for the single-viewer
// case ffstreamer was actually built for, but is the wrong answer once a
// second viewer can be on a worse link: the plan is explicit that the
// target must be min(every connected viewer's own GCC estimate), clamped to
// [floor, ceiling], with ceiling doubling as the public-bandwidth hard cap
// (§7) -- so ceiling must win over floor if the two ever conflict.

func TestTargetBitrate_NoViewersReportsNotOK(t *testing.T) {
	_, ok := TargetBitrate(nil, 500_000, 12_000_000)
	if ok {
		t.Fatalf("no connected viewers means no target to compute -- caller must leave the encoder alone, not invent a value")
	}
}

func TestTargetBitrate_SingleViewerPassesThroughWithinRange(t *testing.T) {
	bps, ok := TargetBitrate([]int{4_000_000}, 500_000, 12_000_000)
	if !ok || bps != 4_000_000 {
		t.Fatalf("got (%d, %v), want (4000000, true)", bps, ok)
	}
}

func TestTargetBitrate_TakesMinimumAcrossViewers(t *testing.T) {
	// One viewer on a great link, one on a bad one: the weak one must win,
	// exactly the case agriculture's "last connected wins" gets wrong.
	bps, ok := TargetBitrate([]int{9_000_000, 1_500_000, 6_000_000}, 500_000, 12_000_000)
	if !ok || bps != 1_500_000 {
		t.Fatalf("got (%d, %v), want (1500000, true)", bps, ok)
	}
}

func TestTargetBitrate_ClampsBelowFloor(t *testing.T) {
	bps, ok := TargetBitrate([]int{100_000}, 500_000, 12_000_000)
	if !ok || bps != 500_000 {
		t.Fatalf("got (%d, %v), want floor 500000", bps, ok)
	}
}

func TestTargetBitrate_ClampsAboveCeiling(t *testing.T) {
	bps, ok := TargetBitrate([]int{50_000_000}, 500_000, 12_000_000)
	if !ok || bps != 12_000_000 {
		t.Fatalf("got (%d, %v), want ceiling 12000000", bps, ok)
	}
}

func TestTargetBitrate_MisconfiguredFloorAboveCeiling_CeilingWins(t *testing.T) {
	// Ceiling is also the public-bandwidth hard cap (§7): if floor and
	// ceiling are ever misconfigured so floor > ceiling, the safety role
	// must win, not the quality floor.
	bps, ok := TargetBitrate([]int{4_000_000}, 9_000_000, 2_000_000)
	if !ok || bps != 2_000_000 {
		t.Fatalf("got (%d, %v), want ceiling 2000000 to win over floor", bps, ok)
	}
}
