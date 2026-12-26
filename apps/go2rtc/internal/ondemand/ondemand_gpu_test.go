//go:build cgo && nvenc

package ondemand_test

// Real NVDEC/NVENC on the local GPU, real recordings. Built with
// -tags nvenc (cross-compiled; see PLAN_ONDEMAND_PLAYBACK.md §3.9) and run
// next to the FFmpeg DLLs.

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/AlexxIT/go2rtc/internal/nvenc"
	"github.com/AlexxIT/go2rtc/internal/ondemand"
	"github.com/AlexxIT/go2rtc/internal/ondemand/mkv"
)

func TestH264Preview100AcrossFiles(t *testing.T) {
	files := ondemand.SmallFiles(t)[:3]
	var items []ondemand.Item
	var frames int
	for _, path := range files {
		items = append(items, ondemand.FileItem(path, nil))
		v, _ := ondemand.SourceCounts(t, path, 0)
		frames += v
	}
	c := h264(t, items, 0, 100)
	if len(c.Parts) != 3 {
		t.Fatalf("lost visits: %+v", c.Parts)
	}
	var end int64
	var kept int
	for _, seg := range c.Segs {
		for len(seg) > 0 {
			n := int(binary.BigEndian.Uint32(seg[:4]))
			if n < 8 || n > len(seg) {
				t.Fatal("bad fragment")
			}
			if string(seg[4:8]) == "moof" {
				at := bytes.Index(seg[:n], []byte("tfhd"))
				duration := int64(binary.BigEndian.Uint32(seg[at+12 : at+16]))
				at = bytes.Index(seg[:n], []byte("tfdt"))
				start := int64(binary.BigEndian.Uint64(seg[at+8 : at+16]))
				if start != end {
					t.Fatalf("buffer hole: %d after %d", start, end)
				}
				end = start + duration
				kept++
			}
			seg = seg[n:]
		}
	}
	if kept < 3 || kept > frames/10 {
		t.Fatalf("kept %d of %d source frames", kept, frames)
	}
	// The tail is retained, not truncated to the last keyframe of each file.
	want := int64(frames) * ondemand.FrameTicks / 100
	if end < want-900 || end > want+900 {
		t.Fatalf("duration ticks %d, want %d", end, want)
	}
	p := c.Probe(t)
	if len(p.AudioDts) != 0 || !p.VideoKey[0] {
		t.Fatal("preview audio or non-key start")
	}
	t.Logf("100x: %d source frames -> %d pictures, %dms, parts %+v", frames, kept, end*1000/90000, c.Parts)
}

func TestH264Preview100LongThroughput(t *testing.T) {
	path := ondemand.BigFile(t)
	start := time.Now()
	c := h264(t, []ondemand.Item{ondemand.FileItem(path, nil)}, 0, 100)
	wall := time.Since(start)
	v, _ := ondemand.SourceCounts(t, path, 0)
	seconds := float64(v) / 15
	p := c.Probe(t)
	if len(p.VideoDts) < 2 {
		t.Fatal("no preview pictures")
	}
	t.Logf("%.2fs source, wall %v, throughput %.1fx, %d pictures", seconds, wall, seconds/wall.Seconds(), len(p.VideoDts))
	if wall.Seconds() > seconds/100 {
		t.Fatalf("cannot sustain 100x: %v for %.2fs", wall, seconds)
	}
}

func h264(t *testing.T, items []ondemand.Item, start int64, speed int) *ondemand.Collector {
	t.Helper()
	c := &ondemand.Collector{}
	req := ondemand.Request{Items: items, StartMs: start, H264: true, Speed: speed, Credit: ondemand.NewCredit(1 << 40)}
	if err := ondemand.Run(context.Background(), req, c); err != nil {
		t.Fatalf("Run: %v", err)
	}
	return c
}

func within(t *testing.T, what string, got, want, slack int) {
	t.Helper()
	if got < want-slack || got > want+slack {
		t.Fatalf("%s: %d, want %d +-%d", what, got, want, slack)
	}
}

