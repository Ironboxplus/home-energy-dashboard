// url.go parses "audiotranscode:" stream source URLs. Kept in its own file
// with NO cgo/audiotranscode build constraint, same reasoning as
// internal/nvenc/url.go: this is pure parsing/validation logic, and putting
// it where the !cgo || !audiotranscode build can still reach it keeps it
// covered by real unit tests on a machine with no cgo toolchain at all.
package audiotranscode

import (
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/AlexxIT/go2rtc/internal/streams"
)

// audiotranscodeURLPrefix is the scheme this package registers with
// streams.HandleFunc.
const audiotranscodeURLPrefix = "audiotranscode:"

// audiotranscodeSource is the parsed, validated form of an
// "audiotranscode:" stream URL:
//
//	audiotranscode:{go2rtc-loopback-rtsp-url}#bitrate={bps}
//
// Only the base RTSP URL is required. PLAN_NATIVE_PLAYBACK.md 第一步/1b's
// own example is "rtsp://127.0.0.1:8554/cam158" -- go2rtc's own re-served
// RTSP, never the camera's own session directly, the same rule
// internal/nvenc's OpenOptions.SourceURL doc comment states for the video
// path and for the identical reason (the camera must be pulled exactly
// once).
type audiotranscodeSource struct {
	SourceURL  string
	BitrateBps int
}

// defaultOpusBitrateBps is a reasonable default for a single-channel,
// speech/ambient camera-microphone signal -- not a measurement, a
// placeholder callers can override with #bitrate=.
const defaultOpusBitrateBps = 32000

func parseAudiotranscodeURL(rawURL string) (audiotranscodeSource, error) {
	if !strings.HasPrefix(rawURL, audiotranscodeURLPrefix) {
		return audiotranscodeSource{}, fmt.Errorf("audiotranscode: URL must start with %q", audiotranscodeURLPrefix)
	}
	rest := rawURL[len(audiotranscodeURLPrefix):]
	sourceURL, rawQuery, _ := strings.Cut(rest, "#")
	if sourceURL == "" {
		return audiotranscodeSource{}, errors.New("audiotranscode: missing source RTSP URL (audiotranscode:{rtsp-url}#...)")
	}
	query := streams.ParseQuery(rawQuery)

	src := audiotranscodeSource{SourceURL: sourceURL, BitrateBps: defaultOpusBitrateBps}
	if v := query.Get("bitrate"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n <= 0 {
			return audiotranscodeSource{}, fmt.Errorf("audiotranscode: #bitrate=%q must be a positive integer", v)
		}
		src.BitrateBps = n
	}
	return src, nil
}
