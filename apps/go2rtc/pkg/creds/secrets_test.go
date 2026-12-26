package creds

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestString(t *testing.T) {
	AddSecret("admin")
	AddSecret("pa$$word")

	// userinfoRegexp runs before the secrets replacer and collapses the
	// whole "user:pass@" run into a single "***@" -- so a registered secret
	// sitting inside a URL's userinfo never reaches the replacer at all.
	// That's still credential-safe (it's the stronger of the two maskings,
	// not a leak), so assert the actual shape rather than "***:***@".
	s := SecretString("rtsp://admin:pa$$word@192.168.1.123/stream1")
	require.Equal(t, "rtsp://***@192.168.1.123/stream1", s)

	// Exercise the secrets-replacer path on its own: a string with no
	// "://...@" run is untouched by userinfoRegexp, so any masking here can
	// only come from the AddSecret-registered replacer.
	s = SecretString("user=admin password=pa$$word")
	require.Equal(t, "user=*** password=***", s)

	// userinfoRegexp is anchored to "://[userinfo-chars]+@"; a "@" appearing
	// later in the URL (e.g. after the path) must not be mistaken for
	// userinfo. Carried over from pkg/core's former TestStripUserinfo, whose
	// StripUserinfo this package's SecretString replaced.
	s = SecretString("ffmpeg:rtsp://10.1.2.3:554/stream1@#video=copy")
	require.Equal(t, "ffmpeg:rtsp://10.1.2.3:554/stream1@#video=copy", s)
}