func TestH264FromStartFrameCountAndFirstFrame(t *testing.T) {
	path := ondemand.SmallFiles(t)[2]
	c := h264(t, []ondemand.Item{ondemand.FileItem(path, nil)}, 0, 1)
	srcV, srcA := ondemand.SourceCounts(t, path, 0)
	p := c.Probe(t)
	within(t, "video frames", len(p.VideoDts), srcV, 0)
	within(t, "audio packets", len(p.AudioDts), srcA, srcA/50+2)
	if !p.VideoKey[0] || p.VideoDts[0] != 0 {
		t.Fatalf("first frame dts %d key %v", p.VideoDts[0], p.VideoKey[0])
	}
	for i := 1; i < len(p.VideoDts); i++ {
		if d := p.VideoDts[i] - p.VideoDts[i-1]; d != ondemand.FrameTicks {
			t.Fatalf("frame %d: dts step %d", i, d)
		}
	}
	if c.Parts[0].MediaStartMs != 0 || c.Parts[0].SegmentsBefore != 0 {
		t.Fatalf("part %+v", c.Parts[0])
	}
	t.Logf("mime %s; EFULL resends so far: %d", c.Mime, nvenc.PacketFullCount())
}

func TestH264StartsExactlyBetweenKeyframes(t *testing.T) {
	path := ondemand.SmallFiles(t)[2]
	fh, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	st, _ := fh.Stat()
	mf, err := mkv.Open(fh, st.Size())
	fh.Close()
	if err != nil {
		t.Fatal(err)
	}
	ci := min(3, len(mf.Cues)-2) // start halfway between two keyframes
	start := (mf.Cues[ci].TimeMs + mf.Cues[ci+1].TimeMs) / 2
	c := h264(t, []ondemand.Item{ondemand.FileItem(path, nil)}, start, 1)
	p := c.Probe(t)
	if c.Parts[0].SourceMs != start || !p.VideoKey[0] {
		t.Fatalf("part %+v key %v, want source %d", c.Parts[0], p.VideoKey[0], start)
	}
	// The frames of the Cluster we start in, minus those before the start, at 15 fps.
	fromCluster, _ := ondemand.SourceCounts(t, path, ci)
	within(t, "frames from the start", len(p.VideoDts), fromCluster-int((start-mf.Cues[ci].TimeMs)*15/1000), 6)
	t.Logf("start %d ms between keyframes at %d and %d ms; EFULL resends so far: %d", start, mf.Cues[ci].TimeMs, mf.Cues[ci+1].TimeMs, nvenc.PacketFullCount())
}

func TestH264AcrossFilesIsContinuous(t *testing.T) {
	files := ondemand.SmallFiles(t)[:3]
	var items []ondemand.Item
	var want int
	for _, f := range files {
		items = append(items, ondemand.FileItem(f, nil))
		v, _ := ondemand.SourceCounts(t, f, 0)
		want += v
	}
	c := h264(t, items, 0, 1)
	p := c.Probe(t)
	within(t, "video frames", len(p.VideoDts), want, 3)
	for i := 1; i < len(p.VideoDts); i++ {
		if d := p.VideoDts[i] - p.VideoDts[i-1]; d != ondemand.FrameTicks {
			t.Fatalf("frame %d: dts step %d", i, d)
		}
	}
	t.Logf("EFULL resends so far: %d", nvenc.PacketFullCount())
	if len(c.Parts) != 3 || c.Parts[1].SegmentsBefore == 0 || c.Parts[2].MediaStartMs <= c.Parts[1].MediaStartMs {
		t.Fatalf("parts %+v", c.Parts)
	}
}

func TestH264Speeds(t *testing.T) {
	path := ondemand.SmallFiles(t)[2]
	srcV, _ := ondemand.SourceCounts(t, path, 0)
	for _, speed := range []int{4, 10} {
		c := h264(t, []ondemand.Item{ondemand.FileItem(path, nil)}, 0, speed)
		p := c.Probe(t)
		within(t, "frames", len(p.VideoDts), srcV/speed, 2)
		if len(p.AudioDts) != 0 || c.Mime != `video/mp4; codecs="avc1.`+c.Mime[len(`video/mp4; codecs="avc1.`):] {
			t.Fatalf("speed %d: audio %d mime %s", speed, len(p.AudioDts), c.Mime)
		}
		if !p.VideoKey[0] {
			t.Fatalf("speed %d: first frame is not a keyframe", speed)
		}
	}
}

