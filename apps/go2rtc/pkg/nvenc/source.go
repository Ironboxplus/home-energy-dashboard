// Package nvenc turns a pulled stream of encoded H.264 or H.265 access units
// into a core.Producer, the same shape pkg/mpegts already gives its own
// embedded H.264/H.265 elementary streams (PLAN_GO2RTC.md §4 WP3a: "go2rtc
// 已经有一个做同一件事的生产者", pkg/mpegts/producer.go is this package's
// template point for point).
//
// This package is the cgo-free half of WP3's split (WP3a). AUSource below is
// the seam: WP3b's internal/nvenc/media_cgo.go adapts
// apps/camd/internal/media.Media (the real NVENC/NVDEC pipeline, cgo-only,
// built on .88) into this interface; producer_test.go in this package
// exercises the exact same Producer code with a fake AUSource fed real H.265
// Annex-B bytes, so the RTP-shape logic gets full TDD on a machine with
// neither a cgo toolchain nor a GPU.
//
// Every "apps/camd/..." reference in this package's comments (below and in
// sibling files) is provenance for what was ported from where: camd was a
// standalone WHEP/NVENC service, retired and deleted from the repo
// (`git rm -r apps/camd`) once its functionality was folded into this fork
// -- see git history, not a path that still exists.
package nvenc

// Codec values AUSource.Codec may return. These are the normalized forms
// internal/nvenc/url.go produces from "#codec=" (which also accepts "hevc"
// as a spelling of h265) -- that file imports these constants rather than
// repeating the literals, so there is exactly one place where the spelling
// of "h265" is decided.
const (
	CodecH264 = "h264"
	CodecH265 = "h265"
)

// AUSource is what pkg/nvenc.Producer pulls from. Its methods mirror
// apps/camd/internal/media.Media's NextAU/SetBitrate/RequestIDR/GetStats
// verbatim in spirit (not GetSource, NoteAUCopy, or Close -- Producer has no
// use for those, and Close in particular is deliberately NOT part of this
// interface: core.Connection.Stop already closes c.Transport when it
// implements io.Closer, see Producer's Open, so a concrete AUSource that
// wants Stop() to release anything just implements io.Closer on the side --
// adding Close here would force it on the fake AUSource this package's own
// tests use for no benefit) so WP3b's adapter over that exact type is close
// to a rename, not a translation.
//
// Codec is the one addition with no NextAU-style counterpart, and it exists
// because of a shipped bug: probe() used to hardcode H.265 parsing, so an
// `nvenc:...#codec=h264` stream opened h264_nvenc on the C side and then
// hung in probe() forever looking for an H.265 SPS that a perfectly healthy
// H.264 bitstream will never contain. It surfaced as
// "timeout waiting for a parameter-set access unit" -- a symptom that points
// at the source being silent, which it was not.
type AUSource interface {
	// NextAU blocks until one encoded access unit is available or the
	// source is permanently done. ok=false with err=nil is the same
	// "nothing new yet, source still alive" signal as
	// apps/camd/internal/media.Media.NextAU's MEDIA_AGAIN -- see
	// apps/camd/cmd/camd/main.go's pumpAccessUnits doc comment for why the
	// correct caller behavior is to loop straight back into NextAU with no
	// sleep/backoff, not treat it as end of stream. A non-nil err is
	// terminal: the caller must stop calling NextAU on this source.
	NextAU() (au AccessUnit, ok bool, err error)

	// Codec reports which of CodecH264/CodecH265 the access units from
	// NextAU are encoded in. It is configuration, not something derived from
	// the bytes: the caller told the encoder which codec to use, so probe()
	// reads that decision back rather than sniffing NAL headers to re-derive
	// something already known. Any other return value makes Open fail
	// immediately with a codec error instead of waiting out ProbeTimeout --
	// see the interface's own doc comment for why "it timed out" is the
	// wrong symptom to show for this class of mistake.
	Codec() string

	// SetBitrate requests a runtime target bitrate change, in bits per
	// second. Same no-rate-limiting contract as
	// apps/camd/internal/media.Media.SetBitrate -- see core.BitrateSetter's
	// doc comment (pkg/core/core.go) for who is responsible for hysteresis.
	SetBitrate(bps int) error

	// RequestIDR asks for a keyframe on the next encoded access unit. Same
	// no-rate-limiting contract as apps/camd/internal/media.Media.RequestIDR
	// -- see core.KeyframeRequester's doc comment for who is responsible for
	// rate-limiting.
	RequestIDR() error

	// Stats reports point-in-time counters for observability
	// (FORK.md's "Planned, not yet done" P4). Deliberately much smaller than
	// apps/camd/internal/media.Stats: this seam only commits to what
	// pkg/nvenc itself might log or expose, not every counter the cgo ABI
	// happens to track -- WP3b's adapter is free to keep richer stats on its
	// own concrete type for callers that reach past this interface.
	Stats() Stats
}

