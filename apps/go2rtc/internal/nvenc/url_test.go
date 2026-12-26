package nvenc

// url_test.go is real black-box/white-box coverage of parseNvencURL --
// PLAN_GO2RTC.md WP3b's own testing section: this file has no cgo/nvenc
// build constraint, so these tests run on any machine, including this one
// with no cgo toolchain at all.

import "testing"

func TestParseNvencURL_RequiresNvencPrefix(t *testing.T) {
	_, err := parseNvencURL("rtsp://127.0.0.1:8554/cam158#bitrate=4000000")
	if err == nil {
		t.Fatalf("expected an error for a URL missing the nvenc: prefix")
	}
}

func TestParseNvencURL_RequiresSourceURL(t *testing.T) {
	_, err := parseNvencURL("nvenc:#bitrate=4000000")
	if err == nil {
		t.Fatalf("expected an error for a missing source RTSP URL")
	}
}

func TestParseNvencURL_RequiresPositiveBitrate(t *testing.T) {
	cases := []string{
		"nvenc:rtsp://127.0.0.1:8554/cam158",
		"nvenc:rtsp://127.0.0.1:8554/cam158#bitrate=0",
		"nvenc:rtsp://127.0.0.1:8554/cam158#bitrate=-1",
		"nvenc:rtsp://127.0.0.1:8554/cam158#bitrate=notanumber",
	}
	for _, rawURL := range cases {
		if _, err := parseNvencURL(rawURL); err == nil {
			t.Fatalf("%q: expected an error, #bitrate is required and must be a positive integer", rawURL)
		}
	}
}

func TestParseNvencURL_MinimalURL_AppliesAllDefaults(t *testing.T) {
	src, err := parseNvencURL("nvenc:rtsp://127.0.0.1:8554/cam158#bitrate=4000000")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := nvencSource{
		SourceURL:   "rtsp://127.0.0.1:8554/cam158",
		StartBps:    4_000_000,
		FPS:         25,
		GOP:         50,
		Codec:       "h265",
		RateControl: "VBR",
	}
	if src != want {
		t.Fatalf("got %+v, want %+v", src, want)
	}
}

func TestParseNvencURL_AllOptionsOverrideDefaults(t *testing.T) {
	rawURL := "nvenc:rtsp://127.0.0.1:8554/cam158#bitrate=2500000#fps=15#gop=30#codec=h264#rc=CBR#width=1280#height=720"
	src, err := parseNvencURL(rawURL)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := nvencSource{
		SourceURL:   "rtsp://127.0.0.1:8554/cam158",
		StartBps:    2_500_000,
		FPS:         15,
		GOP:         30,
		Codec:       "h264",
		RateControl: "CBR",
		OutWidth:    1280,
		OutHeight:   720,
	}
	if src != want {
		t.Fatalf("got %+v, want %+v", src, want)
	}
}

func TestParseNvencURL_CodecAliasesNormalize(t *testing.T) {
	cases := map[string]string{
		"h265": "h265",
		"hevc": "h265",
		"h264": "h264",
	}
	for alias, want := range cases {
		src, err := parseNvencURL("nvenc:rtsp://x#bitrate=1000000#codec=" + alias)
		if err != nil {
			t.Fatalf("codec=%s: unexpected error: %v", alias, err)
		}
		if src.Codec != want {
			t.Fatalf("codec=%s: got %q, want %q", alias, src.Codec, want)
		}
	}
}

func TestParseNvencURL_UnknownCodecRejected(t *testing.T) {
	_, err := parseNvencURL("nvenc:rtsp://x#bitrate=1000000#codec=mpeg2")
	if err == nil {
		t.Fatalf("expected an error for an unknown codec")
	}
}

func TestParseNvencURL_UnknownRateControlRejected(t *testing.T) {
	_, err := parseNvencURL("nvenc:rtsp://x#bitrate=1000000#rc=CQP")
	if err == nil {
		t.Fatalf("expected an error for an unknown rate control mode")
	}
}

func TestParseNvencURL_RateControlCaseInsensitive(t *testing.T) {
	src, err := parseNvencURL("nvenc:rtsp://x#bitrate=1000000#rc=cbr")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if src.RateControl != "CBR" {
		t.Fatalf("got %q, want CBR", src.RateControl)
	}
}

func TestParseNvencURL_WidthWithoutHeightRejected(t *testing.T) {
	_, err := parseNvencURL("nvenc:rtsp://x#bitrate=1000000#width=1280")
	if err == nil {
		t.Fatalf("expected an error: #width without #height must be rejected")
	}
}

func TestParseNvencURL_HeightWithoutWidthRejected(t *testing.T) {
	_, err := parseNvencURL("nvenc:rtsp://x#bitrate=1000000#height=720")
	if err == nil {
		t.Fatalf("expected an error: #height without #width must be rejected")
	}
}

func TestParseNvencURL_NonPositiveWidthHeightRejected(t *testing.T) {
	cases := []string{
		"nvenc:rtsp://x#bitrate=1000000#width=0#height=720",
		"nvenc:rtsp://x#bitrate=1000000#width=1280#height=0",
		"nvenc:rtsp://x#bitrate=1000000#width=-1#height=720",
	}
	for _, rawURL := range cases {
		if _, err := parseNvencURL(rawURL); err == nil {
			t.Fatalf("%q: expected an error for non-positive width/height", rawURL)
		}
	}
}

func TestParseNvencURL_NonPositiveFPSOrGOPRejected(t *testing.T) {
	cases := []string{
		"nvenc:rtsp://x#bitrate=1000000#fps=0",
		"nvenc:rtsp://x#bitrate=1000000#fps=-5",
		"nvenc:rtsp://x#bitrate=1000000#gop=0",
	}
	for _, rawURL := range cases {
		if _, err := parseNvencURL(rawURL); err == nil {
			t.Fatalf("%q: expected an error for non-positive fps/gop", rawURL)
		}
	}
}

func TestParseNvencURL_SourceURLPreservesQueryStringOfItsOwn(t *testing.T) {
	// The base RTSP URL itself may have its own '?' query (e.g. an ONVIF
	// profile token) -- only '#' introduces nvenc's own option block, so a
	// literal '?' in the source URL must survive untouched.
	src, err := parseNvencURL("nvenc:rtsp://127.0.0.1:8554/cam158?profile=1#bitrate=1000000")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if src.SourceURL != "rtsp://127.0.0.1:8554/cam158?profile=1" {
		t.Fatalf("got SourceURL=%q", src.SourceURL)
	}
}
