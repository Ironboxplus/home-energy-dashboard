package gpustat

import (
	"net/http"
	"time"

	"github.com/AlexxIT/go2rtc/internal/api"
	"github.com/AlexxIT/go2rtc/internal/app"
	"github.com/rs/zerolog"
)

const sampleInterval = time.Second

var (
	log zerolog.Logger
	hub *Hub
)

// Init registers GET /api/gpu/stream (SSE) and GET /api/gpu (status) when
// NVML loads. Without NVML nothing is registered, so both answer 404 and
// nothing else is affected.
func Init() {
	log = app.GetLogger("gpustat")
	sample, err := openNVML()
	if err != nil {
		log.Info().Err(err).Msg("[gpustat] GPU utilisation unavailable")
		return
	}
	hub = NewHub(sample, sampleInterval)
	api.HandleFunc("api/gpu/stream", streamHandler)
	api.HandleFunc("api/gpu", statusHandler)
}

func statusHandler(w http.ResponseWriter, _ *http.Request) {
	api.ResponseJSON(w, map[string]any{"supported": true, "subscribers": hub.Subscribers()})
}

func streamHandler(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	samples, cancel := hub.Subscribe()
	defer cancel()
	log.Debug().Int("subscribers", hub.Subscribers()).Msg("[gpustat] subscriber connected")
	defer func() { log.Debug().Msg("[gpustat] subscriber left") }()
	for {
		select {
		case <-r.Context().Done():
			return
		case s := <-samples:
			if _, err := w.Write(encodeEvent(s, time.Now())); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}
