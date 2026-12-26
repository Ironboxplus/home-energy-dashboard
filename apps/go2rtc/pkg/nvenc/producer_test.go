package nvenc

// producer_test.go is WP3a's own test file (PLAN_GO2RTC.md §4 WP3a).
//
// testdata/sample.h265 and testdata/sample.h264 are REAL libx265/libx264
// Annex-B elementary streams (5 frames, 160x120, one IDR followed by four
// P-frames), generated with:
//
//	ffmpeg -f lavfi -i testsrc=size=160x120:rate=5 -t 1 \
//	  -c:v libx265 -x265-params "aud=1:keyint=5" -pix_fmt yuv420p \
//	  -f hevc testdata/sample.h265
//	ffmpeg -f lavfi -i testsrc=size=160x120:rate=5 -t 1 \
//	  -c:v libx264 -x264-params "aud=1:keyint=5:scenecut=0" -pix_fmt yuv420p \
//	  -f h264 testdata/sample.h264
//
// `aud=1` makes the encoder emit an access unit delimiter before every frame,
// so splitAnnexBAUs below can find frame boundaries unambiguously -- see that
// function's own doc comment for why it does NOT end up reusing
// annexb.IndexFrame (pkg/magic/bitstream/producer.go's existing helper for
// this same problem) despite trying that first. Nothing in this file is a
// mock in the "asserts calls happened" sense: fakeAUSource only replays those real
// bytes one access unit at a time, and every packet Producer emits is
// checked against what this package's own h264/h265 helpers independently
// say it should be -- see loadSampleAUs's use of h265.IsKeyframe to label
// each fixture AU, not a hardcoded assumption about which index is the IDR.
//
// The H.264 fixture was added on 2026-09-10, after `#codec=h264` shipped
// broken: probe() hardcoded H.265 parsing, and the entire test suite was
// H.265-only, so nothing here disagreed. Coverage that only ever exercises
// the default branch of a two-branch decision is why "all tests pass" and
// "production produces zero bytes" were both true at the same time.
//
// Tests are grouped into two sections below:
//   - "black box": only Open/GetTrack/Start/RequestIDR/SetBitrate/Stop (the
//     actual core.Producer-facing surface), including the full
//     RTPPay -> RTPDepay round trip PLAN_GO2RTC.md WP3a names as the
//     judgment call ("产出的 RTP 包能被 go2rtc 自己的 h265.RTPDepay 还原回
//     同样的 AVCC 字节").
//   - "white/grey box": exercises probe()'s parameter-set-skip loop, the
//     pending-AU replay, and ptsToRTP's arithmetic directly, with knowledge
//     of Producer's unexported fields.

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/h264"
	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/AlexxIT/go2rtc/pkg/h265"
	"github.com/pion/rtp"
	"github.com/stretchr/testify/require"
)

// --- fixture ----------------------------------------------------------

// loadSampleAUs reads testdata/sample.h265 and splits it into the
// AccessUnits a real AUSource would hand Producer one at a time.
func loadSampleAUs(t *testing.T) []AccessUnit {
	t.Helper()

	raw, err := os.ReadFile(filepath.Join("testdata", "sample.h265"))
	require.NoError(t, err, "run this package's generation command in the doc comment above if testdata/sample.h265 is missing")

	chunks := splitAnnexBAUs(raw)
	require.GreaterOrEqual(t, len(chunks), 2, "fixture should decode into at least 2 access units (1 IDR + >=1 P-frame)")

	// 5 fps source (see the ffmpeg command above) -> 200ms per frame.
	const frameDurationMicros = 200_000

	aus := make([]AccessUnit, len(chunks))
	for i, chunk := range chunks {
		aus[i] = AccessUnit{
			Data:      chunk,
			PTSMicros: int64(i) * frameDurationMicros,
			Keyframe:  h265.IsKeyframe(annexb.EncodeToAVCC(chunk)),
		}
	}
	require.True(t, aus[0].Keyframe, "fixture's first access unit must be the IDR -- probe() needs its parameter sets")
	for i := 1; i < len(aus); i++ {
		require.False(t, aus[i].Keyframe, "fixture access unit %d unexpectedly looks like a keyframe -- regenerate testdata/sample.h265", i)
	}
	return aus
}

