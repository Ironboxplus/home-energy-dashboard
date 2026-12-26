//go:build cgo && audiotranscode

// audio_cgo.go adapts audio.c's real libavformat/avcodec/swresample
// pipeline (audio.h's ABI) into pkg/audiotranscode.Source, then registers
// the "audiotranscode" stream scheme -- the same two-job split
// internal/nvenc/media_cgo.go plus internal/nvenc/nvenc.go make for the
// video path, just without a separate control-loop registration (audio has
// no bitrate/IDR control plane here, see audio.h's own doc comment).
//
// UNVERIFIED, unlike audio.c/audio.h (which compiled+linked standalone
// against a real FFmpeg prefix on .88, see audio.h's doc comment): this
// file has never been compiled at all (no cgo C toolchain in this
// environment, and testing it needs an actual `go build -tags
// audiotranscode` with CGO_ENABLED=1 and CGO_CFLAGS/CGO_LDFLAGS pointed at
// that prefix, not just a standalone C compile) -- treat the C.* type usage
// here as a reviewed design, not a tested one.
package audiotranscode

/*
#include <stdlib.h>
#include "audio.h"
*/
import "C"

import (
	"errors"
	"fmt"
	"sync"
	"unsafe"

	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/AlexxIT/go2rtc/pkg/audiotranscode"
	"github.com/AlexxIT/go2rtc/pkg/core"
)

func Init() {
	streams.HandleFunc("audiotranscode", audiotranscodeHandle)
}

func audiotranscodeHandle(rawURL string) (core.Producer, error) {
	parsed, err := parseAudiotranscodeURL(rawURL)
	if err != nil {
		return nil, err
	}
	src, err := openSource(parsed)
	if err != nil {
		return nil, err
	}
	return audiotranscode.Open(src), nil
}

// cSource implements pkg/audiotranscode.Source by pulling AudioPacket
// values off a real C.AudioTranscode handle. Guarded by a mutex because
// audio.h's own doc comment ("the producer serializes next/close") mirrors
// media.h's identical requirement for Media -- nothing here currently calls
// it from two goroutines, but the C side gives no protection of its own if
// that ever changes.
type cSource struct {
	mu         sync.Mutex
	stopMu     sync.Mutex // guards stopHandle ONLY during audio_request_stop and clearing before audio_close
	handle     *C.AudioTranscode
	stopHandle *C.AudioTranscode
	closed     bool
}

func openSource(src audiotranscodeSource) (*cSource, error) {
	cURL := C.CString(src.SourceURL)
	defer C.free(unsafe.Pointer(cURL))

	opts := C.AudioOpenOptions{
		source_url:  cURL,
		bitrate_bps: C.int(src.BitrateBps),
	}
	handle := C.audio_open(&opts)
	if handle == nil {
		return nil, fmt.Errorf("audiotranscode: audio_open failed for %q (see stderr -- audio_last_error needs a live handle, per audio.h)", src.SourceURL)
	}
	return &cSource{handle: handle, stopHandle: handle}, nil
}

// ReadPacket implements pkg/audiotranscode.Source. The returned slice is a
// COPY of audio.h's AudioPacket.data -- that buffer "is valid only until
// the next call on the same handle" per audio.h's own doc comment, and
// Producer.Start (pkg/audiotranscode/producer.go) may hand this payload to
// a WebRTC track writer asynchronously.
func (s *cSource) ReadPacket() ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.closed {
		return nil, errors.New("audiotranscode: source closed")
	}

	for {
		var pkt C.AudioPacket
		n := C.audio_next_packet(s.handle, &pkt)
		switch {
		case n > 0:
			return C.GoBytes(unsafe.Pointer(pkt.data), C.int(pkt.size)), nil
		case n == C.AUDIO_AGAIN:
			continue // buffering; audio.h's own doc comment says this is recoverable
		case n == C.AUDIO_EOF:
			return nil, errClosed
		default:
			var buf [256]C.char
			C.audio_last_error(s.handle, &buf[0], C.size_t(len(buf)))
			return nil, fmt.Errorf("audiotranscode: audio_next_packet: %s (code %d)", C.GoString(&buf[0]), int(n))
		}
	}
}

var errClosed = errors.New("audiotranscode: source reached end of stream")

func (s *cSource) Close() {
	// Interrupt any blocked av_read_frame() BEFORE waiting for s.mu.Lock().
	s.stopMu.Lock()
	if s.stopHandle != nil {
		C.audio_request_stop(s.stopHandle)
	}
	s.stopMu.Unlock()

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	s.closed = true
	s.stopMu.Lock()
	s.stopHandle = nil
	s.stopMu.Unlock()
	C.audio_close(s.handle)
	s.handle = nil
}
