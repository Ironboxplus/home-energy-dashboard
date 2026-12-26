//go:build !cgo || !nvenc

// stub.go is what every build this WP3a submission can actually compile and
// test on this machine gets: go2rtc built without cgo (this machine has no
// MinGW-ABI C compiler -- PLAN_GO2RTC.md §5.2/WP0) or without the explicit
// `-tags nvenc` opt-in, which is every build until WP3b lands regardless of
// machine. It registers the "nvenc" scheme with a clear, actionable error
// instead of leaving streams to report a generic "unsupported scheme" --
// see nvenc.go's doc comment for the cgo&&nvenc counterpart this
// complements, and stub_test.go for the real (non-mocked) end-to-end
// coverage of this file, exercised through streams.GetProducer.
package nvenc

import (
	"errors"

	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/AlexxIT/go2rtc/pkg/core"
)

func Init() {
	streams.HandleFunc("nvenc", nvencHandle)
}

func nvencHandle(rawURL string) (core.Producer, error) {
	return nil, errors.New(`nvenc: this build has no cgo and/or the "nvenc" build tag; rebuild with CGO_ENABLED=1 -tags nvenc once PLAN_GO2RTC.md WP3b lands`)
}
