package toolchainguard

import (
	"runtime"
	"testing"
)

func TestUDPReadFromUnsafeVersions(t *testing.T) {
	for version, want := range map[string]bool{
		"go1.26":     true,
		"go1.26.0":   true,
		"go1.26.4":   true,
		"go1.26.5":   false,
		"go1.26.8":   false,
		"go1.27.0":   false,
		"go1.25.4":   false,
		"go1.26rc1":  false,
		"devel +abc": false,
	} {
		if got := UDPReadFromUnsafe(version); got != want {
			t.Errorf("UDPReadFromUnsafe(%q) = %v, want %v", version, got, want)
		}
	}
}

// The build gate: a go2rtc.exe built by an affected toolchain crashes under
// WebRTC load. Fails the test run instead of shipping that binary.
func TestBuildToolchainIsNotAffected(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("the stack-resident WSARecvFrom length is a Windows-only defect")
	}
	if UDPReadFromUnsafe(runtime.Version()) {
		t.Fatalf("%s corrupts memory on Windows (overlapped WSARecvFrom writes to a stack slot); build with go1.26.5 or newer", runtime.Version())
	}
}
