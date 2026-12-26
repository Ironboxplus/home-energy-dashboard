//go:build cgo && nvenc

// media_cgo.go is PLAN_GO2RTC.md WP3b: it plugs the real encoder into
// WP3a's pkg/nvenc.AUSource seam. Two things live in this one file,
// deliberately not split further (see PLAN_GO2RTC.md WP3b's own file
// table -- "media_cgo.go -- new"):
//
//  1. A verbatim, byte-for-byte-adjacent port of apps/camd/internal/media
//     (media.go's Go wrapper here; media.c/media.h in this same directory
//     are the literal `cp`'d C source and header, untouched). camd itself
//     has since been retired and deleted from the repo (`git rm -r
//     apps/camd`, see git history) -- every "apps/camd/..." path below and
//     in this package's other files is provenance, not a path that still
//     exists. This is a
//     PORT, not an import, for a structural reason discovered while
//     building this WP, not a style choice: apps/camd was module
//     github.com/rnarket/homeassitant/camd, apps/go2rtc is module
//     github.com/AlexxIT/go2rtc -- two separate modules -- and Go's
//     internal-package rule ("use of internal package ... not allowed")
//     is enforced on the IMPORT PATH, not on module boundaries or replace
//     directives; a `replace`+`require` pointing go2rtc's go.mod at
//     apps/camd still cannot import
//     github.com/rnarket/homeassitant/camd/internal/media from any
//     package outside github.com/rnarket/homeassitant/camd/... . Verified
//     directly (not just reasoned about): a throwaway module with exactly
//     that replace directive fails to build with precisely that error.
//     So the only way to reuse this code at all is to physically relocate
//     a copy of it into this module -- which is also consistent with
//     FORK.md's own intro: apps/camd (retired, see git history) is described
//     there as having been "folded into [go2rtc] rather than kept as a
//     second process".
//     Every decision baked into media.c's own header comment (the NVENC
//     "rc" vs "rc_mode" AVOption naming, the open-phase interrupt-callback
//     lifetime bug fix, the AV_NOPTS_VALUE invariant, the forced-idr
//     AVOption) travels with this port unchanged -- none of that logic is
//     rewritten here, only relocated.
//  2. mediaAUSource, the actual "glue" PLAN_GO2RTC.md WP3b asks for: a
//     thin adapter from *Media (immediately below) to pkg/nvenc.AUSource
//     (WP3a). No AVCC conversion, probing, or RTP shaping happens here --
//     pkg/nvenc.Producer already does all of that (WP3a); this is a
//     type/error-shape translation only, the same verb-for-verb mapping
//     pkg/core.KeyframeRequester/BitrateSetter's own doc comments already
//     anticipated (RequestIDR/SetBitrate were copied onto those
//     interfaces FROM this exact type for this reason).
package nvenc

/*
#include <stdlib.h>
#include "media.h"
*/
import "C"

import (
	"errors"
	"fmt"
	"io"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/AlexxIT/go2rtc/pkg/core"
	pkgnvenc "github.com/AlexxIT/go2rtc/pkg/nvenc"
)

// --- ported from apps/camd/internal/media/media.go -----------------------

// Codec mirrors MediaCodec (media.h) -- the only two encoder targets camd
// supports.
type Codec int

const (
	CodecH264NVENC Codec = C.MEDIA_CODEC_H264_NVENC
	CodecHEVCNVENC Codec = C.MEDIA_CODEC_HEVC_NVENC
)

// RateControl mirrors MediaOpenOptions.rate_control (media.h): "VBR" or
// "CBR", locked in at open time -- there is deliberately no
// SetRateControl method on Media below.
type RateControl string

const (
	RateControlVBR RateControl = "VBR"
	RateControlCBR RateControl = "CBR"
)

// AUFlags mirrors MediaAuFlags (media.h).
type AUFlags uint32

const AUFlagKeyframe AUFlags = C.MEDIA_AU_KEYFRAME

