package datasession

// The whole session over two real pion PeerConnections in one process and real
// Agent DVR recordings: PLAY/CREDIT/STOP, segment frames, ERROR, IMAGE.

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"net"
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
	"github.com/AlexxIT/go2rtc/pkg/opra"
	"github.com/AlexxIT/go2rtc/pkg/scopedfs"
	"github.com/pion/ice/v4"
	pion "github.com/pion/webrtc/v4"
)

const realMedia = "../../../../.handfree-output/visit-continue/media-real"

type client struct {
	t       *testing.T
	control *pion.DataChannel
	holder  *sessionHolder

	mu       sync.Mutex
	messages chan map[string]any
	frames   map[uint32]map[uint64]*segment // streamId -> index -> segment
	complete chan struct{}                  // pulsed when a segment completes
	parts    []map[string]any
}

type segment struct {
	total  uint32
	chunks map[uint32][]byte
	got    uint32
}

func (c *client) send(message map[string]any) {
	c.t.Helper()
	message["v"] = 2
	payload, _ := json.Marshal(message)
	if err := c.control.SendText(string(payload)); err != nil {
		c.t.Fatal(err)
	}
}

// next returns the next control message of the given type.
func (c *client) next(typ string) map[string]any {
	c.t.Helper()
	timeout := time.After(20 * time.Second)
	for {
		select {
		case m := <-c.messages:
			if m["type"] == typ {
				return m
			}
		case <-timeout:
			c.t.Fatalf("no %s", typ)
		}
	}
}

// assemble returns init + segments 1..n of a stream once all are complete.
func (c *client) assemble(stream uint32, n int) []byte {
	c.t.Helper()
	timeout := time.After(20 * time.Second)
	for {
		c.mu.Lock()
		var out []byte
		ok := true
		for i := 0; i <= n; i++ {
			s := c.frames[stream][uint64(i)]
			if s == nil || s.got != s.total {
				ok = false
				break
			}
			for off := uint32(0); off < s.total; off += uint32(len(s.chunks[off])) {
				out = append(out, s.chunks[off]...)
			}
		}
		c.mu.Unlock()
		if ok {
			return out
		}
		select {
		case <-c.complete:
		case <-timeout:
			c.t.Fatalf("stream %d: segments 0..%d not all here", stream, n)
		}
	}
}

func startSession(t *testing.T, catalog *Catalog) *client {
	t.Helper()
	return startSessionOn(t, catalog, nil)
}

