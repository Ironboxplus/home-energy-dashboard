package mkv

import (
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// Real Agent DVR recordings, kept outside git under .handfree-output.
var mediaDirs = []string{
	"../../../../../.handfree-output/visit-continue/media-real",
	"../../../../../.handfree-output/nvenc-go2rtc/media",
}

func realFiles(t *testing.T) []string {
	t.Helper()
	var files []string
	for _, dir := range mediaDirs {
		m, _ := filepath.Glob(filepath.Join(dir, "*.mkv"))
		files = append(files, m...)
	}
	if len(files) == 0 {
		t.Skip("real recordings not present")
	}
	return files
}

// keyframeTimesMs asks ffprobe for the video keyframe presentation times and the
// number of video packets from the first keyframe on (a recording may start mid-GOP).
func keyframeTimesMs(t *testing.T, path string) (key []int64, frames int) {
	t.Helper()
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Skip("ffprobe not on PATH")
	}
	out, err := exec.Command(ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", path).Output()
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		ts, flags, _ := strings.Cut(strings.TrimSpace(line), ",")
		if strings.HasPrefix(flags, "K") || len(key) > 0 {
			frames++
		}
		if strings.HasPrefix(flags, "K") {
			v, _ := strconv.ParseFloat(ts, 64)
			key = append(key, int64(math.Round(v*1000)))
		}
	}
	return key, frames
}

func openReal(t *testing.T, path string) (*File, *os.File) {
	t.Helper()
	fh, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { fh.Close() })
	st, _ := fh.Stat()
	f, err := Open(fh, st.Size())
	if err != nil {
		t.Fatalf("%s: %v", path, err)
	}
	return f, fh
}

func TestCuesMatchFFprobeKeyframes(t *testing.T) {
	for _, path := range realFiles(t) {
		if st, _ := os.Stat(path); st.Size() > 100<<20 {
			continue // the 15 minute file is covered by the packet count test
		}
		want, _ := keyframeTimesMs(t, path)
		f, _ := openReal(t, path)
		if len(f.Cues) != len(want) {
			t.Fatalf("%s: %d cues, ffprobe sees %d keyframes", filepath.Base(path), len(f.Cues), len(want))
		}
		for i, c := range f.Cues {
			if d := c.TimeMs - want[i]; d < -1 || d > 1 {
				t.Fatalf("%s: cue %d at %d ms, keyframe at %d ms", filepath.Base(path), i, c.TimeMs, want[i])
			}
		}
	}
}

// A copy cut short has no Cues (and a torn last Cluster): the header scan must
// list exactly the Clusters that begin before the cut.
func TestScanWithoutCuesMatchesCues(t *testing.T) {
	for _, path := range realFiles(t) {
		f, fh := openReal(t, path)
		_, first, _ := f.topLevel()
		if scanned := f.scanClusters(first); len(scanned) != len(f.Cues) || scanned[len(scanned)-1] != f.Cues[len(f.Cues)-1] {
			t.Fatalf("%s: full-file scan found %d clusters, Cues %d", filepath.Base(path), len(scanned), len(f.Cues))
		}
		if f.size > 100<<20 {
			continue // too big to copy
		}
		cut := (f.Cues[len(f.Cues)-1].Offset + f.size) / 2 // inside the last Cluster
		short := filepath.Join(t.TempDir(), "short.mkv")
		out, _ := os.Create(short)
		if _, err := io.Copy(out, io.NewSectionReader(fh, 0, cut)); err != nil {
			t.Fatal(err)
		}
		out.Close()
		g, _ := openReal(t, short)
		if len(g.Cues) != len(f.Cues) {
			t.Fatalf("%s: scan found %d clusters, Cues %d", filepath.Base(path), len(g.Cues), len(f.Cues))
		}
		for i := range g.Cues {
			if g.Cues[i] != f.Cues[i] {
				t.Fatalf("%s: cluster %d: scan %+v, cues %+v", filepath.Base(path), i, g.Cues[i], f.Cues[i])
			}
		}
		if g.size == f.size {
			t.Fatal("copy was not truncated")
		}
	}
}

