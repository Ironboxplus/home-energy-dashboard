//go:build !cgo || !audiotranscode

// stub.go is what every build of this package gets until deploy/go2rtc-ffmpeg/
// build-ffmpeg-runtime.sh's rebuilt FFmpeg runtime (AAC decode + Opus
// encode + swresample, FORK.md §11) is actually deployed and go2rtc is
// built with `-tags audiotranscode`: go2rtc built without cgo (this
// machine, same pre-existing gap as internal/nvenc/stub.go), or without the
// explicit opt-in tag. Registers the scheme with a clear, actionable error
// instead of leaving streams to report a generic "unsupported scheme" --
// see internal/nvenc/stub.go, which this file follows byte-for-byte in
// shape.
package audiotranscode

import (
	"errors"

	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/AlexxIT/go2rtc/pkg/core"
)

func Init() {
	streams.HandleFunc("audiotranscode", audiotranscodeHandle)
}

func audiotranscodeHandle(rawURL string) (core.Producer, error) {
	if _, err := parseAudiotranscodeURL(rawURL); err != nil {
		return nil, err
	}
	return nil, errors.New(`audiotranscode: this build has no cgo and/or the "audiotranscode" build tag; rebuild with CGO_ENABLED=1 -tags audiotranscode against the AAC+Opus+swresample FFmpeg runtime (deploy/go2rtc-ffmpeg/build-ffmpeg-runtime.sh)`)
}