// startSessionOn runs the client's ICE over conn when given, so a test can cut
// the network without closing the PeerConnection.
func startSessionOn(t *testing.T, catalog *Catalog, conn net.PacketConn) *client {
	t.Helper()
	var settings pion.SettingEngine
	if conn != nil {
		settings.SetICEUDPMux(ice.NewUDPMuxDefault(ice.UDPMuxParams{UDPConn: conn}))
	}
	clientPC, err := pion.NewAPI(pion.WithSettingEngine(settings)).NewPeerConnection(pion.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	serverPC, err := pion.NewPeerConnection(pion.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { clientPC.Close(); serverPC.Close() })

	control, _ := clientPC.CreateDataChannel("opra-control", nil)
	unordered := false
	media, _ := clientPC.CreateDataChannel("opra-media", &pion.DataChannelInit{Ordered: &unordered})
	_, _ = clientPC.CreateDataChannel("opra-image", nil)

	c := &client{t: t, control: control, messages: make(chan map[string]any, 64), frames: map[uint32]map[uint64]*segment{}, complete: make(chan struct{}, 1)}
	// Handlers first: the server speaks the moment its channels open.
	control.OnMessage(func(m pion.DataChannelMessage) {
		var v map[string]any
		if json.Unmarshal(m.Data, &v) == nil {
			if v["type"] == "SPART" {
				c.mu.Lock()
				c.parts = append(c.parts, v)
				c.mu.Unlock()
			}
			c.messages <- v
		}
	})
	media.OnMessage(func(m pion.DataChannelMessage) {
		header, payload, err := opra.DecodeFrame(m.Data)
		if err != nil || header.Type != opra.Stream {
			t.Errorf("bad media frame: %v", err)
			return
		}
		c.mu.Lock()
		if c.frames[header.RequestID] == nil {
			c.frames[header.RequestID] = map[uint64]*segment{}
		}
		s := c.frames[header.RequestID][header.AbsoluteOffset]
		if s == nil {
			s = &segment{total: header.TotalLength, chunks: map[uint32][]byte{}}
			c.frames[header.RequestID][header.AbsoluteOffset] = s
		}
		if _, dup := s.chunks[header.ChunkOffset]; !dup {
			s.chunks[header.ChunkOffset] = append([]byte(nil), payload...)
			s.got += uint32(len(payload))
		}
		c.mu.Unlock()
		select {
		case c.complete <- struct{}{}:
		default:
		}
	})
	opened := make(chan struct{})
	control.OnOpen(func() { close(opened) })

	var holder sessionHolder
	moduleImageSemaphore = make(chan struct{}, 3)
	wireDataChannels(serverPC, catalog, &holder, func() {})
	t.Cleanup(holder.close)
	c.holder = &holder

	offer, _ := clientPC.CreateOffer(nil)
	_ = clientPC.SetLocalDescription(offer)
	<-pion.GatheringCompletePromise(clientPC)
	_ = serverPC.SetRemoteDescription(*clientPC.LocalDescription())
	answer, _ := serverPC.CreateAnswer(nil)
	_ = serverPC.SetLocalDescription(answer)
	<-pion.GatheringCompletePromise(serverPC)
	_ = clientPC.SetRemoteDescription(*serverPC.LocalDescription())
	select {
	case <-opened:
	case <-time.After(10 * time.Second):
		t.Fatal("control channel did not open")
	}
	c.next("HELLO")
	return c
}

func realCatalog(t *testing.T) (*Catalog, []string) {
	t.Helper()
	files, _ := filepath.Glob(filepath.Join(realMedia, "*.mkv"))
	sort.Strings(files)
	if len(files) < 3 {
		t.Skip("real recordings not present")
	}
	abs, _ := filepath.Abs(realMedia)
	root, err := scopedfs.NewRoot(abs)
	if err != nil {
		t.Fatal(err)
	}
	var entries []ScopeEntry
	var keys []string
	for i, f := range files {
		key := "rec:" + string(rune('a'+i))
		// File names sort by start time; startMs keeps that order for PLAY's follow.
		entries = append(entries, ScopeEntry{Key: key, Kind: "media", Source: "recordings", Path: filepath.Base(f), StartMs: int64(i+1) * 1000})
		keys = append(keys, key)
	}
	entries = append(entries, ScopeEntry{Key: "thumb:x", Kind: "image", Source: "recordings", Path: "nope.jpg"})
	return NewCatalog(entries, map[string]scopedfs.Root{"recordings": root}, nil, newImageCache(1<<20), make(chan struct{}, 2)), keys
}

func catalogPath(t *testing.T, name string) string {
	files, _ := filepath.Glob(filepath.Join(realMedia, "*.mkv"))
	sort.Strings(files)
	return files[int(name[0]-'a')]
}

// sourceVideoFrames counts the video packets from the first keyframe Cluster on.
func sourceVideoFrames(t *testing.T, path string) (n int) {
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
	d := mf.Packets(0)
	for {
		p, err := d.ReadPacket()
		if err != nil {
			return n
		}
		if p.TrackNumber == mf.Video.Number {
			n++
		}
	}
}

func play(c *client, id int, key string, start int) {
	c.send(map[string]any{"type": "PLAY", "streamId": id, "items": []map[string]string{{"key": key}}, "startMs": start, "variant": "copy", "speed": 1})
}

// playFollowing plays from `key` on into the scope's later recordings.
func playFollowing(c *client, id int, key string) {
	c.send(map[string]any{"type": "PLAY", "streamId": id, "items": []map[string]string{{"key": key}}, "variant": "copy", "speed": 1, "follow": true})
}

func TestSessionPlayCreditSend(t *testing.T) {
	catalog, keys := realCatalog(t)
	c := startSession(t, catalog)

	// The last two recordings: from the one before last, following on into the last.
	playFollowing(c, 1, keys[len(keys)-2])
	init := c.next("SINIT")
	if init["streamId"].(float64) != 1 || !strings.HasPrefix(init["mime"].(string), "video/mp4; codecs=") {
		t.Fatalf("SINIT %v", init)
	}
	c.send(map[string]any{"type": "CREDIT", "streamId": 1, "untilMs": 1e9})
	end := c.next("SEND")
	n := int(end["segments"].(float64))
	if n < 2 {
		t.Fatalf("SEND %v", end)
	}
	stream := c.assemble(1, n)

	c.mu.Lock()
	parts := c.parts
	c.mu.Unlock()
	if len(parts) != 2 || parts[0]["index"].(float64) != 0 || parts[1]["index"].(float64) != 1 || parts[0]["mediaStartMs"].(float64) != 0 || parts[1]["mediaStartMs"].(float64) <= 0 {
		t.Fatalf("SPART %v", parts)
	}
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Skip("ffprobe not on PATH")
	}
	path := filepath.Join(t.TempDir(), "out.mp4")
	if err := os.WriteFile(path, stream, 0o600); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(ffprobe, "-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", path).Output()
	if err != nil {
		t.Fatalf("ffprobe: %v", err)
	}
	var want int
	for _, key := range keys[len(keys)-2:] {
		want += sourceVideoFrames(t, catalogPath(t, key[len("rec:"):]))
	}
	if got := strings.TrimSpace(string(out)); got != strconv.Itoa(want) {
		t.Fatalf("%s video samples in the stream, %d in the two recordings", got, want)
	}
}

