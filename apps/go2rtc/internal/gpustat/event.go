// Package gpustat streams the GPU's live utilisation as Server-Sent Events
// (GET /api/gpu/stream), so a viewer's player can say "家里电脑忙" the moment the
// decoder or encoder saturates, without anyone polling over the network.
//
// Utilisation comes from NVML (nvml.dll, shipped with the NVIDIA driver),
// loaded at run time with no cgo. Where NVML is not there (non-Windows, no
// driver) the module reports unsupported and registers nothing.
package gpustat

import (
	"encoding/json"
	"time"
)

// Sample is one reading, in percent.
type Sample struct {
	GPU int `json:"gpu"`
	Enc int `json:"enc"`
	Dec int `json:"dec"`
}

type event struct {
	Sample
	At string `json:"at"`
}

// encodeEvent renders one SSE message: `data: {"gpu":N,"enc":N,"dec":N,"at":"<iso>"}` and a blank line.
func encodeEvent(s Sample, at time.Time) []byte {
	body, _ := json.Marshal(event{Sample: s, At: at.UTC().Format(time.RFC3339Nano)})
	return append(append([]byte("data: "), body...), '\n', '\n')
}
