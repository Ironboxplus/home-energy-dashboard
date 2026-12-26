package audiotranscode

import "testing"

func TestParseAudiotranscodeURLDefaults(t *testing.T) {
	src, err := parseAudiotranscodeURL("audiotranscode:rtsp://127.0.0.1:8554/cam158")
	if err != nil {
		t.Fatal(err)
	}
	if src.SourceURL != "rtsp://127.0.0.1:8554/cam158" {
		t.Fatalf("SourceURL = %q", src.SourceURL)
	}
	if src.BitrateBps != defaultOpusBitrateBps {
		t.Fatalf("BitrateBps = %d, want default %d", src.BitrateBps, defaultOpusBitrateBps)
	}
}

func TestParseAudiotranscodeURLBitrateOverride(t *testing.T) {
	src, err := parseAudiotranscodeURL("audiotranscode:rtsp://127.0.0.1:8554/cam158#bitrate=48000")
	if err != nil {
		t.Fatal(err)
	}
	if src.BitrateBps != 48000 {
		t.Fatalf("BitrateBps = %d, want 48000", src.BitrateBps)
	}
}

func TestParseAudiotranscodeURLRejectsBadInput(t *testing.T) {
	cases := []string{
		"nvenc:rtsp://127.0.0.1:8554/cam158",
		"audiotranscode:",
		"audiotranscode:rtsp://127.0.0.1:8554/cam158#bitrate=0",
		"audiotranscode:rtsp://127.0.0.1:8554/cam158#bitrate=notanumber",
	}
	for _, c := range cases {
		if _, err := parseAudiotranscodeURL(c); err == nil {
			t.Fatalf("parseAudiotranscodeURL(%q): expected an error", c)
		}
	}
}