// loadSampleH264AUs is loadSampleAUs's H.264 counterpart. Deliberately a
// separate function rather than a parameterized one: the two differ in the
// AUD NAL type AND in which package's IsKeyframe labels the frames, and
// folding both into one function with two if-branches would be the same
// shape as the bug this fixture exists to catch.
func loadSampleH264AUs(t *testing.T) []AccessUnit {
	t.Helper()

	raw, err := os.ReadFile(filepath.Join("testdata", "sample.h264"))
	require.NoError(t, err, "run this package's generation command in the doc comment above if testdata/sample.h264 is missing")

	chunks := splitAnnexBH264AUs(raw)
	require.GreaterOrEqual(t, len(chunks), 2, "fixture should decode into at least 2 access units (1 IDR + >=1 P-frame)")

	const frameDurationMicros = 200_000

	aus := make([]AccessUnit, len(chunks))
	for i, chunk := range chunks {
		aus[i] = AccessUnit{
			Data:      chunk,
			PTSMicros: int64(i) * frameDurationMicros,
			Keyframe:  h264.IsKeyframe(annexb.EncodeToAVCC(chunk)),
		}
	}
	require.True(t, aus[0].Keyframe, "fixture's first access unit must be the IDR -- probe() needs its parameter sets")
	for i := 1; i < len(aus); i++ {
		require.False(t, aus[i].Keyframe, "fixture access unit %d unexpectedly looks like a keyframe -- regenerate testdata/sample.h264", i)
	}
	return aus
}

// splitAnnexBH264AUs is splitAnnexBAUs for H.264: same scan, but the access
// unit delimiter is NAL type 9 and the type lives in the low 5 bits of a
// one-byte NAL header (H.265 uses a two-byte header with the type in bits
// 1-6, which is exactly why the H.265 splitter cannot be pointed at an H.264
// stream and vice versa).
func splitAnnexBH264AUs(raw []byte) [][]byte {
	const h264TypeAUD = 9

	var starts []int
	pos := 0
	for {
		idx := bytes.Index(raw[pos:], []byte{0, 0, 1})
		if idx < 0 {
			break
		}
		idx += pos

		nalStart := idx + 3
		if nalStart >= len(raw) {
			break
		}

		if h264Type := raw[nalStart] & 0x1F; h264Type == h264TypeAUD {
			start := idx
			if idx > 0 && raw[idx-1] == 0 {
				start = idx - 1 // this was actually the 4-byte start code
			}
			starts = append(starts, start)
		}

		pos = nalStart
	}

	chunks := make([][]byte, len(starts))
	for i, start := range starts {
		end := len(raw)
		if i+1 < len(starts) {
			end = starts[i+1]
		}
		chunks[i] = raw[start:end]
	}
	return chunks
}

// splitAnnexBAUs slices a raw Annex-B elementary stream into per-frame
// access units by finding every access unit delimiter (H.265 NAL type 35).
// testdata/sample.h265 was generated with `-x265-params aud=1` specifically
// so this boundary is unambiguous.
//
// This does NOT reuse annexb.IndexFrame, despite that being
// pkg/magic/bitstream/producer.go's existing helper for the exact same
// "find frame boundaries in raw Annex-B" problem, and despite
// PLAN_GO2RTC.md §5.3's "照抄...不要重新发明" -- reuse was tried first, and
// doesn't work here: IndexFrame's own scan (pkg/h264/annexb/annexb.go)
// calls bytes.Index looking ONLY for the 4-byte "\x00\x00\x00\x01" start
// code, but real encoders mix 3-byte and 4-byte start codes within one
// access unit -- x265 included, and annexb.EncodeToAVCC's OWN doc comment
// says as much ("000001 IFrame", a bare 3-byte code). Every P-slice NAL in
// this fixture is 3-byte-prefixed (confirmed by direct inspection), so
// IndexFrame(raw) returns -1 immediately and the whole file comes back as
// one undifferentiated chunk -- a real gap in that helper, worth flagging
// (this WP3a submission's report does), not something to paper over by
// regenerating a fixture that happens to dodge it. What IS reused here is
// annexb's own two-start-code-length scanning shape (see
// annexb.EncodeToAVCC), just applied to find AUD NALs specifically instead
// of converting to AVCC.
func splitAnnexBAUs(raw []byte) [][]byte {
	const h265TypeAUD = 35

	var starts []int
	pos := 0
	for {
		idx := bytes.Index(raw[pos:], []byte{0, 0, 1})
		if idx < 0 {
			break
		}
		idx += pos

		nalStart := idx + 3
		if nalStart >= len(raw) {
			break
		}

		if h265Type := (raw[nalStart] >> 1) & 0x3F; h265Type == h265TypeAUD {
			start := idx
			if idx > 0 && raw[idx-1] == 0 {
				start = idx - 1 // this was actually the 4-byte start code
			}
			starts = append(starts, start)
		}

		pos = nalStart
	}

	chunks := make([][]byte, len(starts))
	for i, start := range starts {
		end := len(raw)
		if i+1 < len(starts) {
			end = starts[i+1]
		}
		chunks[i] = raw[start:end]
	}
	return chunks
}

// --- fakeAUSource -------------------------------------------------------

var errSourceExhausted = errors.New("fakeAUSource: exhausted")

