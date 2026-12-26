package control

// TargetBitrate combines every connected viewer's own GCC bandwidth
// estimate into one encoder setpoint: min(estimates), clamped to
// [floorBps, ceilingBps].
//
// Why min and not "last one connected" (PLAN_CAMERA.md §6.2.3③, §2.5):
// agriculture's ffstreamer/main.go:173 and whep/server.go:485 both just
// Store() the latest viewer's estimate over a single shared pointer --
// correct for the single-viewer case that code was actually built for, but
// wrong once a second viewer can be on a worse link: it would starve the
// weak viewer to feed the strong one's higher rate. Taking the minimum
// means every viewer gets a stream their own link can sustain. go2rtc's
// own WP4 wiring (internal/nvenc/loop.go) applies the identical reasoning
// across *webrtc.Conn viewers instead of camd's whep.session set.
//
// ok is false when estimates is empty (no viewer connected yet). There is
// nothing to target in that case, and the caller should leave the
// encoder's current bitrate alone for this poll tick rather than invent
// one -- this mirrors ffstreamer's own pump loop, which skips its bitrate
// poll entirely while st.viewers.Load() == 0.
//
// Clamping applies floorBps first and ceilingBps second, so a misconfigured
// floorBps > ceilingBps resolves to ceilingBps: ceilingBps also doubles as
// the public-bandwidth hard cap (PLAN_CAMERA.md §7), and that safety role
// must win over the quality floor if the two are ever set inconsistently.
func TargetBitrate(estimates []int, floorBps, ceilingBps int) (bps int, ok bool) {
	if len(estimates) == 0 {
		return 0, false
	}
	v := estimates[0]
	for _, e := range estimates[1:] {
		if e < v {
			v = e
		}
	}
	if v < floorBps {
		v = floorBps
	}
	if v > ceilingBps {
		v = ceilingBps
	}
	return v, true
}
