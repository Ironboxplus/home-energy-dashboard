//go:build windows

package gpustat

import (
	"errors"
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

// openNVML loads nvml.dll (it ships with the driver, in System32) and returns
// a function reading device 0. No cgo: the exports are called through
// LazyDLL, so a machine without the DLL just reports unsupported.
func openNVML() (func() (Sample, error), error) {
	dll := windows.NewLazySystemDLL("nvml.dll")
	if err := dll.Load(); err != nil {
		return nil, fmt.Errorf("gpustat: nvml.dll not available: %w", err)
	}
	check := func(name string, code uintptr) error {
		return fmt.Errorf("gpustat: %s returned NVML status %d", name, code)
	}

	initProc := dll.NewProc("nvmlInit_v2")
	handleProc := dll.NewProc("nvmlDeviceGetHandleByIndex_v2")
	ratesProc := dll.NewProc("nvmlDeviceGetUtilizationRates")
	encProc := dll.NewProc("nvmlDeviceGetEncoderUtilization")
	decProc := dll.NewProc("nvmlDeviceGetDecoderUtilization")
	for _, p := range []*windows.LazyProc{initProc, handleProc, ratesProc, encProc, decProc} {
		if err := p.Find(); err != nil {
			return nil, err
		}
	}
	if code, _, _ := initProc.Call(); code != 0 {
		return nil, check("nvmlInit_v2", code)
	}

	var handle uintptr
	if code, _, _ := handleProc.Call(0, uintptr(unsafe.Pointer(&handle))); code != 0 {
		return nil, check("nvmlDeviceGetHandleByIndex_v2", code)
	}
	if handle == 0 {
		return nil, errors.New("gpustat: no GPU device 0")
	}

	return func() (Sample, error) {
		var rates struct{ GPU, Memory uint32 }
		if code, _, _ := ratesProc.Call(handle, uintptr(unsafe.Pointer(&rates))); code != 0 {
			return Sample{}, check("nvmlDeviceGetUtilizationRates", code)
		}
		s := Sample{GPU: int(rates.GPU)}
		var util, period uint32
		// Some boards do not report the video engines; that reads as 0, not an error.
		if code, _, _ := encProc.Call(handle, uintptr(unsafe.Pointer(&util)), uintptr(unsafe.Pointer(&period))); code == 0 {
			s.Enc = int(util)
		}
		util = 0
		if code, _, _ := decProc.Call(handle, uintptr(unsafe.Pointer(&util)), uintptr(unsafe.Pointer(&period))); code == 0 {
			s.Dec = int(util)
		}
		return s, nil
	}, nil
}
