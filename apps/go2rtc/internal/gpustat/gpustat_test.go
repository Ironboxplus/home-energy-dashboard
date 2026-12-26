package gpustat

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestEncodeEvent(t *testing.T) {
	at := time.Date(2026, 10, 10, 12, 30, 45, 123_000_000, time.FixedZone("x", 8*3600))
	got := string(encodeEvent(Sample{GPU: 91, Enc: 12, Dec: 100}, at))
	want := "data: {\"gpu\":91,\"enc\":12,\"dec\":100,\"at\":\"2026-10-10T04:30:45.123Z\"}\n\n"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
	// One data line, parseable as the documented shape.
	var parsed map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSuffix(strings.TrimPrefix(got, "data: "), "\n\n")), &parsed); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"gpu", "enc", "dec", "at"} {
		if _, ok := parsed[key]; !ok {
			t.Fatalf("missing %q", key)
		}
	}
}

func TestHubSamplesOnlyWhileSubscribed(t *testing.T) {
	var calls atomic.Int64
	hub := NewHub(func() (Sample, error) {
		n := calls.Add(1)
		return Sample{GPU: int(n)}, nil
	}, 5*time.Millisecond)

	if hub.Subscribers() != 0 || calls.Load() != 0 || hub.Runs() != 0 {
		t.Fatal("an idle hub must not sample")
	}

	first, cancelFirst := hub.Subscribe()
	second, cancelSecond := hub.Subscribe()
	if hub.Subscribers() != 2 {
		t.Fatalf("subscribers = %d, want 2", hub.Subscribers())
	}
	if hub.Runs() != 1 {
		t.Fatalf("a second subscriber must share the sampler, runs = %d", hub.Runs())
	}
	// Both receive real samples from the one sampler.
	for _, ch := range []<-chan Sample{first, second} {
		select {
		case s := <-ch:
			if s.GPU < 1 {
				t.Fatalf("sample %+v", s)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("no sample")
		}
	}

	cancelFirst()
	cancelFirst() // cancelling twice is harmless
	if hub.Subscribers() != 1 {
		t.Fatalf("subscribers = %d, want 1", hub.Subscribers())
	}
	cancelSecond()
	if hub.Subscribers() != 0 {
		t.Fatalf("subscribers = %d, want 0", hub.Subscribers())
	}

	// The sampler has stopped when the last cancel returns: the count no longer moves.
	stopped := calls.Load()
	time.Sleep(40 * time.Millisecond)
	if calls.Load() != stopped {
		t.Fatal("the sampler kept running after the last subscriber left")
	}

	// A new subscriber starts it again.
	_, cancel := hub.Subscribe()
	defer cancel()
	if hub.Runs() != 2 {
		t.Fatalf("runs = %d, want 2", hub.Runs())
	}
}

func TestHubSkipsFailedReadingsAndKeepsGoing(t *testing.T) {
	var calls atomic.Int64
	hub := NewHub(func() (Sample, error) {
		if calls.Add(1) == 1 {
			return Sample{}, errors.New("transient")
		}
		return Sample{GPU: 7}, nil
	}, 5*time.Millisecond)
	ch, cancel := hub.Subscribe()
	defer cancel()
	select {
	case s := <-ch:
		if s.GPU != 7 {
			t.Fatalf("sample %+v", s)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no sample after a failed reading")
	}
}

func TestHubSlowSubscriberGetsTheNewestAndDoesNotBlockOthers(t *testing.T) {
	var n atomic.Int64
	hub := NewHub(func() (Sample, error) { return Sample{GPU: int(n.Add(1))}, nil }, 2*time.Millisecond)
	slow, cancelSlow := hub.Subscribe()
	defer cancelSlow()
	fast, cancelFast := hub.Subscribe()
	defer cancelFast()
	// Never reading `slow` must not stop `fast` from receiving.
	last := 0
	for i := 0; i < 5; i++ {
		select {
		case s := <-fast:
			if s.GPU <= last {
				t.Fatalf("samples went backwards: %d after %d", s.GPU, last)
			}
			last = s.GPU
		case <-time.After(2 * time.Second):
			t.Fatal("fast subscriber starved")
		}
	}
	// The slow one holds a recent sample, not the very first one.
	time.Sleep(20 * time.Millisecond)
	if s := <-slow; s.GPU < 2 {
		t.Fatalf("slow subscriber kept a stale sample %+v", s)
	}
}

// The last subscriber leaving while a new one arrives must neither hang the
// leaver nor lose the newcomer's sampler. Run under -race.
func TestHubLastCancelRacingANewSubscribe(t *testing.T) {
	var n atomic.Int64
	hub := NewHub(func() (Sample, error) { return Sample{GPU: int(n.Add(1))}, nil }, time.Millisecond)

	for i := 0; i < 300; i++ {
		_, cancelOld := hub.Subscribe()
		runsBefore := hub.Runs()

		var newcomer func()
		var samples <-chan Sample
		start := make(chan struct{})
		cancelled := make(chan struct{})
		subscribed := make(chan struct{})
		go func() {
			<-start
			cancelOld()
			close(cancelled)
		}()
		go func() {
			<-start
			samples, newcomer = hub.Subscribe()
			close(subscribed)
		}()
		close(start)

		select {
		case <-cancelled:
		case <-time.After(5 * time.Second):
			t.Fatalf("round %d: the departing subscriber's cancel hung", i)
		}
		<-subscribed
		if got := hub.Subscribers(); got != 1 {
			t.Fatalf("round %d: subscribers = %d, want 1", i, got)
		}
		// Either the newcomer joined before the leaver went (one sampler kept) or after (a second one started).
		if added := hub.Runs() - runsBefore; added != 0 && added != 1 {
			t.Fatalf("round %d: %d samplers started, want 0 or 1", i, added)
		}
		select {
		case <-samples:
		case <-time.After(5 * time.Second):
			t.Fatalf("round %d: the newcomer never got a sample", i)
		}

		leaving := make(chan struct{})
		go func() { newcomer(); close(leaving) }()
		select {
		case <-leaving:
		case <-time.After(5 * time.Second):
			t.Fatalf("round %d: the newcomer's cancel hung", i)
		}
		if got := hub.Subscribers(); got != 0 {
			t.Fatalf("round %d: subscribers = %d after everyone left", i, got)
		}
	}

	// Nothing is left sampling.
	stopped := n.Load()
	time.Sleep(30 * time.Millisecond)
	if n.Load() != stopped {
		t.Fatal("a sampler kept running after the last subscriber left")
	}
}

// The stream handler over a real HTTP connection, fed by a real sampler function.
func TestStreamHandlerWritesOneEventPerSampleAndReleasesTheSampler(t *testing.T) {
	var n atomic.Int64
	hub = NewHub(func() (Sample, error) { return Sample{GPU: int(n.Add(1)), Enc: 2, Dec: 3}, nil }, 5*time.Millisecond)
	defer func() { hub = nil }()

	server := httptest.NewServer(http.HandlerFunc(streamHandler))
	defer server.Close()

	ctx, cancel := context.WithCancel(context.Background())
	request, _ := http.NewRequestWithContext(ctx, http.MethodGet, server.URL, nil)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	if got := response.Header.Get("Content-Type"); got != "text/event-stream" {
		t.Fatalf("content type %q", got)
	}
	reader := bufio.NewReader(response.Body)
	for i := 0; i < 3; i++ {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(line, "data: {\"gpu\":") || !strings.Contains(line, "\"enc\":2,\"dec\":3") {
			t.Fatalf("line %q", line)
		}
		if blank, _ := reader.ReadString('\n'); blank != "\n" {
			t.Fatalf("event not terminated by a blank line: %q", blank)
		}
	}
	if hub.Subscribers() != 1 {
		t.Fatalf("subscribers = %d, want 1", hub.Subscribers())
	}
	cancel()
	response.Body.Close()
	deadline := time.Now().Add(2 * time.Second)
	for hub.Subscribers() != 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if hub.Subscribers() != 0 {
		t.Fatal("the subscriber was not released when the client left")
	}
}

// Real NVML: runs where nvml.dll loads (a machine with an NVIDIA driver), skips elsewhere.
func TestRealNVMLReadsUtilisation(t *testing.T) {
	sample, err := openNVML()
	if err != nil {
		t.Skipf("NVML not available here: %v", err)
	}
	for i := 0; i < 3; i++ {
		s, err := sample()
		if err != nil {
			t.Fatal(err)
		}
		for name, value := range map[string]int{"gpu": s.GPU, "enc": s.Enc, "dec": s.Dec} {
			if value < 0 || value > 100 {
				t.Fatalf("%s utilisation %d is not a percentage", name, value)
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
}