// OpenOptions mirrors MediaOpenOptions (media.h). SourceURL must be
// go2rtc's own loopback RTSP re-stream, never the camera's own RTSP
// session directly -- see media.h's doc comment on MediaOpenOptions for
// why (the camera must be pulled exactly once).
type OpenOptions struct {
	SourceURL       string
	StartBitrateBps int
	FPS             int
	GOP             int
	Codec           Codec
	RateControl     RateControl
	// OutWidth/OutHeight: scale_cuda target. Zero on both means "encode at
	// decoded size, no scale_cuda stage" -- setting only one is rejected by
	// media_open_with_options (returns nil, err here).
	OutWidth  int
	OutHeight int
	// Speed: playback multiplier (0/1 off, 2, 4, 10); see media.h.
	Speed int
	// Packet mode (SourceURL empty): Extradata is the HEVC hvcC record,
	// DropBeforePTS is in 1/90000. See media.h.
	Extradata     []byte
	DropBeforePTS int64
}

// AccessUnit mirrors MediaAccessUnit (media.h). Data is a Go-owned copy
// (via C.GoBytes), NOT a view into C memory.
type AccessUnit struct {
	Data       []byte
	PTSMicros  int64
	DurationUs uint32
	Flags      AUFlags
}

func (a AccessUnit) Keyframe() bool { return a.Flags&AUFlagKeyframe != 0 }

// Format mirrors MediaFormat (media.h).
type Format struct {
	SourceWidth, SourceHeight   uint32
	EncodedWidth, EncodedHeight uint32
	Generation                  uint64
	Codec                       Codec
	DecoderName, EncoderName    string
}

// Stats mirrors MediaStats (media.h).
type Stats struct {
	InputPackets           uint64
	InputPacketBytes       uint64
	DecodedFrames          uint64
	EncodedAccessUnits     uint64
	EncodedAccessUnitBytes uint64
	DroppedPackets         uint64
	ControlBitrateUpdates  uint64
	ControlIDRRequests     uint64
	EncodedAUCopyCount     uint64
	EncodedAUCopyBytes     uint64
	LastInputPTSMicros     uint64
	LastAUPTSMicros        uint64
	PacketFull             uint64 // decoder-full answers to SendPacket
}

// Media wraps a *C.Media. The zero value is not usable; construct with
// Open.
//
// NextAU is safe to call from one goroutine while control methods
// (SetBitrate, RequestIDR, GetFormat, GetStats) are called from another,
// because the C side's io_mu/state_mu split already provides that guarantee.
// Close is what needs mu on this side, and it is NOT optional -- this used to
// say "not safe for concurrent use of Close alongside any other method" and
// leave it at that, which turned out to describe the normal path rather than
// a misuse: core.Connection.Stop closes the Transport (this Media, via
// mediaAUSource.Close) from whichever goroutine drops the last viewer, while
// pkg/nvenc.Producer.Start's own goroutine is parked inside NextAU. So every
// viewer disconnect raced Close against NextAU, and the loser dereferenced
// a nil ptr inside C -- measured on 2026-09-10 as a hard
// "Exception 0xc0000005 ... 0x24" process crash, taking every other stream
// in the process down with it.
//
// mu is an RWMutex rather than a Mutex specifically to preserve the C side's
// concurrency guarantee above: readers (NextAU and all the control methods)
// run concurrently with each other exactly as before, and only Close, the
// one operation that invalidates ptr for everybody, takes the write lock.
// It cannot be held across the whole of NextAU without cost -- Close now
// waits for an in-flight NextAU to return -- but that wait already existed
// one layer down, where media_close takes the C io_mu that media_next_au
// holds for its entire body.
type Media struct {
	mu      sync.RWMutex
	stopMu  sync.Mutex // guards stopPtr ONLY during media_request_stop and clearing before media_close
	ptr     *C.Media
	stopPtr *C.Media
}

// errClosed is what every method returns once Close has run. It is a
// distinct sentinel rather than a generic error so pkg/nvenc.Producer.Start
// returning it reads as "this producer was stopped", not as an encoder
// failure worth reconnecting over.
var errClosed = errors.New("nvenc: media handle is closed")

// errBusy is what the non-blocking read-only accessors return when the
// handle is mid-teardown. Distinct from errClosed: errClosed is permanent,
// errBusy means "ask again". See GetStats for why those accessors refuse to
// wait at all.
var errBusy = errors.New("nvenc: media handle is busy (closing)")