// AccessUnit is one encoded access unit in Annex-B format (start-code
// delimited NAL units, exactly what annexb.EncodeToAVCC expects as input --
// see pkg/h264/annexb/annexb.go and pkg/mpegts/demuxer.go's PES.GetPacket
// for the existing user of that same conversion) plus its presentation
// timestamp.
//
// Mirrors apps/camd/internal/media.AccessUnit's Data/PTSMicros/Keyframe
// shape. Deliberately omits DurationUs: apps/camd's own consumer
// (cmd/camd/main.go's pumpAccessUnits) only uses it to feed
// TrackLocalStaticSample's pacing, and PLAN_GO2RTC.md WP3's own note is
// explicit that "camd 走的是 TrackLocalStaticSample + pion 自己 packetize,
// 这条路在这儿用不上" -- this package paces off PTS instead (ptsToRTP in
// producer.go), the same way pkg/mpegts's Producer does.
type AccessUnit struct {
	Data      []byte
	PTSMicros int64
	Keyframe  bool
}

// Stats is a minimal, read-only snapshot. See AUSource.Stats's doc comment
// for why this is intentionally smaller than
// apps/camd/internal/media.Stats.
//
// Every field carries an explicit snake_case json tag -- pkg/core.Connection
// (pkg/core/connection.go), which Producer.MarshalJSON embeds this
// alongside, already established that convention for everything
// /api/streams reports ("format_name", "bytes_recv", ...), and Stats first
// becomes part of that same JSON object via Producer.MarshalJSON, so its
// keys need to match rather than default to Go's bare PascalCase field
// names, which would look inconsistent (and break anything already scripted
// against the snake_case convention) sitting in the same "stats" object.
type Stats struct {
	AccessUnits uint64 `json:"access_units"`
	Bytes       uint64 `json:"bytes"`

	// ControlIDRRequests and ControlBitrateUpdates are how many times the
	// control loop (PLAN_GO2RTC.md WP4) actually reached the encoder -- not
	// how many times it tried. They are named to match, field for field,
	// the cgo-side Stats' own ControlIDRRequests/ControlBitrateUpdates
	// (internal/nvenc/media_cgo.go, itself mirroring media.h's
	// control_idr_requests/control_bitrate_updates) -- same reasoning as
	// AUSource's own doc comment on why RequestIDR/SetBitrate are named
	// identically to *Media's methods: a rename between layers is a place
	// for a mistake to hide (which counter is which) and there is nothing
	// to buy with introducing one here. They are the encoder's own
	// counters, incremented inside the C layer at the point the setting is
	// applied, so a non-zero reading is proof the whole chain is connected:
	// viewer PLI -> Conn.OnPLI -> IDRLimiter -> KeyframeRequester ->
	// encoder.
	//
	// These exist because without them the only evidence available at
	// deploy time is indirect -- "the viewer's picture came back after we
	// forced a PLI" -- and that specific inference is one this project has
	// already been burned by: FORK.md §2's measured table shows the picture
	// returning at t=7 because the CAMERA emitted its own scheduled IDR,
	// while every PLI was in fact being dropped unread. An indirect signal
	// that has a documented false-positive mode is not adequate as the sole
	// proof of a control path, so the counter is surfaced directly.
	ControlIDRRequests    uint64 `json:"control_idr_requests"`
	ControlBitrateUpdates uint64 `json:"control_bitrate_updates"`

	// InputPackets, DecodedFrames and DroppedPackets are the three counters
	// that make a frame loss ATTRIBUTABLE instead of merely visible.
	//
	// Added 2026-09-10 for PLAN_ENCODER_REBUILD.MD BUG-7. Production shows
	// sustained decoder errors ("Skipping invalid undecodable NALU", 167 of
	// them in one 20s three-tier test) and an encoded frame rate that swings
	// between 5 and 15 fps run to run. Two explanations fit that equally
	// well from outside:
	//
	//   a. the DECODER cannot decode what it is given -- joining the loopback
	//      mid-GOP, so every frame until the camera's next IDR references
	//      pictures we never received (BUG-2);
	//   b. we are not READING the socket fast enough -- media_next_au() does
	//      read/decode/scale/encode in one synchronous loop, so encode time
	//      is time not spent reading, the RTSP buffer overflows and packets
	//      are genuinely lost before the decoder ever sees them (BUG-7).
	//
	// The fix for (a) is upstream keyframe handling; the fix for (b) is
	// splitting the pull loop into reader and encoder halves. They are
	// completely different changes, and guessing which one to make is exactly
	// the kind of thing that produced today's other three bugs. These
	// counters distinguish them directly: under (a) input_packets keeps
	// climbing at the source's real rate while decoded_frames lags; under (b)
	// input_packets itself falls behind. dropped_packets is the C layer's own
	// count of packets it had to discard.
	//
	// They are read straight off the same MediaStats the other fields come
	// from -- no new C-side bookkeeping was invented for this, the counters
	// already existed and simply were not surfaced.
	InputPackets   uint64 `json:"input_packets"`
	DecodedFrames  uint64 `json:"decoded_frames"`
	DroppedPackets uint64 `json:"dropped_packets"`

	// RequestedBitrateBps is the most recent bps value handed to
	// SetBitrate, or 0 if SetBitrate has never been called. This is the
	// REQUESTED value, not a confirmed-applied one -- the underlying ABI
	// (apps/camd/internal/media/media.h's media_set_bitrate doc comment)
	// only guarantees it lands on "the next encoded frame", so there is an
	// inherent, unmeasured lag of at most one frame between this being set
	// and the encoder's own bitrate actually changing. Still directly
	// useful: placed next to the GCC estimate a viewer's own feedback
	// reports, it turns "why didn't it downgrade" from a debugging session
	// into one HTTP GET -- did the control loop even ask, and for what.
	RequestedBitrateBps int `json:"requested_bitrate_bps"`
}
