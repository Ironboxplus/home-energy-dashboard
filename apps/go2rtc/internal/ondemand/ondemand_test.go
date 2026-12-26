package ondemand

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/AlexxIT/go2rtc/internal/ondemand/mkv"
)

// Real Agent DVR recordings, kept outside git under .handfree-output.
var mediaDirs = []string{
	"../../../../.handfree-output/visit-continue/media-real",
	"../../../../.handfree-output/nvenc-go2rtc/media",
}

func realFiles(t testing.TB) []string {
	t.Helper()
	var files []string
	for _, dir := range mediaDirs {
		m, _ := filepath.Glob(filepath.Join(dir, "*.mkv"))
		files = append(files, m...)
	}
	sort.Strings(files)
	if len(files) < 3 {
		t.Skip("real recordings not present")
	}
	return files
}

func smallFiles(t testing.TB) []string {
	var small []string
	for _, f := range realFiles(t) {
		if st, _ := os.Stat(f); st.Size() < 20<<20 {
			small = append(small, f)
		}
	}
	return small
}

func bigFile(t testing.TB) string {
	for _, f := range realFiles(t) {
		if st, _ := os.Stat(f); st.Size() > 100<<20 {
			return f
		}
	}
	t.Skip("15 minute recording not present")
	return ""
}

// countFile is a real file that counts the bytes read from it.
type countFile struct {
	*os.File
	size uint64
	read atomic.Int64
}

func (f *countFile) Size() uint64 { return f.size }
func (f *countFile) ReadAt(p []byte, off int64) (int, error) {
	n, err := f.File.ReadAt(p, off)
	f.read.Add(int64(n))
	return n, err
}

func item(path string, files *[]*countFile) Item {
	return Item{Key: "rec:" + filepath.Base(path), Open: func() (File, error) {
		fh, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		st, _ := fh.Stat()
		f := &countFile{File: fh, size: uint64(st.Size())}
		if files != nil {
			*files = append(*files, f)
		}
		return f, nil
	}}
}

type PartRec struct {
	Index                  int
	Key                    string
	MediaStartMs, SourceMs int64
	SegmentsBefore         int
}

// collector is a Sink that keeps everything it is given.
type collector struct {
	sync.Mutex
	Mime    string
	InitSeg []byte
	Segs    [][]byte
	Parts   []PartRec
	OnSeg   func(n int)
}

func (c *collector) Init(mime string, init []byte) error {
	c.Lock()
	defer c.Unlock()
	c.Mime, c.InitSeg = mime, init
	return nil
}

func (c *collector) Part(index int, key string, mediaStartMs, sourceStartMs int64) error {
	c.Lock()
	defer c.Unlock()
	c.Parts = append(c.Parts, PartRec{index, key, mediaStartMs, sourceStartMs, len(c.Segs)})
	return nil
}

func (c *collector) Segment(data []byte) error {
	c.Lock()
	c.Segs = append(c.Segs, data)
	n := len(c.Segs)
	c.Unlock()
	if c.OnSeg != nil {
		c.OnSeg(n)
	}
	return nil
}

// probe is what ffprobe reports about the assembled stream.
type Probe struct {
	VideoDts, AudioDts []int64
	VideoKey           []bool
}

func (c *collector) Probe(t testing.TB) Probe {
	t.Helper()
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Skip("ffprobe not on PATH")
	}
	path := filepath.Join(t.TempDir(), "out.mp4")
	data := append([]byte(nil), c.InitSeg...)
	for _, s := range c.Segs {
		data = append(data, s...)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(ffprobe, "-v", "error", "-show_entries", "packet=stream_index,dts,flags", "-of", "csv=p=0", path).Output()
	if err != nil {
		t.Fatalf("ffprobe: %v", err)
	}
	var p Probe
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		f := strings.Split(strings.TrimSpace(line), ",")
		if len(f) < 3 {
			continue
		}
		dts, _ := strconv.ParseInt(f[1], 10, 64)
		if f[0] == "0" {
			p.VideoDts = append(p.VideoDts, dts)
			p.VideoKey = append(p.VideoKey, strings.HasPrefix(f[2], "K"))
		} else {
			p.AudioDts = append(p.AudioDts, dts)
		}
	}
	return p
}

