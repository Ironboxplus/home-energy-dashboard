package gpustat

import (
	"sync"
	"time"
)

// Hub fans one shared sampler out to any number of subscribers. The sampler
// goroutine runs only while at least one subscriber is connected: it starts on
// the first and stops on the last, so an idle go2rtc never touches the driver.
type Hub struct {
	sample   func() (Sample, error)
	interval time.Duration

	mu   sync.Mutex
	subs map[chan Sample]struct{}
	run  *run // the sampler running now, nil while nobody is subscribed
	last *run // the most recently started sampler, running or stopping
	runs int  // how many times a sampler goroutine has been started
}

// run is one sampler goroutine. Each has its own stop and done channels, so a
// cancel waits only for the sampler it stopped and never for a newer one.
type run struct {
	stop chan struct{}
	done chan struct{}
	prev *run // the sampler to finish before this one first reads the driver
}

func NewHub(sample func() (Sample, error), interval time.Duration) *Hub {
	return &Hub{sample: sample, interval: interval, subs: map[chan Sample]struct{}{}}
}

// Subscribe returns a channel of samples and a cancel that must be called once.
// A slow subscriber misses samples rather than slowing the others: the
// channel holds one, and a new sample replaces an unread older one.
func (h *Hub) Subscribe() (<-chan Sample, func()) {
	ch := make(chan Sample, 1)
	h.mu.Lock()
	h.subs[ch] = struct{}{}
	if len(h.subs) == 1 {
		r := &run{stop: make(chan struct{}), done: make(chan struct{}), prev: h.last}
		h.run, h.last = r, r
		h.runs++
		go h.sample1(r)
	}
	h.mu.Unlock()

	var once sync.Once
	return ch, func() {
		once.Do(func() {
			h.mu.Lock()
			delete(h.subs, ch)
			last := len(h.subs) == 0
			var stopped *run
			if last {
				stopped, h.run = h.run, nil
			}
			h.mu.Unlock()
			if stopped != nil {
				close(stopped.stop)
				<-stopped.done // that sampler has stopped when the last cancel returns
			}
		})
	}
}

// Subscribers is how many subscribers are connected now.
func (h *Hub) Subscribers() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.subs)
}

// Runs is how many times the sampler has been started: once per period with a subscriber.
func (h *Hub) Runs() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.runs
}

func (h *Hub) sample1(r *run) {
	defer close(r.done)
	stop := r.stop
	// A browser that comes back right after the last one left starts a new
	// sampler; it waits for the old one so the driver is read by one at a time.
	if r.prev != nil {
		<-r.prev.done
		r.prev = nil // do not keep every earlier sampler alive through the chain
	}
	ticker := time.NewTicker(h.interval)
	defer ticker.Stop()
	for {
		if s, err := h.sample(); err == nil {
			h.publish(s)
		}
		select {
		case <-stop:
			return
		case <-ticker.C:
		}
	}
}

func (h *Hub) publish(s Sample) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs {
		select {
		case ch <- s:
		default:
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- s:
			default:
			}
		}
	}
}