// Open calls media_open_with_options. A non-nil error always carries only
// a generic reason -- open failures have no live Media to call
// media_last_error on; operators should also check the process's own
// stderr for the C-side diagnostic during bring-up.
func Open(opts OpenOptions) (*Media, error) {
	if opts.RateControl == "" {
		opts.RateControl = RateControlVBR
	}
	var cSourceURL *C.char
	if opts.SourceURL != "" {
		cSourceURL = C.CString(opts.SourceURL)
		defer C.free(unsafe.Pointer(cSourceURL))
	}
	cRateControl := C.CString(string(opts.RateControl))
	defer C.free(unsafe.Pointer(cRateControl))

	cOpts := C.MediaOpenOptions{
		source_url:        cSourceURL,
		start_bitrate_bps: C.int(opts.StartBitrateBps),
		fps:               C.int(opts.FPS),
		gop:               C.int(opts.GOP),
		codec:             C.MediaCodec(opts.Codec),
		rate_control:      cRateControl,
		out_width:         C.int(opts.OutWidth),
		out_height:        C.int(opts.OutHeight),
		speed:             C.int(opts.Speed),
		extradata_size:    C.int(len(opts.Extradata)),
		drop_before_pts:   C.int64_t(opts.DropBeforePTS),
	}
	if len(opts.Extradata) > 0 { // media_open_with_options copies it; cgo forbids a Go pointer inside cOpts
		extradata := C.CBytes(opts.Extradata)
		defer C.free(extradata)
		cOpts.extradata = (*C.uint8_t)(extradata)
	}
	ptr := C.media_open_with_options(&cOpts)
	if ptr == nil {
		return nil, errors.New("media_open_with_options failed -- see process stderr for the C-side reason")
	}
	return &Media{ptr: ptr, stopPtr: ptr}, nil
}

// statusError renders a MediaStatus failure using the live handle's
// media_last_error(), unlike Open's failure path above which has no handle
// yet to query.
func (m *Media) statusError(status C.int, operation string) error {
	var buf [256]C.char
	C.media_last_error(m.ptr, (*C.char)(unsafe.Pointer(&buf[0])), C.size_t(len(buf)))
	return fmt.Errorf("%s: status=%d: %s", operation, int(status), C.GoString((*C.char)(unsafe.Pointer(&buf[0]))))
}

// NextAU calls media_next_au. It returns (AccessUnit{}, false, nil) for
// MEDIA_AGAIN (recoverable, caller should just call again), and a non-nil
// error for any other negative MediaStatus (terminal).
func (m *Media) NextAU() (au AccessUnit, ok bool, err error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.ptr == nil {
		return AccessUnit{}, false, errClosed
	}

	var cAU C.MediaAccessUnit
	status := C.media_next_au(m.ptr, &cAU)
	if status == C.MEDIA_AGAIN {
		return AccessUnit{}, false, nil
	}
	if status == C.MEDIA_EOF {
		return AccessUnit{}, false, io.EOF
	}
	if status < 0 {
		return AccessUnit{}, false, m.statusError(status, "media_next_au")
	}
	data := C.GoBytes(unsafe.Pointer(cAU.data), C.int(cAU.size))
	// noteAUCopy, not NoteAUCopy: the exported one takes mu.RLock, and
	// re-acquiring a read lock while already holding one deadlocks the
	// moment Close is blocked waiting for the write lock (Go's RWMutex
	// makes new readers queue behind a waiting writer, precisely so writers
	// cannot starve).
	m.noteAUCopy(len(data))
	return AccessUnit{
		Data:       data,
		PTSMicros:  int64(cAU.pts_us),
		DurationUs: uint32(cAU.duration_us),
		Flags:      AUFlags(cAU.flags),
	}, true, nil
}

var packetFull atomic.Int64

// PacketFullCount is how often, in this process, the decoder was full and a packet had to be resent.
func PacketFullCount() int64 { return packetFull.Load() }

// SendPacket feeds one packet (pts in 1/90000) in packet mode.
// full reports that the decoder needs NextAU drained first; resend afterwards.
func (m *Media) SendPacket(data []byte, pts int64, keyframe bool) (full bool, err error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.ptr == nil {
		return false, errClosed
	}
	if len(data) == 0 {
		return false, nil
	}
	key := C.int(0)
	if keyframe {
		key = 1
	}
	status := C.media_send_packet(m.ptr, (*C.uint8_t)(unsafe.Pointer(&data[0])), C.size_t(len(data)), C.int64_t(pts), key)
	switch status {
	case C.MEDIA_OK:
		return false, nil
	case C.MEDIA_EFULL:
		packetFull.Add(1)
		return true, nil
	}
	return false, m.statusError(status, "media_send_packet")
}

