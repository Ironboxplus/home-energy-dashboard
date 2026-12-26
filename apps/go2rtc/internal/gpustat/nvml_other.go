//go:build !windows

package gpustat

import "errors"

func openNVML() (func() (Sample, error), error) {
	return nil, errors.New("gpustat: NVML is only loaded on Windows")
}
