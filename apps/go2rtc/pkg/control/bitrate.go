// Package control is go2rtc's port of the now-retired camd service's
// Go-layer control-plane decisions (apps/camd/internal/control -- camd
// itself is deleted, see git history; PLAN_CAMERA.md §6.2.3): when to
// actually push a new bitrate to the encoder, how to combine multiple
// viewers' congestion estimates into one target, and how to rate-limit
// PLI-triggered forced IDRs (PLAN_GO2RTC.md §4 WP4). None of this package
// touches cgo/libav or Pion directly -- it is pure decision logic over time
// and bps values, so it can be tested without a live camera, a live
// encoder, or a live WebRTC peer.
//
// This is also why the wiring that actually reaches a *webrtc.Conn or a
// core.BitrateSetter/KeyframeRequester does NOT live here: that needs
// internal/streams.Stream (consumers) and the concrete producer, and pkg/
// may not import internal/ -- see internal/nvenc/loop.go's own doc comment
// for where that lives instead.
package control

import "time"

// BitrateController decides when a new encoder bitrate target should
// actually be applied via media_set_bitrate.
//
// Why this exists at all (PLAN_CAMERA.md §6.2.3②, §2.7): reading nvenc.c
// shows nvenc_send_frame calls reconfig_encoder() every frame, and
// reconfig_encoder() calls nvEncReconfigureEncoder + sets
// resetEncoder=1/forceIDR=1 whenever avctx->bit_rate (or rc_max_rate/
// rc_buffer_size) changed since the last frame. So every bitrate change is
// also a forced keyframe. Applying every small GCC estimate wiggle directly
// (as agriculture's ffstreamer does: "if bps != last { set }", ~200ms poll)
// means an IDR roughly every 200ms -- the encoder becomes its own
// congestion source. A change is only applied when it clears BOTH:
//   - a >15% relative move from the currently-applied bitrate, AND
//   - at least 3s since the last applied change.
type BitrateController struct {
	minInterval      time.Duration
	minRelativeDelta float64

	current     int
	lastApplied time.Time
}

// NewBitrateController seeds the controller with the bitrate camd's
// media_open_with_options() call already applied at `openedAt` (§6.2.2's
// MediaOpenOptions.start_bitrate_bps) -- there is no separate "first call
// always applies" special case; the very first ShouldApply() is evaluated
// against this real baseline like any other.
func NewBitrateController(startBps int, openedAt time.Time) *BitrateController {
	return &BitrateController{
		minInterval:      3 * time.Second,
		minRelativeDelta: 0.15,
		current:          startBps,
		lastApplied:      openedAt,
	}
}

// ShouldApply reports whether newBps should be pushed to the encoder right
// now. It decides and commits atomically: when it returns true, newBps/now
// immediately become the new baseline for the next call, on the assumption
// that the caller is about to actually call media_set_bitrate(newBps) --
// there is no separate confirmation step, so callers must not call this
// speculatively without following through.
func (b *BitrateController) ShouldApply(now time.Time, newBps int) bool {
	if newBps <= 0 {
		return false
	}
	delta := float64(newBps-b.current) / float64(b.current)
	if delta < 0 {
		delta = -delta
	}
	if delta <= b.minRelativeDelta {
		return false
	}
	if now.Sub(b.lastApplied) < b.minInterval {
		return false
	}
	b.current = newBps
	b.lastApplied = now
	return true
}