// fakeAUSource replays a fixed list of AccessUnits, optionally answering
// ok=false ("MEDIA_AGAIN", see AUSource.NextAU's doc comment) a configurable
// number of times first. It is not a mock: it never asserts on how it was
// called, only replays real bytes and counts what happened for the tests
// that care (idrCalls/bitrates/closed).
type fakeAUSource struct {
	mu    sync.Mutex
	aus   []AccessUnit
	pos   int
	again int // remaining "not ok yet" answers before real AUs start

	// codec is what Codec() reports. Empty means CodecH265, which is what
	// the default fixture (testdata/sample.h265) actually is -- the H.264
	// tests set this explicitly alongside loadSampleH264AUs, so a source can
	// never silently claim a codec its bytes are not.
	codec string

	closed   bool
	idrCalls int
	bitrates []int

	// inputPackets/decodedFrames/droppedPackets stand in for the three C-side
	// counters the real adapter carries through (media.c increments them at
	// media_next_au's read/decode/drop sites). Unlike the fields above there
	// is nothing on this fake that would naturally produce them, so tests set
	// them directly -- the thing under test here is that Stats/MarshalJSON
	// carry them out to the wire with the right key spelling, not how the C
	// layer arrives at the numbers.
	inputPackets   uint64
	decodedFrames  uint64
	droppedPackets uint64
}

func (f *fakeAUSource) NextAU() (AccessUnit, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()

	if f.again > 0 {
		f.again--
		return AccessUnit{}, false, nil
	}
	if f.pos >= len(f.aus) {
		return AccessUnit{}, false, errSourceExhausted
	}

	au := f.aus[f.pos]
	f.pos++
	return au, true, nil
}

func (f *fakeAUSource) Codec() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.codec == "" {
		return CodecH265
	}
	return f.codec
}

func (f *fakeAUSource) SetBitrate(bps int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.bitrates = append(f.bitrates, bps)
	return nil
}

func (f *fakeAUSource) RequestIDR() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.idrCalls++
	return nil
}

// Stats mirrors the real adapter's semantics (internal/nvenc/media_cgo.go's
// mediaAUSource.Stats), not just AccessUnits, so
// TestProducer_MarshalJSON_IncludesSourceStats below is exercising the same
// shape Producer.MarshalJSON will see in production: idrCalls/bitrates are
// exactly what RequestIDR/SetBitrate above already record, so nothing new
// needs mocking here to also report them as counters.
func (f *fakeAUSource) Stats() Stats {
	f.mu.Lock()
	defer f.mu.Unlock()
	s := Stats{
		AccessUnits:           uint64(f.pos),
		ControlIDRRequests:    uint64(f.idrCalls),
		ControlBitrateUpdates: uint64(len(f.bitrates)),
		InputPackets:          f.inputPackets,
		DecodedFrames:         f.decodedFrames,
		DroppedPackets:        f.droppedPackets,
	}
	if n := len(f.bitrates); n > 0 {
		s.RequestedBitrateBps = f.bitrates[n-1]
	}
	return s
}

// Close is NOT part of AUSource (see that interface's doc comment) --
// implementing it anyway on this concrete type is what
// TestProducer_Stop_ClosesSourceWhenAUSourceImplementsCloser exercises.
func (f *fakeAUSource) Close() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closed = true
	return nil
}

// neverReadySource always answers "not ok yet" and never terminates, for
// TestOpen_TimesOutWaitingForParameterSet below.
type neverReadySource struct{}

func (neverReadySource) NextAU() (AccessUnit, bool, error) { return AccessUnit{}, false, nil }
func (neverReadySource) Codec() string                     { return CodecH265 }
func (neverReadySource) SetBitrate(int) error              { return nil }
func (neverReadySource) RequestIDR() error                 { return nil }
func (neverReadySource) Stats() Stats                      { return Stats{} }

// erroringSource fails on the very first call, for
// TestOpen_PropagatesSourceErrorFromProbe below.
type erroringSource struct{}

var errBoom = errors.New("erroringSource: boom")

func (erroringSource) NextAU() (AccessUnit, bool, error) { return AccessUnit{}, false, errBoom }
func (erroringSource) Codec() string                     { return CodecH265 }
func (erroringSource) SetBitrate(int) error              { return nil }
func (erroringSource) RequestIDR() error                 { return nil }
func (erroringSource) Stats() Stats                      { return Stats{} }

// wrongCodecSource claims a codec pkg/nvenc does not support, for
// TestOpen_RejectsUnknownCodecImmediately below. NextAU is never expected to
// be called -- probe() must reject before it pulls anything.
type wrongCodecSource struct{ pulled int }

func (s *wrongCodecSource) NextAU() (AccessUnit, bool, error) {
	s.pulled++
	return AccessUnit{}, false, nil
}
func (s *wrongCodecSource) Codec() string        { return "av1" }
func (s *wrongCodecSource) SetBitrate(int) error { return nil }
func (s *wrongCodecSource) RequestIDR() error    { return nil }
func (s *wrongCodecSource) Stats() Stats         { return Stats{} }

