package ondemand

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/AlexxIT/go2rtc/internal/ondemand/mp4r"
)

// A real opera recording (H.264 High with B-frames, AAC stereo).
func operaFile(t testing.TB) string {
	t.Helper()
	m, _ := filepath.Glob("../../../../.handfree-output/opera-real/*/*/*.mp4")
	if len(m) == 0 {
		t.Skip("opera recording not present")
	}
	return m[0]
}

func ffprobeCount(t testing.TB, path, stream string) (packets, keys int) {
	t.Helper()
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Skip("ffprobe not on PATH")
	}
	out, err := exec.Command(ffprobe, "-v", "error", "-select_streams", stream, "-show_entries", "packet=flags", "-of", "csv=p=0", path).Output()
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Fields(string(out)) {
		packets++
		if strings.HasPrefix(line, "K") {
			keys++
		}
	}
	return
}

func TestMP4TablesMatchFFprobe(t *testing.T) {
	path := operaFile(t)
	fh, _ := os.Open(path)
	defer fh.Close()
	st, _ := fh.Stat()
	mf, err := mp4r.Open(fh, st.Size())
	if err != nil {
		t.Fatal(err)
	}
	for stream, track := range map[string]*mp4r.Track{"v:0": mf.Video, "a:0": mf.Audio} {
		packets, keys := ffprobeCount(t, path, stream)
		got := 0
		for _, s := range track.Samples {
			if s.Key {
				got++
			}
		}
		if len(track.Samples) != packets || (stream == "v:0" && got != keys) {
			t.Fatalf("%s: %d samples %d keys, ffprobe %d / %d", stream, len(track.Samples), got, packets, keys)
		}
	}
	i := mf.Video.Find(1_200_000)
	if s := mf.Video.Samples[i]; !s.Key || mf.Video.SourceMs(s) > 1_200_000 || mf.Video.SourceMs(s) < 1_190_000 {
		t.Fatalf("seek to 20 min landed on %+v (%d ms)", s, mf.Video.SourceMs(s))
	}
}

func TestMP4CopyDecodesCleanlyAndKeepsEverySample(t *testing.T) {
	path := operaFile(t)
	c := RunAll(t, Request{Items: []Item{item(path, nil)}, Speed: 1})
	vPackets, _ := ffprobeCount(t, path, "v:0")
	aPackets, _ := ffprobeCount(t, path, "a:0")
	p := c.Probe(t)
	if len(p.VideoDts) != vPackets || len(p.AudioDts) != aPackets {
		t.Fatalf("out %d video %d audio, in %d / %d", len(p.VideoDts), len(p.AudioDts), vPackets, aPackets)
	}
	if !strings.HasPrefix(c.Mime, `video/mp4; codecs="avc1.`) || !strings.HasSuffix(c.Mime, `,mp4a.40.2"`) {
		t.Fatalf("mime %q", c.Mime)
	}
	// A real decode of the result: no errors from the demuxer or the decoder.
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg not on PATH")
	}
	out := filepath.Join(t.TempDir(), "out.mp4")
	data := append([]byte(nil), c.InitSeg...)
	for _, s := range c.Segs {
		data = append(data, s...)
	}
	if err := os.WriteFile(out, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if msg, _ := exec.Command(ffmpeg, "-v", "error", "-i", out, "-f", "null", "-").CombinedOutput(); len(msg) > 0 {
		t.Fatalf("decoding the stream: %s", msg)
	}
}

func TestMP4FromTwentyMinutesStartsQuickly(t *testing.T) {
	path := operaFile(t)
	credit := NewCredit(10_000)
	c := &collector{}
	first := make(chan time.Duration, 1)
	begin := time.Now()
	c.OnSeg = func(n int) {
		if n == 1 {
			first <- time.Since(begin)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Request{Items: []Item{item(path, nil)}, StartMs: 1_200_000, Speed: 1, Credit: credit}, c)
	}()
	d := <-first
	<-credit.Parked()
	cancel()
	<-done
	part := c.Parts[0]
	t.Logf("first segment after %v; source %d ms at media %d ms", d, part.SourceMs, part.MediaStartMs)
	if d > time.Second || part.SourceMs > 1_200_000 || part.SourceMs < 1_190_000 {
		t.Fatalf("first segment %v, source %d", d, part.SourceMs)
	}
}