// sourceCounts reads a recording the way the stream will: from the first
// keyframe Cluster on, returning the video and audio packet counts.
func sourceCounts(t testing.TB, path string, fromCluster int) (video, audio int) {
	t.Helper()
	fh, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer fh.Close()
	st, _ := fh.Stat()
	mf, err := mkv.Open(fh, st.Size())
	if err != nil {
		t.Fatal(err)
	}
	d := mf.Packets(fromCluster)
	for {
		p, err := d.ReadPacket()
		if err != nil {
			return
		}
		switch {
		case p.TrackNumber == mf.Video.Number:
			video++
		case mf.Audio != nil && p.TrackNumber == mf.Audio.Number && p.TimestampMs >= mf.Cues[fromCluster].TimeMs:
			audio++
		}
	}
}

func RunAll(t testing.TB, req Request) *collector {
	t.Helper()
	req.Credit = NewCredit(1 << 40)
	c := &collector{}
	if err := Run(context.Background(), req, c); err != nil {
		t.Fatalf("Run: %v", err)
	}
	return c
}

func requireSteady(t testing.TB, dts []int64, step int64) {
	t.Helper()
	for i := 1; i < len(dts); i++ {
		if dts[i]-dts[i-1] != step {
			t.Fatalf("sample %d: dts step %d, want %d", i, dts[i]-dts[i-1], step)
		}
	}
}

func TestCopyFromStart(t *testing.T) {
	path := smallFiles(t)[2]
	c := RunAll(t, Request{Items: []Item{item(path, nil)}, Speed: 1})
	wantV, wantA := sourceCounts(t, path, 0)
	p := c.Probe(t)
	if len(p.VideoDts) != wantV {
		t.Fatalf("%d video samples out, %d in", len(p.VideoDts), wantV)
	}
	if len(p.AudioDts) != wantA {
		t.Fatalf("%d audio samples out, %d in", len(p.AudioDts), wantA)
	}
	requireSteady(t, p.VideoDts, frameTicks)
	if p.VideoDts[0] != 0 || !p.VideoKey[0] {
		t.Fatalf("first video sample dts %d key %v", p.VideoDts[0], p.VideoKey[0])
	}
	if len(c.Parts) != 1 || c.Parts[0].MediaStartMs != 0 || c.Parts[0].SegmentsBefore != 0 {
		t.Fatalf("parts %+v", c.Parts)
	}
	if !strings.HasPrefix(c.Mime, `video/mp4; codecs="hvc1.`) || !strings.HasSuffix(c.Mime, `,mp4a.40.2"`) {
		t.Fatalf("mime %q", c.Mime)
	}
}

func TestCopyFromTheMiddleLandsOnTheKeyframeBefore(t *testing.T) {
	path := smallFiles(t)[2]
	fh, _ := os.Open(path)
	st, _ := fh.Stat()
	mf, _ := mkv.Open(fh, st.Size())
	fh.Close()
	start := mf.Cues[3].TimeMs + 900 // inside the fourth Cluster
	c := RunAll(t, Request{Items: []Item{item(path, nil)}, StartMs: start, Speed: 1})
	wantV, _ := sourceCounts(t, path, 3)
	p := c.Probe(t)
	if len(p.VideoDts) != wantV {
		t.Fatalf("%d video samples out, %d in from cluster 3", len(p.VideoDts), wantV)
	}
	if c.Parts[0].SourceMs != mf.Cues[3].TimeMs || c.Parts[0].MediaStartMs != 0 {
		t.Fatalf("part %+v, want source %d at media 0", c.Parts[0], mf.Cues[3].TimeMs)
	}
	requireSteady(t, p.VideoDts, frameTicks)
}

func TestCopyAcrossThreeFilesIsContinuous(t *testing.T) {
	files := smallFiles(t)[:3]
	var items []Item
	var wantV int
	for _, f := range files {
		items = append(items, item(f, nil))
		v, _ := sourceCounts(t, f, 0)
		wantV += v
	}
	c := RunAll(t, Request{Items: items, Speed: 1})
	p := c.Probe(t)
	if len(p.VideoDts) != wantV {
		t.Fatalf("%d video samples out, %d in", len(p.VideoDts), wantV)
	}
	requireSteady(t, p.VideoDts, frameTicks) // also across both joins
	if len(c.Parts) != 3 {
		t.Fatalf("parts %+v", c.Parts)
	}
	for i := 1; i < 3; i++ {
		prev, cur := c.Parts[i-1], c.Parts[i]
		if cur.Index != i || cur.MediaStartMs <= prev.MediaStartMs || cur.SegmentsBefore == 0 {
			t.Fatalf("part %d %+v after %+v", i, cur, prev)
		}
	}
	// Each item starts one frame after the previous one's last frame.
	n0, _ := sourceCounts(t, files[0], 0)
	if want := int64(n0) * frameTicks * 1000 / videoRate; c.Parts[1].MediaStartMs != want {
		t.Fatalf("second item at %d ms, want %d", c.Parts[1].MediaStartMs, want)
	}
}