func TestSessionStopThenNewPlay(t *testing.T) {
	catalog, keys := realCatalog(t)
	c := startSession(t, catalog)

	play(c, 1, keys[0], 0)
	c.next("SINIT")
	c.send(map[string]any{"type": "STOP", "streamId": 1})
	play(c, 2, keys[1], 0) // replaces whatever is left of stream 1
	if m := c.next("SINIT"); m["streamId"].(float64) != 2 {
		t.Fatalf("SINIT %v", m)
	}
	c.send(map[string]any{"type": "CREDIT", "streamId": 2, "untilMs": 1e9})
	if m := c.next("SEND"); m["streamId"].(float64) != 2 {
		t.Fatalf("stopped stream 1 still ended: %v", m)
	}
}

// cutConn is a client network that can be cut: nothing gets through while cut.
type cutConn struct {
	net.PacketConn
	cut atomic.Bool
}

func (c *cutConn) WriteTo(p []byte, a net.Addr) (int, error) {
	if c.cut.Load() {
		return len(p), nil
	}
	return c.PacketConn.WriteTo(p, a)
}

func (c *cutConn) ReadFrom(p []byte) (int, net.Addr, error) {
	for {
		n, a, err := c.PacketConn.ReadFrom(p)
		if err != nil || !c.cut.Load() {
			return n, a, err
		}
	}
}

// startCutStream plays one recording over a connection the test can silence.
func startCutStream(t *testing.T) (*cutConn, *stream) {
	catalog, keys := realCatalog(t)
	raw, err := net.ListenPacket("udp4", ":0")
	if err != nil {
		t.Fatal(err)
	}
	conn := &cutConn{PacketConn: raw}
	c := startSessionOn(t, catalog, conn)

	play(c, 1, keys[0], 0)
	c.next("SINIT")
	c.holder.mu.Lock()
	st := c.holder.s.stream
	c.holder.mu.Unlock()
	select {
	case <-st.done:
		t.Fatal("stream ended before the connection was cut")
	default:
	}
	return conn, st
}