func TestPacketsFromEveryClusterCountMatchesFFprobe(t *testing.T) {
	for _, path := range realFiles(t) {
		_, frames := keyframeTimesMs(t, path)
		f, _ := openReal(t, path)
		d := f.Packets(0)
		got := 0
		for {
			p, err := d.ReadPacket()
			if err == io.EOF {
				break
			}
			if err != nil {
				t.Fatal(err)
			}
			if p.TrackNumber == f.Video.Number {
				got++
			}
		}
		if got != frames {
			t.Fatalf("%s: %d video packets, ffprobe %d", filepath.Base(path), got, frames)
		}
	}
}

func TestFindLandsOnClusterAtOrBefore(t *testing.T) {
	f, _ := openReal(t, realFiles(t)[0])
	last := f.Cues[len(f.Cues)-1]
	if got := f.Find(last.TimeMs + 500); f.Cues[got] != last {
		t.Fatalf("seek past last: %+v", f.Cues[got])
	}
	mid := f.Cues[len(f.Cues)/2]
	if got := f.Find(mid.TimeMs - 1); f.Cues[got].TimeMs >= mid.TimeMs {
		t.Fatalf("seek before cluster picked %+v", f.Cues[got])
	}
	if f.Find(-5) != 0 {
		t.Fatal("seek before start")
	}
}

type guardedMKVReader struct {
	data     []byte
	maxRead  int
	overRead bool
}

func (g *guardedMKVReader) ReadAt(p []byte, off int64) (int, error) {
	if len(p) > g.maxRead {
		g.overRead = true
		return 0, io.EOF
	}
	if off < 0 || off >= int64(len(g.data)) {
		return 0, io.EOF
	}
	n := copy(p, g.data[off:])
	if n < len(p) {
		return n, io.EOF
	}
	return n, nil
}

// Regression test for M4: SeekHead and Cues must reject declared sizes beyond
// 16 MiB or remaining file size BEFORE allocating the buffer in c.readFull.
func TestReaderRejectsOversizedSeekHeadAndCuesBeforeAllocating(t *testing.T) {
	// VINT encoding of (16<<20) + 1024 = 0x01000400 in 4-byte EBML VINT: 0x11 0x00 0x04 0x00
	oversizedVint := []byte{0x11, 0x00, 0x04, 0x00}
	const virtualSize = (16 << 20) + 4096

	t.Run("oversized SeekHead", func(t *testing.T) {
		var buf []byte
		buf = append(buf, 0x1A, 0x45, 0xDF, 0xA3, 0x80)           // EBML size 0
		buf = append(buf, 0x18, 0x53, 0x80, 0x67, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF) // Segment unknown size
		buf = append(buf, 0x11, 0x4D, 0x9B, 0x74)                 // SeekHead ID
		buf = append(buf, oversizedVint...)                       // declared size > 16 MiB

		r := &guardedMKVReader{data: buf, maxRead: 64 << 10}
		f := &File{r: r, size: virtualSize}
		_, _, err := f.topLevel()
		if err == nil {
			t.Fatal("topLevel accepted oversized SeekHead")
		}
		if r.overRead {
			t.Fatal("topLevel allocated and attempted readFull for >16 MiB SeekHead")
		}
	})

	t.Run("oversized Cues", func(t *testing.T) {
		var buf []byte
		buf = append(buf, 0x1C, 0x53, 0xBB, 0x6B) // Cues ID
		buf = append(buf, oversizedVint...)       // declared size > 16 MiB

		r := &guardedMKVReader{data: buf, maxRead: 64 << 10}
		f := &File{r: r, size: virtualSize, Video: &TrackInfo{Number: 1}}
		cues := f.readCues(0)
		if cues != nil {
			t.Fatalf("readCues returned %v for oversized Cues", cues)
		}
		if r.overRead {
			t.Fatal("readCues allocated and attempted readFull for >16 MiB Cues")
		}
	})
}