func TestH264FifteenMinuteFileFromTenMinutes(t *testing.T) {
	path := ondemand.BigFile(t)
	credit := ondemand.NewCredit(10_000)
	c := &ondemand.Collector{}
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
		done <- ondemand.Run(ctx, ondemand.Request{Items: []ondemand.Item{ondemand.FileItem(path, nil)}, StartMs: 600_000, H264: true, Speed: 1, Credit: credit}, c)
	}()
	d := <-first
	<-credit.Parked()
	total := time.Since(start)
	cancel()
	<-done
	t.Logf("first segment after %v; 10 s of media ready after %v", d, total)
	if d > 2*time.Second {
		t.Fatalf("first segment took %v", d)
	}
	if c.Parts[0].SourceMs != 600_000 {
		t.Fatalf("started at %d ms", c.Parts[0].SourceMs)
	}
}

// How fast the GPU path runs (source seconds per wall second).
func TestH264Throughput(t *testing.T) {
	path := ondemand.BigFile(t)
	for _, speed := range []int{1, 10} {
		credit := ondemand.NewCredit(60_000)
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		start := time.Now()
		go func() {
			done <- ondemand.Run(ctx, ondemand.Request{Items: []ondemand.Item{ondemand.FileItem(path, nil)}, StartMs: 120_000, H264: true, Speed: speed, Credit: credit}, &ondemand.Collector{})
		}()
		<-credit.Parked()
		wall := time.Since(start)
		cancel()
		<-done
		t.Logf("speed %d: 60 s of media (%d source s) in %v = %.1f source s per wall s", speed, 60*speed, wall, float64(60*speed)/wall.Seconds())
	}
}

func TestH264CreditGatesReading(t *testing.T) {
	var opened []*ondemand.CountFile
	path := ondemand.BigFile(t)
	req := ondemand.Request{Items: []ondemand.Item{ondemand.FileItem(path, &opened)}, StartMs: 60_000, H264: true, Speed: 1, Credit: ondemand.NewCredit(10_000)}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- ondemand.Run(ctx, req, &ondemand.Collector{}) }()
	<-req.Credit.Parked()
	first := opened[0].Read()
	req.Credit.Grant(20_000)
	<-req.Credit.Parked()
	second := opened[0].Read()
	cancel()
	<-done
	if second <= first || opened[0].Read() != second {
		t.Fatalf("bytes read %d -> %d -> %d", first, second, opened[0].Read())
	}
	t.Logf("read %d bytes for the first 10 s, %d more for the next 10 s", first, second-first)
}

func TestH264StopFreesTheGPUSlotAndTwoStreamsRunTogether(t *testing.T) {
	path := ondemand.BigFile(t)
	type live struct {
		credit *ondemand.Credit
		cancel context.CancelFunc
		done   chan error
	}
	start := func() live {
		credit := ondemand.NewCredit(5_000)
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() {
			done <- ondemand.Run(ctx, ondemand.Request{Items: []ondemand.Item{ondemand.FileItem(path, nil)}, StartMs: 300_000, H264: true, Speed: 1, Credit: credit}, &ondemand.Collector{})
		}()
		return live{credit, cancel, done}
	}
	var streams []live
	for range ondemand.MaxH264 {
		streams = append(streams, start())
	}
	var wg sync.WaitGroup
	for _, s := range streams {
		wg.Add(1)
		go func() { defer wg.Done(); <-s.credit.Parked() }()
	}
	wg.Wait() // all three have 5 s of media ready, side by side

	if err := ondemand.Run(context.Background(), ondemand.Request{Items: []ondemand.Item{ondemand.FileItem(path, nil)}, H264: true, Speed: 1, Credit: ondemand.NewCredit(1)}, &ondemand.Collector{}); !errors.Is(err, ondemand.ErrBusy) {
		t.Fatalf("fourth stream: %v", err)
	}

	began := time.Now()
	streams[0].cancel()
	if err := <-streams[0].done; !errors.Is(err, context.Canceled) {
		t.Fatalf("stopped stream returned %v", err)
	}
	if took := time.Since(began); took > time.Second {
		t.Fatalf("stream stopped after %v", took)
	}
	t.Logf("STOP to released: %v", time.Since(began))

	fourth := start()
	<-fourth.credit.Parked() // the freed slot is usable at once
	for _, s := range append(streams[1:], fourth) {
		s.cancel()
		<-s.done
	}
}