// flakySource answers "not ok yet" exactly once, right before the AU at
// index flakeAt, then resumes replaying real AUs. Unlike fakeAUSource's own
// `again` field (which only fires before the very first AU, i.e. only
// inside probe()'s loop), flakeAt can target an AU pulled from Start()'s own
// loop -- see TestProducer_Start_KeepsPullingOnNotOK_DoesNotTreatAsEOF,
// which is the Start()-side counterpart of TestProbe_KeepsPullingOnNotOK.
type flakySource struct {
	mu      sync.Mutex
	aus     []AccessUnit
	pos     int
	flakeAt int
	flaked  bool
}

func (f *flakySource) NextAU() (AccessUnit, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()

	if f.pos == f.flakeAt && !f.flaked {
		f.flaked = true
		return AccessUnit{}, false, nil
	}
	if f.pos >= len(f.aus) {
		return AccessUnit{}, false, errSourceExhausted
	}

	au := f.aus[f.pos]
	f.pos++
	return au, true, nil
}

func (f *flakySource) Codec() string        { return CodecH265 }
func (f *flakySource) SetBitrate(int) error { return nil }
func (f *flakySource) RequestIDR() error    { return nil }
func (f *flakySource) Stats() Stats         { return Stats{} }

// captureReceiver wires a real core.Receiver up to a channel, the same way
// any real consumer (streams.Producer/streams.Stream) receives packets from
// a core.Producer, without pulling in a full consumer implementation.
func captureReceiver(t *testing.T, prod *Producer) (*core.Receiver, <-chan *rtp.Packet) {
	t.Helper()

	require.Len(t, prod.Medias, 1)
	media := prod.Medias[0]
	require.Len(t, media.Codecs, 1)

	receiver, err := prod.GetTrack(media, media.Codecs[0])
	require.NoError(t, err)

	ch := make(chan *rtp.Packet, 64)
	receiver.AppendChild(&core.Node{
		Input: func(packet *core.Packet) { ch <- packet },
	})

	return receiver, ch
}

// ========================================================================
// black box -- only Open/GetTrack/Start/RequestIDR/SetBitrate/Stop
// ========================================================================

func TestProducer_Open_BuildsH265CodecWithParameterSetFmtp(t *testing.T) {
	src := &fakeAUSource{aus: loadSampleAUs(t)}

	prod, err := Open(src)
	require.NoError(t, err)

	require.Len(t, prod.Medias, 1)
	media := prod.Medias[0]
	require.Equal(t, core.KindVideo, media.Kind)
	require.Equal(t, core.DirectionRecvonly, media.Direction)
	require.Len(t, media.Codecs, 1)

	codec := media.Codecs[0]
	require.Equal(t, core.CodecH265, codec.Name)
	require.Equal(t, core.PayloadTypeRAW, codec.PayloadType)
	require.Contains(t, codec.FmtpLine, "sprop-vps=")
	require.Contains(t, codec.FmtpLine, "sprop-sps=")
	require.Contains(t, codec.FmtpLine, "sprop-pps=")
}

// TestProducer_Open_BuildsH264CodecWithParameterSetFmtp is the direct
// regression test for the shipped bug described in this file's doc comment:
// before AUSource.Codec existed, this exact input made Open block for the
// whole of core.ProbeTimeout and then fail with "timeout waiting for a
// parameter-set access unit" -- on a source that had handed it a perfectly
// good IDR with SPS and PPS on the very first pull.
func TestProducer_Open_BuildsH264CodecWithParameterSetFmtp(t *testing.T) {
	src := &fakeAUSource{aus: loadSampleH264AUs(t), codec: CodecH264}

	prod, err := Open(src)
	require.NoError(t, err)

	require.Len(t, prod.Medias, 1)
	media := prod.Medias[0]
	require.Equal(t, core.KindVideo, media.Kind)
	require.Equal(t, core.DirectionRecvonly, media.Direction)
	require.Len(t, media.Codecs, 1)

	codec := media.Codecs[0]
	require.Equal(t, core.CodecH264, codec.Name)
	require.Equal(t, core.PayloadTypeRAW, codec.PayloadType)
	require.Contains(t, codec.FmtpLine, "packetization-mode=1")
	require.Contains(t, codec.FmtpLine, "profile-level-id=")
	require.Contains(t, codec.FmtpLine, "sprop-parameter-sets=")

	// Not just "the fmtp mentions parameter sets" -- pkg/h264's own parser
	// has to get both of them back out, which is what a real WebRTC consumer
	// building an answer SDP will do with this line.
	sps, pps := h264.GetParameterSet(codec.FmtpLine)
	require.NotEmpty(t, sps, "fmtp carries no recoverable SPS")
	require.NotEmpty(t, pps, "fmtp carries no recoverable PPS")
}

