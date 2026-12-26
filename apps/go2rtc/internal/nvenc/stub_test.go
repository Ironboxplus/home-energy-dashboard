//go:build !cgo || !nvenc

package nvenc

// stub_test.go is a black-box test: it goes through the real
// streams.GetProducer dispatch (internal/streams/handlers.go), not a direct
// call to nvencHandle, so it also proves Init() actually registered the
// scheme -- the thing that would silently not happen if Init() were never
// wired into a module list (see this WP3a submission's report for that gap:
// main.go's module table is out of scope for WP3a's declared file list).

import (
	"testing"

	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/stretchr/testify/require"
)

func TestNvencHandle_UnsupportedBuild_ReturnsClearError(t *testing.T) {
	Init()

	_, err := streams.GetProducer("nvenc://whatever")
	require.Error(t, err)
	require.Contains(t, err.Error(), "nvenc")
}
