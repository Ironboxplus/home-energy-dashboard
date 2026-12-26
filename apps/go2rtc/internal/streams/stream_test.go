package streams

import (
	"net/url"
	"testing"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/stretchr/testify/require"
)

func TestRecursion(t *testing.T) {
	// New gates every source on HasProducer, which requires a "scheme:" prefix
	// registered in the package-level handlers map; register a throwaway one so
	// this placeholder source resolves. This test doesn't care what the producer
	// does -- only that a recursive src= referencing this stream by name resolves
	// back to the same *Stream (see below), which never touches this handler.
	HandleFunc("fake", func(url string) (core.Producer, error) { return nil, nil })

	// create stream with some source
	stream1, err := New("from_yaml", "fake:does_not_matter")
	require.NoError(t, err)
	require.Len(t, streams, 1)

	// ask another unnamed stream that links go2rtc
	query, err := url.ParseQuery("src=rtsp://localhost:8554/from_yaml?video")
	require.NoError(t, err)
	stream2, err := GetOrPatch(query)
	require.NoError(t, err)

	// check stream is same
	require.Equal(t, stream1, stream2)
	// check stream urls is same
	require.Equal(t, stream1.producers[0].url, stream2.producers[0].url)
	require.Len(t, streams, 2)
}

func TestTempate(t *testing.T) {
	HandleFunc("rtsp", func(url string) (core.Producer, error) { return nil, nil })   // bypass HasProducer for the substituted rtsp://example.com
	HandleFunc("ffmpeg", func(url string) (core.Producer, error) { return nil, nil }) // bypass HasProducer for the "ffmpeg:{input}" template itself

	// config from yaml
	stream1, err := New("camera.from_hass", "ffmpeg:{input}#video=copy")
	require.NoError(t, err)
	// request from hass
	stream2, err := Patch("camera.from_hass", "rtsp://example.com")
	require.NoError(t, err)

	require.Equal(t, stream1, stream2)
	require.Equal(t, "ffmpeg:rtsp://example.com#video=copy", stream1.producers[0].url)
}

// fakeStreamConsumer is the minimal core.Consumer PLAN_GO2RTC.md WP4's
// TestStream_Consumers_* below need -- just enough to satisfy the
// interface, since these tests exercise the Consumers() accessor itself
// (internal/nvenc/loop.go's CollectEstimates is the real caller), not
// AddConsumer's codec-matching machinery.
type fakeStreamConsumer struct{}

func (fakeStreamConsumer) GetMedias() []*core.Media { return nil }
func (fakeStreamConsumer) AddTrack(*core.Media, *core.Codec, *core.Receiver) error {
	return nil
}
func (fakeStreamConsumer) Stop() error { return nil }

func TestStream_Consumers_EmptyWhenNoneAdded(t *testing.T) {
	s := &Stream{}
	require.Empty(t, s.Consumers())
}

func TestStream_Consumers_ReturnsWhatWasAdded(t *testing.T) {
	s := &Stream{}
	c1 := &fakeStreamConsumer{}
	c2 := &fakeStreamConsumer{}

	// White-box: populate consumers directly the way AddConsumer's own
	// "s.mu.Lock(); s.consumers = append(...); s.mu.Unlock()" does
	// (add_consumer.go), without pulling in the producer/codec-matching
	// machinery AddConsumer needs just to exercise this accessor.
	s.mu.Lock()
	s.consumers = append(s.consumers, c1, c2)
	s.mu.Unlock()

	require.Equal(t, []core.Consumer{c1, c2}, s.Consumers())
}

// Consumers must hand back a copy, not the live backing slice: WP4's
// control loop (internal/nvenc/loop.go) reads this from its own ticker
// goroutine while AddConsumer/RemoveConsumer keep mutating s.consumers
// from HTTP handler goroutines -- an aliased slice would let the loop's
// range iterate over an array a concurrent append is also writing to.
func TestStream_Consumers_ReturnsSnapshotNotLiveSlice(t *testing.T) {
	s := &Stream{}
	c1 := &fakeStreamConsumer{}
	s.mu.Lock()
	s.consumers = append(s.consumers, c1)
	s.mu.Unlock()

	snapshot := s.Consumers()

	// Mutate the stream's live slice after taking the snapshot -- same
	// append-under-s.mu pattern AddConsumer uses.
	c2 := &fakeStreamConsumer{}
	s.mu.Lock()
	s.consumers = append(s.consumers, c2)
	s.mu.Unlock()

	require.Len(t, snapshot, 1, "earlier snapshot must not see a consumer added after it was taken")
	require.Len(t, s.Consumers(), 2, "a fresh call must see the update")
}

// fakeStreamProducer is the minimal core.Producer PLAN_GO2RTC.md WP3b's
// TestStream_Producers_* below need -- Producers() is the producer-side
// counterpart of Consumers() above, used by internal/nvenc/loop.go's
// FindTarget to discover an nvenc encoder producer from a *Stream.
type fakeStreamProducer struct{}

func (fakeStreamProducer) GetMedias() []*core.Media { return nil }
func (fakeStreamProducer) GetTrack(*core.Media, *core.Codec) (*core.Receiver, error) {
	return nil, nil
}
func (fakeStreamProducer) Start() error { return nil }
func (fakeStreamProducer) Stop() error  { return nil }

func TestStream_Producers_EmptyWhenNoneAdded(t *testing.T) {
	s := &Stream{}
	require.Empty(t, s.Producers())
}

func TestStream_Producers_ReturnsWhatWasAddedViaAddProducer(t *testing.T) {
	s := &Stream{}
	p1 := fakeStreamProducer{}
	p2 := fakeStreamProducer{}

	s.AddProducer(p1)
	s.AddProducer(p2)

	require.Equal(t, []core.Producer{p1, p2}, s.Producers())
}

// A *Producer wrapper that was constructed (e.g. via NewProducer, the
// config/YAML path) but never Dial()'d yet has state == stateNone and
// conn == nil -- Producers() must omit it, not return a nil core.Producer
// entry a caller would then have to nil-check.
func TestStream_Producers_OmitsUndialedProducer(t *testing.T) {
	s := &Stream{producers: []*Producer{NewProducer("rtsp://example.com/never-dialed")}}
	require.Empty(t, s.Producers())
}

func TestStream_Producers_ReturnsSnapshotNotLiveSlice(t *testing.T) {
	s := &Stream{}
	p1 := fakeStreamProducer{}
	s.AddProducer(p1)

	snapshot := s.Producers()

	p2 := fakeStreamProducer{}
	s.AddProducer(p2)

	require.Len(t, snapshot, 1, "earlier snapshot must not see a producer added after it was taken")
	require.Len(t, s.Producers(), 2, "a fresh call must see the update")
}

func TestProducer_Producer_NilBeforeDial(t *testing.T) {
	p := NewProducer("rtsp://example.com/never-dialed")
	require.Nil(t, p.Producer())
}

func TestProducer_Producer_ReturnsConnAfterAddProducer(t *testing.T) {
	s := &Stream{}
	conn := fakeStreamProducer{}
	s.AddProducer(conn)

	require.Equal(t, core.Producer(conn), s.producers[0].Producer())
}