// TestProducer_Start_H264_DeliversEveryAccessUnitAsAVCC is the H.264 half of
// the packet-flow coverage the H.265 tests below already have: every fixture
// AU must arrive, in order, as AVCC, with keyframe-ness that pkg/h264 agrees
// with independently of the fixture's own label.
func TestProducer_Start_H264_DeliversEveryAccessUnitAsAVCC(t *testing.T) {
	aus := loadSampleH264AUs(t)
	src := &fakeAUSource{aus: aus, codec: CodecH264}

	prod, err := Open(src)
	require.NoError(t, err)

	_, ch := captureReceiver(t, prod)

	done := make(chan error, 1)
	go func() { done <- prod.Start() }()

	for i := range aus {
		select {
		case pkt := <-ch:
			require.Equal(t, annexb.EncodeToAVCC(aus[i].Data), pkt.Payload,
				"access unit %d did not arrive as the AVCC of the fixture's own bytes", i)
			require.Equal(t, aus[i].Keyframe, h264.IsKeyframe(pkt.Payload),
				"access unit %d: h264.IsKeyframe on Producer's own AVCC output disagrees with the fixture's independently-computed flag", i)
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for access unit %d", i)
		}
	}

	require.ErrorIs(t, <-done, errSourceExhausted)
}

// TestOpen_RejectsUnknownCodecImmediately pins the "fail fast, and say the
// real reason" half of the same fix. A codec probe() cannot parse must not
// look like a source that went quiet: that misdirection is exactly what cost
// a debugging session when h264 was silently parsed as h265.
func TestOpen_RejectsUnknownCodecImmediately(t *testing.T) {
	src := &wrongCodecSource{}

	start := time.Now()
	_, err := Open(src)

	require.Error(t, err)
	require.Contains(t, err.Error(), "av1", "the error must name the codec that was actually reported")
	require.NotContains(t, err.Error(), "timeout", "an unsupported codec is not a timeout, and reporting it as one sends the reader to the wrong layer")
	require.Less(t, time.Since(start), ProbeTimeout/2, "Open must reject before waiting out ProbeTimeout")
	require.Zero(t, src.pulled, "probe() must reject the codec before pulling any access unit")
}

func TestProducer_Start_RoundTripsThroughRTPPayAndDepay(t *testing.T) {
	aus := loadSampleAUs(t)
	src := &fakeAUSource{aus: aus}

	prod, err := Open(src)
	require.NoError(t, err)

	codec := prod.Medias[0].Codecs[0]
	_, packets := captureReceiver(t, prod)

	startErr := make(chan error, 1)
	go func() { startErr <- prod.Start() }()

	t.Cleanup(func() { _ = prod.Stop() })

	var captured []*rtp.Packet
	for len(captured) < len(aus) {
		select {
		case p := <-packets:
			captured = append(captured, p)
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for packet %d/%d", len(captured)+1, len(aus))
		}
	}

	select {
	case err := <-startErr:
		require.ErrorIs(t, err, errSourceExhausted)
	case <-time.After(5 * time.Second):
		t.Fatal("Start did not return after the fake source was exhausted")
	}

	require.Len(t, captured, len(aus))

	// Round-trip every captured AVCC/RAW packet through this package's own
	// real h265.Payloader -> h265.RTPDepay, exactly as a real WHEP consumer
	// would -- this is the "produced RTP packets can be reassembled back
	// into the same AVCC bytes" judgment call PLAN_GO2RTC.md WP3a names
	// explicitly.
	//
	// This does NOT call the higher-level h265.RTPPay convenience function,
	// and that is itself a finding worth recording: RTPPay hardcodes
	// &Payloader{} (SkipAggregation: false), so any access unit with 2+
	// small NAL units -- e.g. this fixture's own IDR access unit,
	// VPS+SPS+PPS+SEI+slice -- gets an RFC 7798 aggregation packet
	// (nuType 48). h265.RTPDepay's non-FU branch has no case for that
	// type; it silently treats the whole aggregation payload as if it were
	// one opaque NAL unit, corrupting the reconstruction (confirmed by
	// direct reproduction: RTPPay+RTPDepay round-tripped this fixture's own
	// AU 0 as [48 39 20] instead of the real [32 33 34 39 20], i.e. VPS/
	// SPS/PPS silently fused into one bogus type-48 "NALU" and the real
	// parameter sets gone). That is a pre-existing bug in pkg/h265/rtp.go
	// (shared code, out of WP3a's declared file list -- PLAN_GO2RTC.md
	// §5.1's "新增文件优于改动既有文件" and this package's own file table
	// both argue against fixing it here) -- see this WP3a submission's
	// report for the recommendation to track it the way WP1 tracked its own
	// pkg/core finding (WP5-A). Using &h265.Payloader{SkipAggregation: true}
	// directly -- the exact same exported type RTPPay itself calls
	// Payload() on, just configured not to trip the depay gap -- still
	// exercises 100% real go2rtc H.265 RTP code end to end; only the
	// convenience wrapper is bypassed.
	payloader := &h265.Payloader{SkipAggregation: true}
	sequencer := rtp.NewRandomSequencer()

	var reconstructed [][]byte
	depay := h265.RTPDepay(codec, func(p *core.Packet) {
		reconstructed = append(reconstructed, append([]byte(nil), p.Payload...))
	})

	for i, pkt := range captured {
		expected := annexb.EncodeToAVCC(aus[i].Data)
		require.True(t, bytes.Equal(pkt.Payload, expected), "packet %d: Producer's own AVCC output does not match annexb.EncodeToAVCC(source AU)", i)

		payloads := payloader.Payload(1200-12, pkt.Payload)
		last := len(payloads) - 1
		for j, payload := range payloads {
			depay(&rtp.Packet{
				Header: rtp.Header{
					Version:        2,
					Marker:         j == last,
					SequenceNumber: sequencer.NextSequenceNumber(),
				},
				Payload: payload,
			})
		}
	}

	require.Len(t, reconstructed, len(aus), "RTPDepay should reassemble exactly one AVCC access unit per packet Producer emitted")
	for i := range aus {
		expected := annexb.EncodeToAVCC(aus[i].Data)
		require.True(t, bytes.Equal(reconstructed[i], expected), "access unit %d: RTPDepay reconstruction does not match the original AVCC bytes -- see FORK.md discipline on this being a silent-corruption bug, not cosmetic", i)
	}
}