// SendEOF ends the input; NextAU then drains and finally reports io.EOF.
func (m *Media) SendEOF() error {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.ptr == nil {
		return errClosed
	}
	if status := C.media_send_eof(m.ptr); status != C.MEDIA_OK {
		return m.statusError(status, "media_send_eof")
	}
	return nil
}

// SetBitrate calls media_set_bitrate. Callers implementing
// pkg/control.BitrateController's hysteresis must apply it BEFORE calling
// this -- this method does not rate-limit, exactly like the underlying C
// ABI.
func (m *Media) SetBitrate(bps int) error {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.ptr == nil {
		return errClosed
	}
	if status := C.media_set_bitrate(m.ptr, C.int(bps)); status != C.MEDIA_OK {
		return m.statusError(status, "media_set_bitrate")
	}
	return nil
}

// RequestIDR calls media_request_idr. Callers implementing
// pkg/control.IDRLimiter's rate limit must apply it BEFORE calling this --
// same "no rate-limiting in here" contract as SetBitrate.
func (m *Media) RequestIDR() error {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.ptr == nil {
		return errClosed
	}
	if status := C.media_request_idr(m.ptr); status != C.MEDIA_OK {
		return m.statusError(status, "media_request_idr")
	}
	return nil
}

// GetFormat calls media_get_format.
func (m *Media) GetFormat() (Format, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.ptr == nil {
		return Format{}, errClosed
	}
	var f C.MediaFormat
	if status := C.media_get_format(m.ptr, &f); status != C.MEDIA_OK {
		return Format{}, m.statusError(status, "media_get_format")
	}
	return Format{
		SourceWidth:   uint32(f.source_width),
		SourceHeight:  uint32(f.source_height),
		EncodedWidth:  uint32(f.encoded_width),
		EncodedHeight: uint32(f.encoded_height),
		Generation:    uint64(f.generation),
		Codec:         Codec(f.codec),
		DecoderName:   C.GoString(&f.decoder_name[0]),
		EncoderName:   C.GoString(&f.encoder_name[0]),
	}, nil
}

// GetStats calls media_get_stats.
// GetStats never blocks. TryRLock, not RLock: Close holds the write lock
// until an in-flight NextAU returns, and media_next_au can spend up to its
// own 600-iteration guard in there with a network read on each pass. RLock
// would therefore park GET /api/streams for as long as a teardown takes --
// making the observability endpoint least available exactly when a stream is
// failing, which is when it is most wanted. Returning errBusy lets the
// caller report "stats unavailable right now" instead of hanging.
func (m *Media) GetStats() (Stats, error) {
	if !m.mu.TryRLock() {
		return Stats{}, errBusy
	}
	defer m.mu.RUnlock()
	if m.ptr == nil {
		return Stats{}, errClosed
	}
	var s C.MediaStats
	if status := C.media_get_stats(m.ptr, &s); status != C.MEDIA_OK {
		return Stats{}, m.statusError(status, "media_get_stats")
	}
	return Stats{
		InputPackets:           uint64(s.input_packets),
		InputPacketBytes:       uint64(s.input_packet_bytes),
		DecodedFrames:          uint64(s.decoded_frames),
		EncodedAccessUnits:     uint64(s.encoded_access_units),
		EncodedAccessUnitBytes: uint64(s.encoded_access_unit_bytes),
		DroppedPackets:         uint64(s.dropped_packets),
		ControlBitrateUpdates:  uint64(s.control_bitrate_updates),
		ControlIDRRequests:     uint64(s.control_idr_requests),
		EncodedAUCopyCount:     uint64(s.encoded_au_copy_count),
		EncodedAUCopyBytes:     uint64(s.encoded_au_copy_bytes),
		LastInputPTSMicros:     uint64(s.last_input_pts_us),
		LastAUPTSMicros:        uint64(s.last_au_pts_us),
		PacketFull:             uint64(s.packet_full),
	}, nil
}

// NoteAUCopy calls media_note_au_copy. NextAU above already calls this for
// the Go-side copy it performs via C.GoBytes; callers only need to call it
// themselves for a FURTHER copy they make of the returned AccessUnit.Data.
// A no-op after Close, for the same reason every other method returns
// errClosed there -- see the type's own doc comment.
func (m *Media) NoteAUCopy(bytes int) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.ptr == nil {
		return
	}
	m.noteAUCopy(bytes)
}

