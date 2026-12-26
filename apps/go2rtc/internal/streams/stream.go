package streams

import (
	"encoding/json"
	"slices"
	"sync"
	"sync/atomic"

	"github.com/AlexxIT/go2rtc/pkg/core"
)

type Stream struct {
	producers []*Producer
	consumers []core.Consumer
	mu        sync.Mutex
	pending   atomic.Int32
}

func NewStream(source any) *Stream {
	switch source := source.(type) {
	case string:
		return &Stream{
			producers: []*Producer{NewProducer(source)},
		}
	case []string:
		s := new(Stream)
		for _, str := range source {
			s.producers = append(s.producers, NewProducer(str))
		}
		return s
	case []any:
		s := new(Stream)
		for _, src := range source {
			str, ok := src.(string)
			if !ok {
				log.Error().Msgf("[stream] NewStream: Expected string, got %v", src)
				continue
			}
			s.producers = append(s.producers, NewProducer(str))
		}
		return s
	case map[string]any:
		return NewStream(source["url"])
	case nil:
		return new(Stream)
	default:
		panic(core.Caller())
	}
}

func (s *Stream) Sources() []string {
	sources := make([]string, 0, len(s.producers))
	for _, prod := range s.producers {
		sources = append(sources, prod.url)
	}
	return sources
}

func (s *Stream) SetSource(source string) {
	for _, prod := range s.producers {
		prod.SetSource(source)
	}
}

// Consumers returns a snapshot of every consumer currently attached to
// this stream -- PLAN_GO2RTC.md WP4's control loop needs it to read each
// viewer's own *webrtc.Conn.Feedback().TargetBitrate
// (internal/nvenc/loop.go's CollectEstimates); consumers itself is a
// private field with no other accessor. Returns a copy, not the live
// slice: it is read here under s.mu, the same lock AddConsumer/
// RemoveConsumer already hold while mutating s.consumers, so handing back
// the backing array itself would let a caller iterate it concurrently with
// an append/removal on another goroutine -- exactly the kind of race
// s.mu exists to prevent everywhere else in this file.
func (s *Stream) Consumers() []core.Consumer {
	s.mu.Lock()
	defer s.mu.Unlock()

	out := make([]core.Consumer, len(s.consumers))
	copy(out, s.consumers)
	return out
}

// Producers returns a snapshot of every producer connection currently
// backing this stream (a producer never Dial()'d yet, or already stopped,
// is omitted -- its conn is nil). PLAN_GO2RTC.md WP3b's
// internal/nvenc/loop.go needs this to discover an nvenc encoder producer
// from a *Stream (FindTarget, that file's own "lazy discovery" section) --
// the producer-side counterpart of Consumers() (WP4): streams.Handler
// (handlers.go) has no way to hand a freshly-dialed producer's *Stream
// back to the code that created it, so the only place left to connect the
// two is here, read from the consumer side instead.
//
// s.producers itself is read under s.mu (same lock AddProducer/
// RemoveProducer mutate it under); each element's own conn is read via
// Producer() (producer.go), which takes that *Producer's own p.mu --
// unlike RemoveProducer's own pre-existing direct `producer.conn` read
// elsewhere in this file, this is new code with no reason to inherit that
// shortcut.
func (s *Stream) Producers() []core.Producer {
	s.mu.Lock()
	producers := append([]*Producer(nil), s.producers...)
	s.mu.Unlock()

	out := make([]core.Producer, 0, len(producers))
	for _, p := range producers {
		if conn := p.Producer(); conn != nil {
			out = append(out, conn)
		}
	}
	return out
}

func (s *Stream) RemoveConsumer(cons core.Consumer) {
	// Detach from s.consumers FIRST so Stream.Consumers() and /api/streams
	// immediately drop a cancelled consumer even if cons.Stop() (e.g. pion's
	// PeerConnection.Close() while an unresponsive TURN Allocate unwinds)
	// blocks for several seconds.
	s.mu.Lock()
	for i, consumer := range s.consumers {
		if consumer == cons {
			s.consumers = append(s.consumers[:i], s.consumers[i+1:]...)
			break
		}
	}
	s.mu.Unlock()

	// If the consumer supports non-blocking track detachment (e.g. *webrtc.Conn),
	// detach tracks and stop now-idle producers (like NVENC) immediately BEFORE
	// calling cons.Stop(), so a slow pc.Close() never keeps the GPU encoder busy.
	if detacher, ok := cons.(interface{ DetachTracks() }); ok {
		detacher.DetachTracks()
		s.stopProducers()
		_ = cons.Stop()
		return
	}

	_ = cons.Stop()

	s.stopProducers()
}

func (s *Stream) AddProducer(prod core.Producer) {
	producer := &Producer{conn: prod, state: stateExternal, url: "external"}
	s.mu.Lock()
	s.producers = append(s.producers, producer)
	s.mu.Unlock()
}

func (s *Stream) RemoveProducer(prod core.Producer) {
	s.mu.Lock()
	for i, producer := range s.producers {
		if producer.conn == prod {
			s.producers = append(s.producers[:i], s.producers[i+1:]...)
			break
		}
	}
	s.mu.Unlock()
}

func (s *Stream) stopProducers() {
	if s.pending.Load() > 0 {
		log.Trace().Msg("[streams] skip stop pending producer")
		return
	}

	s.mu.Lock()
producers:
	for _, producer := range s.producers {
		for _, track := range producer.receivers {
			if len(track.Senders()) > 0 {
				continue producers
			}
		}
		for _, track := range producer.senders {
			if len(track.Senders()) > 0 {
				continue producers
			}
		}
		producer.stop()
	}
	s.mu.Unlock()
}

func (s *Stream) MarshalJSON() ([]byte, error) {
	// consumers change under s.mu (AddConsumer/RemoveConsumer shift the slice in place)
	s.mu.Lock()
	consumers := slices.Clone(s.consumers)
	s.mu.Unlock()

	var info = struct {
		Producers []*Producer     `json:"producers"`
		Consumers []core.Consumer `json:"consumers"`
	}{
		Producers: s.producers,
		Consumers: consumers,
	}
	return json.Marshal(info)
}
