//go:build !cgo || !audiotranscode

package audiotranscode

// stub_test.go is a black-box test, same shape as internal/nvenc/
// stub_test.go: it goes through the real streams.GetProducer dispatch, so
// it also proves Init() actually registered the scheme.

import (
	"testing"

	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/stretchr/testify/require"
)

func TestAudiotranscodeHandle_UnsupportedBuild_ReturnsClearError(t *testing.T) {
	Init()

	_, err := streams.GetProducer("audiotranscode:rtsp://127.0.0.1:8554/cam158")
	require.Error(t, err)
	require.Contains(t, err.Error(), "audiotranscode")
}

func TestAudiotranscodeHandle_StillValidatesTheURLFirst(t *testing.T) {
	Init()

	_, err := streams.GetProducer("audiotranscode:")
	require.Error(t, err)
	require.Contains(t, err.Error(), "missing source RTSP URL")
}