// noteAUCopy is NoteAUCopy's body with the lock already held by the caller.
func (m *Media) noteAUCopy(bytes int) {
	C.media_note_au_copy(m.ptr, C.size_t(bytes))
}

// Close calls media_close. Safe to call concurrently with any other method
// and safe to call twice: it takes the write lock, so it waits for an
// in-flight NextAU (or control call) to return before releasing the handle,
// and every later call finds ptr already nil and returns errClosed instead
// of dereferencing it. See the type's doc comment for the crash that made
// this mandatory rather than a caller's responsibility.
func (m *Media) Close() {
	// Interrupt any blocked av_read_frame() BEFORE waiting for m.mu.Lock()
	// so Close() returns promptly instead of stalling behind an in-flight NextAU().
	m.stopMu.Lock()
	if m.stopPtr != nil {
		C.media_request_stop(m.stopPtr)
	}
	m.stopMu.Unlock()

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ptr == nil {
		return
	}
	// Clear stopPtr before media_close() frees the C handle so a concurrent
	// Close() can never pass a freed pointer to media_request_stop().
	m.stopMu.Lock()
	m.stopPtr = nil
	m.stopMu.Unlock()

	C.media_close(m.ptr)
	m.ptr = nil
}

// --- WP3b's own glue: adapt *Media to pkg/nvenc.AUSource -----------------

// mediaAUSource adapts *Media to pkg/nvenc.AUSource (WP3a's seam). Pure
// type/shape translation -- see this file's own package doc comment.
type mediaAUSource struct {
	m *Media

	// codec is what pkg/nvenc.AUSource.Codec reports: the already-normalized
	// pkgnvenc.CodecH264/CodecH265 string url.go parsed out of "#codec=".
	//
	// Taken from the parsed URL rather than from m.GetFormat(): both say the
	// same thing, but GetFormat's MediaFormat also carries encoded_width/
	// encoded_height, which are only meaningful once the encoder has opened
	// -- and the encoder does not open until the first frame is decoded,
	// which is strictly after this adapter is constructed. Reading the
	// codec from configuration has no such ordering hazard.
	codec string

	// closeOnce guards Close's non-idempotent half -- see Close's own
	// comment.
	closeOnce sync.Once

	// stop is closed by Close below, so a Loop lazily started for this
	// source (internal/nvenc/loop.go's RecordOpen/lazyLookup) stops
	// ticking when this producer does, instead of leaking a goroutine for
	// the rest of the process's life. nil is valid (Close just skips
	// closing it) -- nvencHandle always sets it, but tests constructing a
	// mediaAUSource directly need not.
	stop chan struct{}

	// owner is set by nvencHandle immediately after pkg/nvenc.Open
	// succeeds (this adapter necessarily exists before that call returns,
	// so it cannot be passed in at construction time) -- see
	// internal/nvenc/loop.go's RecordOpen/ForgetOpen doc comments for why
	// Close needs it: releasing THIS producer's open-seed bookkeeping,
	// keyed by the core.Producer pkg/nvenc.Open handed back.
	owner core.Producer

	// requestedBitrateBps mirrors pkg/nvenc.Stats.RequestedBitrateBps's own
	// doc comment: the C ABI (media_set_bitrate) has no getter for "the
	// last value it was told", only a counter of how many times it was
	// called (media.c's control_bitrate_updates, already carried through
	// GetStats below) -- so the value itself has to be remembered here, on
	// the Go side, at the one place it is already flowing through anyway.
	// atomic because SetBitrate (the control loop's own ticker goroutine)
	// and Stats (an HTTP handler goroutine, /api/streams) are called
	// concurrently -- same concurrency contract this type's own doc
	// comment already states for every other control method.
	requestedBitrateBps atomic.Int64

	// watch reports GPU contention to the narrator (contention.go): every AU
	// leaving the encoder passes through NextAU, and Close ends the watch.
	// nil-safe only through watchEncoder's own never-nil return; tests that
	// build a mediaAUSource directly get a zero watch, which does nothing.
	watch *encoderWatch
}