// Three streams at once for 20 s of media each; a fourth is turned away at once.
func TestH264ThreeConcurrentAndFourthBusy(t *testing.T) {
	var items []ondemand.Item
	var sourceSeconds int64
	var sourceFrames int
	for _, f := range append(ondemand.SmallFiles(t), ondemand.BigFile(t)) {
		fh, err := os.Open(f)
		if err != nil {
			t.Fatal(err)
		}
		st, _ := fh.Stat()
		mf, err := mkv.Open(fh, st.Size())
		fh.Close()
		if err != nil {
			t.Fatal(err)
		}
		span := mf.Cues[len(mf.Cues)-1].TimeMs - mf.Cues[0].TimeMs
		t.Logf("%s: %d bytes, %d clusters, %d ms from first to last keyframe", filepath.Base(f), st.Size(), len(mf.Cues), span)
		sourceSeconds += span / 1000
		v, _ := ondemand.SourceCounts(t, f, 0)
		sourceFrames += v
		items = append(items, ondemand.FileItem(f, nil))
	}
	// 20 s of media at 10x is 200 source seconds: the small files first, then the long one.
	if sourceSeconds < 200 {
		t.Fatalf("only %d source seconds in the recordings", sourceSeconds)
	}
	for _, speed := range []int{1, 10} {
		type stream struct {
			credit *ondemand.Credit
			cancel context.CancelFunc
			done   chan error
			c      *ondemand.Collector
			wall   time.Duration
			ended  bool // Run returned before the credit ran out
		}
		var streams [ondemand.MaxH264]*stream
		began := time.Now()
		for i := range streams {
			s := &stream{credit: ondemand.NewCredit(20_000), done: make(chan error, 1), c: &ondemand.Collector{}}
			var ctx context.Context
			ctx, s.cancel = context.WithCancel(context.Background())
			streams[i] = s
			go func() {
				s.done <- ondemand.Run(ctx, ondemand.Request{Items: items, H264: true, Speed: speed, Credit: s.credit}, s.c)
			}()
		}
		var wg sync.WaitGroup
		for i, s := range streams {
			wg.Add(1)
			go func() {
				defer wg.Done()
				select {
				case <-s.credit.Parked():
					s.wall = time.Since(began)
				case err := <-s.done:
					s.ended = true
					s.c.Lock()
					last := int64(-1)
					if n := len(s.c.Parts); n > 0 {
						last = s.c.Parts[n-1].MediaStartMs
					}
					t.Errorf("speed %d stream %d ended before 20 s of media: err %v after %d parts (last at %d ms), %d segments, %v", speed, i+1, err, len(s.c.Parts), last, len(s.c.Segs), time.Since(began))
					s.c.Unlock()
					// A clean early end must at least be a complete read of every item.
					if err == nil {
						frames := len(s.c.Probe(t).VideoDts)
						if frames < sourceFrames/speed-2 || frames > sourceFrames/speed+2 || len(s.c.Parts) != len(items) {
							t.Errorf("speed %d stream %d: ended cleanly but read %d frames in %d parts, want %d frames in %d parts", speed, i+1, frames, len(s.c.Parts), sourceFrames/speed, len(items))
						}
					}
				}
			}()
		}
		wg.Wait()
		total := time.Since(began)

		// Only meaningful while all three still hold their GPU slots (parked, none returned).
		held := true
		for _, s := range streams {
			held = held && !s.ended
		}
		if held {
			busyAt := time.Now()
			err := ondemand.Run(context.Background(), ondemand.Request{Items: items[:1], H264: true, Speed: speed, Credit: ondemand.NewCredit(1)}, &ondemand.Collector{})
			if !errors.Is(err, ondemand.ErrBusy) || time.Since(busyAt) > 100*time.Millisecond {
				t.Errorf("speed %d: fourth stream: %v after %v", speed, err, time.Since(busyAt))
			}
		} else {
			t.Errorf("speed %d: a stream ended before the fourth could be tried", speed)
		}

		for i, s := range streams {
			if s.ended {
				continue // already reported above
			}
			rate := float64(20*speed) / s.wall.Seconds()
			t.Logf("stream %d speed %d: %.1f source s per wall s (%v)", i+1, speed, rate, s.wall)
			if speed == 1 && rate < 1.2 {
				t.Errorf("stream %d at speed 1 runs at %.2fx", i+1, rate)
			}
			// 20 s of media at 15 fps, less what the decoder still holds and what a segment holds back.
			if frames := len(s.c.Probe(t).VideoDts); frames < 20*15-30 || frames > 20*15+30 {
				t.Errorf("stream %d speed %d: %d frames for 20 s of media", i+1, speed, frames)
			}
			s.cancel()
			<-s.done
		}
		t.Logf("speed %d: three streams, 20 s of media each, %v wall; EFULL resends so far: %d", speed, total, nvenc.PacketFullCount())
	}
}