// A client that vanishes without closing (killed app) must not keep its stream: it goes once ICE fails
// (pion: 5 s to Disconnected, 25 s more to Failed).
func TestSessionStreamStopsWhenConnectionGoesQuiet(t *testing.T) {
	t.Parallel()
	conn, st := startCutStream(t)
	conn.cut.Store(true)
	select {
	case <-st.done:
	case <-time.After(40 * time.Second):
		t.Fatal("stream still running 40 s after the connection went quiet")
	}
}

// A phone on a poor network drops out for a few seconds (ICE Disconnected) and comes back: the stream carries on.
func TestSessionStreamSurvivesAShortDropout(t *testing.T) {
	t.Parallel()
	conn, st := startCutStream(t)
	conn.cut.Store(true)
	time.Sleep(8 * time.Second) // past pion's 5 s Disconnected, well short of Failed
	conn.cut.Store(false)
	time.Sleep(2 * time.Second)
	select {
	case <-st.done:
		t.Fatal("a short dropout ended the stream")
	default:
	}
}

func TestSessionRefusesWhatIsNotInScope(t *testing.T) {
	catalog, _ := realCatalog(t)
	c := startSession(t, catalog)
	play(c, 7, "rec:zzz", 0)
	e := c.next("ERROR")
	if e["code"] != "not_found" || e["requestId"].(float64) != 7 {
		t.Fatalf("ERROR %v", e)
	}
	play(c, 8, "thumb:x", 0) // an image entry is not a recording
	if e = c.next("ERROR"); e["code"] != "not_found" || e["requestId"].(float64) != 8 {
		t.Fatalf("ERROR %v", e)
	}
	c.send(map[string]any{"type": "PING"})
	c.next("PONG")
}

func testEbmlElem(id, payload []byte) []byte {
	n := len(payload)
	var size []byte
	switch {
	case n < 0x7F:
		size = []byte{byte(0x80 | n)}
	case n < 0x3FFF:
		size = []byte{byte(0x40 | (n >> 8)), byte(n)}
	default:
		size = []byte{byte(0x20 | (n >> 16)), byte(n >> 8), byte(n)}
	}
	out := make([]byte, 0, len(id)+len(size)+len(payload))
	out = append(out, id...)
	out = append(out, size...)
	out = append(out, payload...)
	return out
}

func testSimpleBlock(track byte, delta int16, flags byte, payload []byte) []byte {
	buf := make([]byte, 4+len(payload))
	buf[0] = 0x80 | track
	binary.BigEndian.PutUint16(buf[1:3], uint16(delta))
	buf[3] = flags
	copy(buf[4:], payload)
	return testEbmlElem([]byte{0xA3}, buf)
}