func (s *mediaAUSource) NextAU() (pkgnvenc.AccessUnit, bool, error) {
	au, ok, err := s.m.NextAU()
	if err != nil || !ok {
		return pkgnvenc.AccessUnit{}, ok, err
	}
	if s.watch != nil {
		s.watch.Frame(time.Now(), au.PTSMicros)
	}
	return pkgnvenc.AccessUnit{
		Data:      au.Data,
		PTSMicros: au.PTSMicros,
		Keyframe:  au.Keyframe(),
	}, true, nil
}

// SetBitrate calls through to the C ABI first, and only records bps as the
// new RequestedBitrateBps on success -- a rejected call (MEDIA_EINVAL/
// MEDIA_ESTATE, e.g. the encoder is already closing) was never queued on
// the C side either, so remembering it here would claim a request that
// never actually landed.
func (s *mediaAUSource) Codec() string { return s.codec }

func (s *mediaAUSource) SetBitrate(bps int) error {
	err := s.m.SetBitrate(bps)
	if err == nil {
		s.requestedBitrateBps.Store(int64(bps))
	}
	return err
}

func (s *mediaAUSource) RequestIDR() error { return s.m.RequestIDR() }

func (s *mediaAUSource) Stats() pkgnvenc.Stats {
	// requestedBitrateBps is tracked entirely on the Go side (see its own
	// field doc comment -- the C ABI has no getter for it), so it survives
	// a transient GetStats failure below independently of everything else
	// this method reports.
	requested := int(s.requestedBitrateBps.Load())

	st, err := s.m.GetStats()
	if err != nil {
		// Stats is point-in-time/best-effort (see pkg/nvenc.AUSource's own
		// doc comment on why it is deliberately minimal) -- a transient
		// GetStats failure returning the zero value for everything ELSE is
		// preferable to widening this method's signature with an error
		// nothing today consumes. Since GetStats became non-blocking this
		// also covers errBusy (handle mid-teardown), which is precisely the
		// case that used to park the /api/streams handler instead.
		return pkgnvenc.Stats{RequestedBitrateBps: requested}
	}
	return pkgnvenc.Stats{
		AccessUnits: st.EncodedAccessUnits,
		Bytes:       st.EncodedAccessUnitBytes,
		// Carried through rather than dropped: these two are the only
		// direct evidence that WP4's control loop actually reaches the
		// encoder, and the `.11` smoke test has no other way to tell that
		// apart from the camera's own scheduled IDR -- see pkg/nvenc.Stats'
		// own doc comment for the incident that makes the distinction
		// matter. Field names match st's own (ControlIDRRequests/
		// ControlBitrateUpdates on both sides) deliberately -- see
		// pkg/nvenc.Stats' doc comment on why a rename between these two
		// layers would only be a place for a mistake to hide.
		ControlIDRRequests:    st.ControlIDRRequests,
		ControlBitrateUpdates: st.ControlBitrateUpdates,
		// The three that make a frame loss attributable rather than just
		// visible -- see pkg/nvenc.Stats' doc comment for the two competing
		// explanations they exist to tell apart. They cost nothing to carry:
		// media_get_stats already filled them in above, this layer was simply
		// dropping them on the floor.
		InputPackets:        st.InputPackets,
		DecodedFrames:       st.DecodedFrames,
		DroppedPackets:      st.DroppedPackets,
		RequestedBitrateBps: requested,
	}
}

// Close implements io.Closer -- pkg/nvenc.Producer's embedded
// core.Connection.Stop() type-asserts its Transport (set to this AUSource,
// see pkg/nvenc.Producer.Open) for io.Closer, which is how the underlying
// C handle actually gets released. AUSource itself deliberately has no
// Close method (see that interface's own doc comment); this satisfies
// io.Closer on the side, the pattern that doc comment describes.
func (s *mediaAUSource) Close() error {
	// once, because *Media.Close is now idempotent but close(s.stop) is not:
	// closing an already-closed channel panics, and a producer can be
	// stopped more than once (core.Connection.Stop is reachable from both
	// the last viewer going away and an explicit stream teardown). Making
	// only half of this method safe to repeat would trade one crash for
	// another.
	s.closeOnce.Do(func() {
		s.m.Close()
		if s.stop != nil {
			close(s.stop)
		}
		if s.owner != nil {
			ForgetOpen(s.owner)
		}
		if s.watch != nil {
			s.watch.Closed()
		}
	})
	return nil
}