// The rest of the 15-minute file after 10:00 must come out frame for frame.
func TestH264FifteenMinuteTailKeepsEveryFrame(t *testing.T) {
	path := ondemand.BigFile(t)
	fh, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	st, _ := fh.Stat()
	mf, err := mkv.Open(fh, st.Size())
	fh.Close()
	if err != nil {
		t.Fatal(err)
	}
	const start = 600_000
	ci := mf.Find(start)
	began := time.Now()
	c := h264(t, []ondemand.Item{ondemand.FileItem(path, nil)}, start, 1)
	wall := time.Since(began)
	p := c.Probe(t)
	fromCluster, _ := ondemand.SourceCounts(t, path, ci)
	within(t, "frames after 10:00", len(p.VideoDts), fromCluster-int((start-mf.Cues[ci].TimeMs)*15/1000), 6)
	t.Logf("%d frames in %v; EFULL resends: %d", len(p.VideoDts), wall, nvenc.PacketFullCount())
}

// Fill the decoder without taking any output until it says it is full, then
// drain, resend the same packet and carry on: every packet must come out once, in order.
func TestH264DecoderFullResendLosesNothing(t *testing.T) {
	path := ondemand.SmallFiles(t)[2]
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
	m, err := nvenc.Open(nvenc.OpenOptions{StartBitrateBps: 1_500_000, FPS: 15, GOP: 15, Codec: nvenc.CodecH264NVENC, OutWidth: 1280, OutHeight: 720, Extradata: mf.Video.CodecPrivate})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	var pts []int64
	collect := func() {
		for {
			au, ok, err := m.NextAU()
			if err != nil || !ok {
				if err != nil && err != io.EOF {
					t.Fatal(err)
				}
				return
			}
			pts = append(pts, au.PTSMicros)
		}
	}
	sent, fulls, sinceDrain, firstFullAfter := 0, 0, 0, 0
	d := mf.Packets(0)
	for {
		p, err := d.ReadPacket()
		if err != nil {
			break
		}
		if p.TrackNumber != mf.Video.Number {
			continue
		}
		for {
			full, err := m.SendPacket(p.Data, int64(sent)*ondemand.FrameTicks, p.Keyframe)
			if err != nil {
				t.Fatal(err)
			}
			if !full {
				break
			}
			fulls++
			if firstFullAfter == 0 {
				firstFullAfter = sinceDrain
			}
			collect() // take the output, then resend this same packet
			sinceDrain = 0
		}
		sent++
		sinceDrain++
	}
	if fulls == 0 {
		t.Skipf("the decoder never reported full in %d packets (its queue is deeper than the file)", sent)
	}
	if err := m.SendEOF(); err != nil {
		t.Fatal(err)
	}
	collect()
	if len(pts) != sent {
		t.Fatalf("%d packets sent, %d frames out, after %d full answers (the first after %d packets)", sent, len(pts), fulls, firstFullAfter)
	}
	for i := 1; i < len(pts); i++ {
		if pts[i] <= pts[i-1] {
			t.Fatalf("frame %d out of order: %d after %d", i, pts[i], pts[i-1])
		}
	}
	if nvenc.PacketFullCount() == 0 {
		t.Fatal("the counter did not see the full answers")
	}
	t.Logf("%d packets, %d full answers (first after %d undrained packets), all %d frames out in order; counter %d", sent, fulls, firstFullAfter, len(pts), nvenc.PacketFullCount())
}