func TestSegmentsStayWithinTheFrameLimit(t *testing.T) {
	c := RunAll(t, Request{Items: []Item{item(smallFiles(t)[1], nil)}, Speed: 1})
	for i, s := range c.Segs {
		if len(s) > 1<<20 {
			t.Fatalf("segment %d is %d bytes", i, len(s))
		}
	}
}

// With no credit left the stream stops reading; more credit lets it go on.
func TestCreditGatesReading(t *testing.T) {
	var opened []*countFile
	req := Request{Items: []Item{item(smallFiles(t)[2], &opened)}, Speed: 1, Credit: NewCredit(10_000)}
	c := &collector{}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- Run(ctx, req, c) }()

	<-req.Credit.Parked()
	first := opened[0].read.Load()
	c.Lock()
	segs1 := len(c.Segs)
	c.Unlock()
	if first >= int64(opened[0].size)/2 {
		t.Fatalf("read %d of %d bytes with only 10 s allowed", first, opened[0].size)
	}

	req.Credit.Grant(20_000)
	<-req.Credit.Parked()
	second := opened[0].read.Load()
	c.Lock()
	segs2 := len(c.Segs)
	c.Unlock()
	if second <= first || segs2 <= segs1 {
		t.Fatalf("granting credit did not move the stream: bytes %d -> %d, segments %d -> %d", first, second, segs1, segs2)
	}

	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("Run returned %v", err)
	}
	if opened[0].read.Load() != second {
		t.Fatal("read after being parked")
	}
}

func TestStopReleasesWithinASecond(t *testing.T) {
	var opened []*countFile
	req := Request{Items: []Item{item(smallFiles(t)[2], &opened)}, Speed: 1, Credit: NewCredit(5_000)}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- Run(ctx, req, &collector{}) }()
	<-req.Credit.Parked()
	start := time.Now()
	cancel()
	<-done
	if took := time.Since(start); took > time.Second {
		t.Fatalf("stopped after %v", took)
	}
	if err := opened[0].File.Close(); err == nil {
		t.Fatal("the recording was still open after the stream ended")
	}
}

func TestTwoStreamsRunSideBySide(t *testing.T) {
	files := smallFiles(t)
	var wg sync.WaitGroup
	results := make([]*collector, 2)
	for i := range results {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i] = RunAll(t, Request{Items: []Item{item(files[i], nil)}, Speed: 1})
		}()
	}
	wg.Wait()
	for i, c := range results {
		want, _ := sourceCounts(t, files[i], 0)
		if got := len(c.Probe(t).VideoDts); got != want {
			t.Fatalf("stream %d: %d video samples, want %d", i, got, want)
		}
	}
}

func TestFifteenMinuteFileFromTenMinutesInCopy(t *testing.T) {
	path := bigFile(t)
	credit := NewCredit(10_000)
	c := &collector{}
	first := make(chan time.Duration, 1)
	start := time.Now()
	c.OnSeg = func(n int) {
		if n == 1 {
			first <- time.Since(start)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Request{Items: []Item{item(path, nil)}, StartMs: 600_000, Speed: 1, Credit: credit}, c)
	}()
	d := <-first
	<-credit.Parked()
	cancel()
	<-done
	t.Logf("first segment after %v; started at source %d ms", d, c.Parts[0].SourceMs)
	if d > 2*time.Second {
		t.Fatalf("first segment took %v", d)
	}
	if c.Parts[0].SourceMs < 595_000 || c.Parts[0].SourceMs > 600_000 {
		t.Fatalf("started at %d ms", c.Parts[0].SourceMs)
	}
}

