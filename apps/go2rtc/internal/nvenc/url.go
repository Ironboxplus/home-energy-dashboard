// url.go parses "nvenc:" stream source URLs. Deliberately kept in its own
// file with NO cgo/nvenc build constraint (unlike media_cgo.go and
// nvenc.go/stub.go's handler bodies), so this parsing/validation logic --
// URL shape, defaults, option validation -- gets real unit tests on a
// machine with no cgo toolchain at all (this one; PLAN_GO2RTC.md WP3b's
// own testing section asks for exactly this split: "put pure logic where
// the !cgo || !nvenc build can still reach it so it stays covered").
// nvenc.go (cgo && nvenc) converts nvencSource into media_cgo.go's
// OpenOptions right before calling Open; that conversion is trivial field
// copying, exercised together with cgo's own real Open call, which this
// machine cannot run.
package nvenc

import (
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/AlexxIT/go2rtc/internal/streams"
	pkgnvenc "github.com/AlexxIT/go2rtc/pkg/nvenc"
)

// nvencURLPrefix is the scheme this package registers with
// streams.HandleFunc (nvenc.go's Init) -- streams.Handler receives the
// FULL original URL including scheme, same convention internal/exec's own
// execHandle uses for "exec:".
const nvencURLPrefix = "nvenc:"

// nvencSource is the parsed, validated form of an "nvenc:" stream URL:
//
//	nvenc:{go2rtc-loopback-rtsp-url}#bitrate={bps}#fps={n}#gop={n}#codec={h264|h265}#rc={VBR|CBR}#width={n}#height={n}
//
// Only the base RTSP URL and #bitrate are required; every other field has
// a default. #width/#height must be given together or not at all, mirroring
// media.h's MediaOpenOptions contract (OutWidth/OutHeight below).
//
// The '#'-delimited-key=value convention (streams.ParseQuery) is not
// invented here -- it is the same one internal/exec/internal/ffmpeg
// already use for their own per-source options.
type nvencSource struct {
	SourceURL string
	StartBps  int
	FPS       int
	GOP       int
	// Codec is one of pkgnvenc.CodecH264 / pkgnvenc.CodecH265, normalized
	// (so "hevc" arrives here as "h265"). It travels all the way to
	// pkg/nvenc.AUSource.Codec, which is what tells probe() which parser to
	// use -- see that method's doc comment.
	Codec       string
	RateControl string // "VBR" | "CBR"
	OutWidth    int
	OutHeight   int
}

// parseNvencURL parses and validates rawURL into an nvencSource. Defaults
// (chosen for a single H.265 camera-encode use case, PLAN_GO2RTC.md WP3):
// fps=25, gop=50 (2s GOP at 25fps), codec=h265, rc=VBR, no scale_cuda.
//
// fps=25 is a PLACEHOLDER, not a measurement, and callers should say what
// their camera actually does. The house camera was measured at 15 fps on
// 2026-09-10 (150 access units in 10 s), so every stream that relied on this
// default was handing NVENC a framerate 67% too high -- and, because #gop is
// counted in FRAMES, turning the "2s GOP" this comment promises into a 3.3s
// one. Both of those are visible to a viewer (bitrate allocation per frame,
// and how long a new viewer waits for its first keyframe).
// StartBps has no default -- media.h's MediaOpenOptions requires a
// positive start_bitrate_bps, and it also seeds
// pkg/control.BitrateController's baseline (internal/nvenc/loop.go), so
// inventing one here would silently pick both the encoder's actual first
// bitrate AND the control loop's deadband anchor -- better to require the
// caller state it explicitly.
func parseNvencURL(rawURL string) (nvencSource, error) {
	if !strings.HasPrefix(rawURL, nvencURLPrefix) {
		return nvencSource{}, fmt.Errorf("nvenc: URL must start with %q", nvencURLPrefix)
	}
	rest := rawURL[len(nvencURLPrefix):]
	sourceURL, rawQuery, _ := strings.Cut(rest, "#")
	if sourceURL == "" {
		return nvencSource{}, errors.New("nvenc: missing source RTSP URL (nvenc:{rtsp-url}#...)")
	}
	query := streams.ParseQuery(rawQuery)

	src := nvencSource{
		SourceURL:   sourceURL,
		FPS:         25,
		GOP:         50,
		Codec:       pkgnvenc.CodecH265,
		RateControl: "VBR",
	}

	if v := query.Get("bitrate"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n <= 0 {
			return nvencSource{}, fmt.Errorf("nvenc: #bitrate=%q must be a positive integer", v)
		}
		src.StartBps = n
	}
	if src.StartBps <= 0 {
		return nvencSource{}, errors.New("nvenc: #bitrate=<bps> is required and must be positive")
	}

	if v := query.Get("fps"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n <= 0 {
			return nvencSource{}, fmt.Errorf("nvenc: #fps=%q must be a positive integer", v)
		}
		src.FPS = n
	}
	if v := query.Get("gop"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n <= 0 {
			return nvencSource{}, fmt.Errorf("nvenc: #gop=%q must be a positive integer", v)
		}
		src.GOP = n
	}

	switch strings.ToLower(query.Get("codec")) {
	case "":
		// default, already set above
	case "h265", "hevc":
		src.Codec = pkgnvenc.CodecH265
	case "h264":
		src.Codec = pkgnvenc.CodecH264
	default:
		return nvencSource{}, fmt.Errorf("nvenc: unknown #codec=%q (want h264 or h265/hevc)", query.Get("codec"))
	}

	switch strings.ToUpper(query.Get("rc")) {
	case "":
		// default, already set above
	case "VBR", "CBR":
		src.RateControl = strings.ToUpper(query.Get("rc"))
	default:
		return nvencSource{}, fmt.Errorf("nvenc: unknown #rc=%q (want VBR or CBR)", query.Get("rc"))
	}

	widthStr, heightStr := query.Get("width"), query.Get("height")
	if (widthStr == "") != (heightStr == "") {
		return nvencSource{}, errors.New("nvenc: #width and #height must be given together or not at all")
	}
	if widthStr != "" {
		w, errW := strconv.Atoi(widthStr)
		h, errH := strconv.Atoi(heightStr)
		if errW != nil || errH != nil || w <= 0 || h <= 0 {
			return nvencSource{}, fmt.Errorf("nvenc: #width=%q #height=%q must both be positive integers", widthStr, heightStr)
		}
		src.OutWidth, src.OutHeight = w, h
	}

	return src, nil
}