func TestProducer_Start_TimestampsConvertMicrosecondPTSTo90kHz(t *testing.T) {
	aus := loadSampleAUs(t)
	src := &fakeAUSource{aus: aus}

	prod, err := Open(src)
	require.NoError(t, err)

	_, packets := captureReceiver(t, prod)
	go func() { _ = prod.Start() }()
	t.Cleanup(func() { _ = prod.Stop() })

	for i := range aus {
		var pkt *rtp.Packet
		select {
		case pkt = <-packets:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for packet %d", i)
		}

		// Reference formula computed independently of ptsToRTP's own
		// implementation: PTS microseconds -> 90kHz RTP clock, the
		// contract AccessUnit.PTSMicros and RFC 7798's fixed H.265 clock
		// rate together define.
		want := uint32(aus[i].PTSMicros * 90000 / 1_000_000)
		require.Equal(t, want, pkt.Timestamp, "access unit %d timestamp", i)
	}
}

func TestProducer_Start_KeyframeFlagMatchesRealNALScan(t *testing.T) {
	aus := loadSampleAUs(t)
	src := &fakeAUSource{aus: aus}

	prod, err := Open(src)
	require.NoError(t, err)

	_, packets := captureReceiver(t, prod)
	go func() { _ = prod.Start() }()
	t.Cleanup(func() { _ = prod.Stop() })

	for i := range aus {
		var pkt *rtp.Packet
		select {
		case pkt = <-packets:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for packet %d", i)
		}

		require.Equal(t, aus[i].Keyframe, h265.IsKeyframe(pkt.Payload), "access unit %d: h265.IsKeyframe on Producer's own AVCC output disagrees with the fixture's independently-computed flag", i)
	}
}

func TestProducer_RequestIDRAndSetBitrate_ForwardToSource(t *testing.T) {
	src := &fakeAUSource{aus: loadSampleAUs(t)}

	prod, err := Open(src)
	require.NoError(t, err)

	// core.Producer is what streams hands around; WP4's not-yet-built IDR
	// limiter and bitrate controller reach Producer exactly this way (type
	// assertion, per core.KeyframeRequester/BitrateSetter's own doc
	// comments), so assert the type assertions succeed, not just that the
	// concrete methods exist.
	var asProducer core.Producer = prod

	kr, ok := asProducer.(core.KeyframeRequester)
	require.True(t, ok)
	require.NoError(t, kr.RequestIDR())

	bs, ok := asProducer.(core.BitrateSetter)
	require.True(t, ok)
	require.NoError(t, bs.SetBitrate(2_500_000))

	src.mu.Lock()
	defer src.mu.Unlock()
	require.Equal(t, 1, src.idrCalls)
	require.Equal(t, []int{2_500_000}, src.bitrates)
}