func buildSelfContainedTestMKV(frameCount int) []byte {
	h := make([]byte, 23)
	h[0] = 1
	h[1] = 1
	h[12] = 120
	h[21] = 0xFF
	h[22] = 3
	appendNAL := func(nalType byte, nalu []byte) {
		h = append(h, nalType, 0, 1, byte(len(nalu)>>8), byte(len(nalu)))
		h = append(h, nalu...)
	}
	appendNAL(32, []byte{0x40, 0x01, 0x0c, 0x01, 0xff, 0xff, 0x01, 0x60, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x78, 0x95, 0x98, 0x09})
	appendNAL(33, []byte{0x42, 0x01, 0x01, 0x01, 0x60, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x78, 0xa0, 0x03, 0xc0, 0x80, 0x10, 0xe5, 0x96, 0x56, 0x69, 0x24, 0xca, 0xe0, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x01, 0xe0, 0x80})
	appendNAL(34, []byte{0x44, 0x01, 0xc1, 0x72, 0xb4, 0x62, 0x40})

	ebmlHeader := testEbmlElem([]byte{0x1A, 0x45, 0xDF, 0xA3}, []byte{0x42, 0x86, 0x81, 0x01})
	info := testEbmlElem([]byte{0x15, 0x49, 0xA9, 0x66}, testEbmlElem([]byte{0x2A, 0xD7, 0xB1}, []byte{0x0F, 0x42, 0x40}))
	videoEntry := testEbmlElem([]byte{0xAE}, bytes.Join([][]byte{
		testEbmlElem([]byte{0xD7}, []byte{1}),
		testEbmlElem([]byte{0x83}, []byte{1}),
		testEbmlElem([]byte{0x86}, []byte("V_MPEGH/ISO/HEVC")),
		testEbmlElem([]byte{0x63, 0xA2}, h),
	}, nil))
	tracks := testEbmlElem([]byte{0x16, 0x54, 0xAE, 0x6B}, videoEntry)

	hevcKey := []byte{0x00, 0x00, 0x00, 0x04, 0x26, 0x01, 0xAA, 0xBB}
	blocks := [][]byte{testEbmlElem([]byte{0xE7}, []byte{0})}
	for i := 0; i < frameCount; i++ {
		flags := byte(0x00)
		if i == 0 {
			flags = 0x80
		}
		blocks = append(blocks, testSimpleBlock(1, int16(i*67), flags, hevcKey))
	}
	cluster := testEbmlElem([]byte{0x1F, 0x43, 0xB6, 0x75}, bytes.Join(blocks, nil))
	seg := testEbmlElem([]byte{0x18, 0x53, 0x80, 0x67}, bytes.Join([][]byte{info, tracks, cluster}, nil))
	return append(ebmlHeader, seg...)
}

// TestSessionRapidPlayDoesNotBlockOnMessage proves that rapid consecutive PLAY
// switches over a real Pion DataChannel do not block pion's OnMessage thread
// on <-old.done and finish cleanly with zero races under -race.
func TestSessionRapidPlayDoesNotBlockOnMessage(t *testing.T) {
	dir := t.TempDir()
	longPath := filepath.Join(dir, "long.mkv")
	shortPath := filepath.Join(dir, "short.mkv")
	if err := os.WriteFile(longPath, buildSelfContainedTestMKV(220), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(shortPath, buildSelfContainedTestMKV(8), 0o600); err != nil {
		t.Fatal(err)
	}

	root, err := scopedfs.NewRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	entries := []ScopeEntry{
		{Key: "rec:long", Kind: "media", Source: "recordings", Path: "long.mkv", StartMs: 1000},
		{Key: "rec:short", Kind: "media", Source: "recordings", Path: "short.mkv", StartMs: 2000},
	}
	catalog := NewCatalog(entries, map[string]scopedfs.Root{"recordings": root}, nil, newImageCache(1<<20), make(chan struct{}, 2))
	c := startSession(t, catalog)

	// Start stream 1 (long enough to park on initialCredit) and wait until it is running.
	play(c, 1, "rec:long", 0)
	if m := c.next("SINIT"); m["streamId"].(float64) != 1 {
		t.Fatalf("first SINIT %v, want streamId=1", m)
	}

	// Rapidly replace stream 1 with streams 2..10, followed immediately by PING and CREDIT for 10.
	for id := 2; id <= 9; id++ {
		play(c, id, "rec:long", 0)
	}
	play(c, 10, "rec:short", 0)
	c.send(map[string]any{"type": "CREDIT", "streamId": 10, "untilMs": 1e9})
	c.send(map[string]any{"type": "PING"})

	// PONG and SEND for stream 10 must both arrive promptly without stalling OnMessage.
	gotPong, gotEnd10 := false, false
	deadline := time.After(15 * time.Second)
	for !gotPong || !gotEnd10 {
		select {
		case m := <-c.messages:
			switch m["type"] {
			case "PONG":
				gotPong = true
			case "SEND":
				if m["streamId"].(float64) == 10 {
					gotEnd10 = true
				}
			}
		case <-deadline:
			t.Fatalf("timed out waiting for rapid PLAY completion (gotPong=%v gotEnd10=%v)", gotPong, gotEnd10)
		}
	}
}