func TestUnknownItemAndBusy(t *testing.T) {
	missing := Item{Key: "rec:x", Open: func() (File, error) { return nil, os.ErrNotExist }}
	if err := Run(context.Background(), Request{Items: []Item{missing}, Speed: 1, Credit: NewCredit(1)}, &collector{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing file: %v", err)
	}
	for range maxH264 {
		h264Slots <- struct{}{}
	}
	defer func() {
		for range maxH264 {
			<-h264Slots
		}
	}()
	err := Run(context.Background(), Request{Items: []Item{item(smallFiles(t)[0], nil)}, H264: true, Speed: 1, Credit: NewCredit(1)}, &collector{})
	if !errors.Is(err, ErrBusy) {
		t.Fatalf("with every GPU slot taken: %v", err)
	}
}

type dropAwareTestEncoder struct {
	dropBefore int64
	pending    []struct {
		au    []byte
		ptsUs int64
		key   bool
	}
	flushed bool
}

func (e *dropAwareTestEncoder) Send(data []byte, pts int64, key bool) (bool, error) {
	if pts < e.dropBefore {
		return false, nil
	}
	e.pending = append(e.pending, struct {
		au    []byte
		ptsUs int64
		key   bool
	}{
		au:    fakeAnnexBH264IDR,
		ptsUs: pts * 100 / 9,
		key:   true,
	})
	return false, nil
}

func (e *dropAwareTestEncoder) Next() (au []byte, ptsUs int64, key, ok bool, err error) {
	if len(e.pending) == 0 {
		if e.flushed {
			return nil, 0, false, false, io.EOF
		}
		return nil, 0, false, false, nil
	}
	item := e.pending[0]
	e.pending = e.pending[1:]
	return item.au, item.ptsUs, item.key, true, nil
}

func (e *dropAwareTestEncoder) Flush() error { e.flushed = true; return nil }
func (e *dropAwareTestEncoder) Close()       {}

func buildLongSingleClusterMKV(durationMs int64) []byte {
	ebmlHeader := ebmlElem([]byte{0x1A, 0x45, 0xDF, 0xA3}, []byte{0x42, 0x86, 0x81, 0x01})
	info := ebmlElem([]byte{0x15, 0x49, 0xA9, 0x66},
		ebmlElem([]byte{0x2A, 0xD7, 0xB1}, []byte{0x0F, 0x42, 0x40}), // 1ms timecode scale
	)
	videoEntry := ebmlElem([]byte{0xAE}, bytes.Join([][]byte{
		ebmlElem([]byte{0xD7}, []byte{1}),
		ebmlElem([]byte{0x83}, []byte{1}),
		ebmlElem([]byte{0x86}, []byte("V_MPEGH/ISO/HEVC")),
		ebmlElem([]byte{0x63, 0xA2}, minimalHVCC()),
	}, nil))
	tracks := ebmlElem([]byte{0x16, 0x54, 0xAE, 0x6B}, videoEntry)

	hevcFrame := []byte{0x00, 0x00, 0x00, 0x04, 0x26, 0x01, 0xAA, 0xBB}
	blocks := [][]byte{ebmlElem([]byte{0xE7}, []byte{0})}
	for ts := int64(0); ts <= durationMs; ts += 67 {
		flags := byte(0x00)
		if ts == 0 {
			flags = 0x80
		}
		blocks = append(blocks, simpleBlock(1, int16(ts), flags, hevcFrame))
	}
	cluster := ebmlElem([]byte{0x1F, 0x43, 0xB6, 0x75}, bytes.Join(blocks, nil))
	seg := ebmlElem([]byte{0x18, 0x53, 0x80, 0x67}, bytes.Join([][]byte{info, tracks, cluster}, nil))
	return append(ebmlHeader, seg...)
}

// TestH264SeekOffsetExceedingInitialCreditDoesNotDeadlock reproduces the
// pre-roll credit deadlock: seeking 12s into a keyframe cluster with only 10s
// of initialCredit must not call Credit.wait on pre-roll frames that precede
// dropTicks (before baseSet becomes true).
func TestH264SeekOffsetExceedingInitialCreditDoesNotDeadlock(t *testing.T) {
	raw := buildLongSingleClusterMKV(15_000)

	prev := OpenEncoder
	OpenEncoder = func(hvcc []byte, speed int, dropBefore int64) (Encoder, error) {
		return &dropAwareTestEncoder{dropBefore: dropBefore}, nil
	}
	t.Cleanup(func() { OpenEncoder = prev })

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	sink := &collector{}
	req := Request{
		Items: []Item{{
			Key: "rec:long-gop",
			Open: func() (File, error) {
				return &memFile{Reader: bytes.NewReader(raw), size: uint64(len(raw))}, nil
			},
		}},
		StartMs: 12_000,
		H264:    true,
		Speed:   1,
		Credit:  NewCredit(10_000),
	}
	if err := Run(ctx, req, sink); err != nil {
		t.Fatalf("H264 seek > initialCredit failed or deadlocked: %v", err)
	}
	if len(sink.InitSeg) == 0 || len(sink.Segs) == 0 {
		t.Fatalf("expected non-empty init and segments, got init=%d segs=%d", len(sink.InitSeg), len(sink.Segs))
	}
	if len(sink.Parts) != 1 || sink.Parts[0].SourceMs != 12_000 || sink.Parts[0].MediaStartMs != 0 {
		t.Fatalf("unexpected parts %+v, want source=12000 mediaStart=0", sink.Parts)
	}
}