// TestProducer_MarshalJSON_IncludesSourceStats is the "prove it with a real
// test, not by reasoning about it" step PLAN_GO2RTC.md's observability
// follow-up asked for: before Producer.MarshalJSON existed, json.Marshal on
// a *Producer fell back to encoding/json's default reflection over the
// embedded core.Connection (a real, valid encode -- it just had no "stats"
// key and so could never have satisfied the assertions below; confirmed by
// actually deleting the method and watching this test fail, not by
// reasoning about it). Also asserts on the raw JSON bytes, not just a typed
// unmarshal, so a wrong/missing json tag on Stats' own fields would be
// caught here too -- see that struct's doc comment in source.go.
func TestProducer_MarshalJSON_IncludesSourceStats(t *testing.T) {
	src := &fakeAUSource{
		aus: loadSampleAUs(t),
		// Three deliberately different values. Equal ones would let a
		// copy-paste swap between the fields (input<->decoded) pass, and
		// telling those two apart is the entire reason the counters are
		// being surfaced -- see Stats' own doc comment.
		inputPackets:   9001,
		decodedFrames:  7002,
		droppedPackets: 43,
	}

	prod, err := Open(src)
	require.NoError(t, err)

	// Drive src's counters through the real core.KeyframeRequester/
	// BitrateSetter path a caller (WP4's control loop) actually uses, not
	// by poking fakeAUSource's fields directly -- this exercises
	// MarshalJSON's own call to src.Stats(), not just fakeAUSource's
	// bookkeeping in isolation.
	var asProducer core.Producer = prod
	kr, ok := asProducer.(core.KeyframeRequester)
	require.True(t, ok)
	require.NoError(t, kr.RequestIDR())

	bs, ok := asProducer.(core.BitrateSetter)
	require.True(t, ok)
	require.NoError(t, bs.SetBitrate(3_500_000))
	require.NoError(t, bs.SetBitrate(3_000_000)) // most recent value should win

	raw, err := prod.MarshalJSON()
	require.NoError(t, err)

	// Round-trip through the typed Stats struct alone would pass even if
	// the json tags were missing/wrong (encoding/json falls back to
	// case-insensitive field-name matching), which would silently defeat
	// DEPLOY_SMOKE_TEST.md's documented `.stats.control_idr_requests` /
	// `.stats.control_bitrate_updates` / `.stats.requested_bitrate_bps`
	// field names -- so also assert on the raw wire bytes, not just a
	// typed unmarshal, to prove the actual key spelling operators will see.
	require.Contains(t, string(raw), `"control_idr_requests":1`)
	require.Contains(t, string(raw), `"control_bitrate_updates":2`)
	require.Contains(t, string(raw), `"requested_bitrate_bps":3000000`)

	// The BUG-7 diagnosis counters. Same raw-bytes assertion for the same
	// reason: tier-encode.test.ps1 reads these by literal key off
	// /api/streams, so a typed round-trip alone would let a wrong tag ship.
	require.Contains(t, string(raw), `"input_packets":9001`)
	require.Contains(t, string(raw), `"decoded_frames":7002`)
	require.Contains(t, string(raw), `"dropped_packets":43`)

	var out struct {
		FormatName string `json:"format_name"`
		Stats      Stats  `json:"stats"`
	}
	require.NoError(t, json.Unmarshal(raw, &out))

	require.Equal(t, "nvenc", out.FormatName, "MarshalJSON must still surface core.Connection's own fields, not replace them")
	require.Equal(t, uint64(1), out.Stats.ControlIDRRequests)
	require.Equal(t, uint64(2), out.Stats.ControlBitrateUpdates)
	require.Equal(t, 3_000_000, out.Stats.RequestedBitrateBps)
	require.Equal(t, uint64(9001), out.Stats.InputPackets)
	require.Equal(t, uint64(7002), out.Stats.DecodedFrames)
	require.Equal(t, uint64(43), out.Stats.DroppedPackets)
}

func TestProducer_Stop_ClosesSourceWhenAUSourceImplementsCloser(t *testing.T) {
	src := &fakeAUSource{aus: loadSampleAUs(t)}

	prod, err := Open(src)
	require.NoError(t, err)

	require.NoError(t, prod.Stop())

	src.mu.Lock()
	defer src.mu.Unlock()
	require.True(t, src.closed, "core.Connection.Stop should have closed src via its Transport io.Closer assertion")
}

// ========================================================================
// white/grey box -- exercises Producer's unexported fields and probe()
// ========================================================================

func TestProbe_SkipsAccessUnitsWithoutSPS_UsesFirstThatHasOne(t *testing.T) {
	aus := loadSampleAUs(t)

	// aus[1] is a real P-frame with no parameter sets -- put it first so
	// probe() has to skip it and keep waiting for aus[0] (the real IDR) to
	// build the codec from.
	src := &fakeAUSource{aus: []AccessUnit{aus[1], aus[0]}}

	prod, err := Open(src)
	require.NoError(t, err)

	require.Contains(t, prod.Medias[0].Codecs[0].FmtpLine, "sprop-sps=")

	require.NotNil(t, prod.pending, "probe() should have cached the parameter-set AU for Start() to replay")
	require.True(t, bytes.Equal(prod.pending.Payload, annexb.EncodeToAVCC(aus[0].Data)))

	src.mu.Lock()
	defer src.mu.Unlock()
	require.Equal(t, 2, src.pos, "probe() should have consumed both the skipped AU and the one it kept")
}

