package streams

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"testing"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/stretchr/testify/require"
)

// The dashboard's speed switch is a DELETE of the old session's streams right
// next to a PUT of the new one, while other tools list /api/streams. Run under
// `go test -race` (CGO_ENABLED=1): before the fix the unlocked delete in
// apiStreams crashed the whole process with "concurrent map writes".
func TestStreamsAPIIsSafeUnderConcurrentPutDeleteAndList(t *testing.T) {
	HandleFunc("racetest", func(url string) (core.Producer, error) { return nil, nil })

	call := func(method, target string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		apiStreams(w, httptest.NewRequest(method, target, nil))
		return w
	}

	const workers = 8
	const rounds = 150
	var wg sync.WaitGroup
	for worker := 0; worker < workers; worker++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := 0; i < rounds; i++ {
				name := "race_" + strconv.Itoa(worker) + "_" + strconv.Itoa(i)
				// PUT creates the stream (the config write is disabled in tests, so it answers 400 after creating it)
				call("PUT", "/api/streams?name="+name+"&src=racetest://"+name)
				// the list encodes every stream while others are written
				if w := call("GET", "/api/streams"); w.Code != http.StatusOK {
					t.Errorf("list answered %d", w.Code)
				}
				call("GET", "/api/streams?src="+name)
				call("GET", "/api/streams.dot")
				apiStreamsDOT(httptest.NewRecorder(), httptest.NewRequest("GET", "/api/streams.dot?src="+name, nil))
				call("DELETE", "/api/streams?src="+name)
			}
		}(worker)
	}
	wg.Wait()

	for worker := 0; worker < workers; worker++ {
		for i := 0; i < rounds; i++ {
			require.Nil(t, Get("race_"+strconv.Itoa(worker)+"_"+strconv.Itoa(i)), "deleted stream is gone")
		}
	}
}

func TestSnapshotStreamsIsACopy(t *testing.T) {
	stream, err := New("snapshot_copy", "racetest://x")
	require.NoError(t, err)
	defer Delete("snapshot_copy")

	snapshot := snapshotStreams()
	require.Same(t, stream, snapshot["snapshot_copy"])
	delete(snapshot, "snapshot_copy")
	require.Same(t, stream, Get("snapshot_copy"), "deleting from the snapshot leaves the live map alone")
}