func TestProbe_KeepsPullingOnNotOK_DoesNotTreatAsEOF(t *testing.T) {
	aus := loadSampleAUs(t)
	src := &fakeAUSource{aus: aus[:1], again: 3}

	prod, err := Open(src)
	require.NoError(t, err)
	require.NotNil(t, prod.pending)

	src.mu.Lock()
	defer src.mu.Unlock()
	require.Equal(t, 0, src.again, "probe() must keep calling NextAU through every not-ok answer")
}

func TestOpen_TimesOutWaitingForParameterSet(t *testing.T) {
	require.Equal(t, 10*time.Second, ProbeTimeout, "default ProbeTimeout must cover cam158's 4-6s GOP")
	orig := ProbeTimeout
	ProbeTimeout = 150 * time.Millisecond
	t.Cleanup(func() { ProbeTimeout = orig })

	start := time.Now()
	_, err := Open(neverReadySource{})
	elapsed := time.Since(start)

	require.Error(t, err)
	require.GreaterOrEqual(t, elapsed, ProbeTimeout)
}

func TestProducer_PendingAUReplayed_ExactlyOnceBeforeFurtherPulls(t *testing.T) {
	aus := loadSampleAUs(t)
	src := &fakeAUSource{aus: aus}

	prod, err := Open(src)
	require.NoError(t, err)
	require.NotNil(t, prod.pending, "Open must cache the AU it probed for Start to replay")

	_, packets := captureReceiver(t, prod)
	go func() { _ = prod.Start() }()
	t.Cleanup(func() { _ = prod.Stop() })

	var got int
	for got < len(aus) {
		select {
		case <-packets:
			got++
		case <-time.After(5 * time.Second):
			t.Fatalf("got %d/%d packets before timing out", got, len(aus))
		}
	}

	// No 6th packet: the pending AU must not be double-delivered.
	select {
	case p := <-packets:
		t.Fatalf("unexpected extra packet: %+v", p)
	case <-time.After(200 * time.Millisecond):
	}
}

func TestOpen_PropagatesSourceErrorFromProbe(t *testing.T) {
	_, err := Open(erroringSource{})
	require.ErrorIs(t, err, errBoom)
}

func TestProducer_Start_KeepsPullingOnNotOK_DoesNotTreatAsEOF(t *testing.T) {
	aus := loadSampleAUs(t)
	// flakeAt=1: probe() consumes aus[0] cleanly (index 0 -> 1), then
	// Start()'s own loop is the one that hits the "not ok yet" answer
	// before aus[1] -- the counterpart of TestProbe_KeepsPullingOnNotOK,
	// which only covers probe()'s copy of this same loop shape.
	src := &flakySource{aus: aus, flakeAt: 1}

	prod, err := Open(src)
	require.NoError(t, err)

	_, packets := captureReceiver(t, prod)
	startErr := make(chan error, 1)
	go func() { startErr <- prod.Start() }()
	t.Cleanup(func() { _ = prod.Stop() })

	var got int
	for got < len(aus) {
		select {
		case <-packets:
			got++
		case <-time.After(5 * time.Second):
			t.Fatalf("got %d/%d packets before timing out -- Start likely treated the not-ok answer as terminal", got, len(aus))
		}
	}

	select {
	case err := <-startErr:
		require.ErrorIs(t, err, errSourceExhausted)
	case <-time.After(5 * time.Second):
		t.Fatal("Start did not return after the fake source was exhausted")
	}
}

func TestProducer_Start_DropsPacketsSilentlyWhenNoReceiverRegistered(t *testing.T) {
	src := &fakeAUSource{aus: loadSampleAUs(t)}

	prod, err := Open(src)
	require.NoError(t, err)

	// Deliberately skip captureReceiver/GetTrack -- prod.Receivers is empty.
	done := make(chan error, 1)
	go func() { done <- prod.Start() }()

	select {
	case err := <-done:
		require.ErrorIs(t, err, errSourceExhausted)
	case <-time.After(5 * time.Second):
		t.Fatal("Start with no receiver should still drain the source and return its terminal error")
	}
}

func TestPtsToRTP_ConvertsMicrosecondsTo90kHzClock(t *testing.T) {
	cases := []struct {
		micros int64
		want   uint32
	}{
		{0, 0},
		{1_000_000, 90000}, // 1 second
		{100_000, 9000},    // 100ms, this fixture's own frame period / 2
		{200_000, 18000},   // 200ms, this fixture's own frame period
		{33_333, 2999},     // ~29.97fps frame period, truncates like real RTP timestamps do
	}
	for _, c := range cases {
		require.Equal(t, c.want, ptsToRTP(c.micros), "ptsToRTP(%d)", c.micros)
	}
}
