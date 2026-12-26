// Package toolchainguard pins what the Go toolchain must not be.
//
// Go 1.26.0 on Windows passes the address of a stack variable (rsan, the
// "from" length) to the overlapped WSARecvFrom behind every UDP ReadFrom
// (internal/poll/fd_windows.go). The kernel writes that length (16 for IPv4,
// 28 for IPv6) when a datagram arrives; if the garbage collector has shrunk
// or moved the parked goroutine's stack meanwhile, the write lands in memory
// that now belongs to something else. pion's ICE/WebRTC code keeps UDP
// ReadFrom goroutines parked all the time, so go2rtc built with 1.26.0
// crashed with 0xc0000005 at addresses that are a valid pointer with its high
// 32 bits replaced by 0x10 or 0x1c (FORK.md section 15). Go 1.26.5 keeps the
// length in a heap object; 1.25.x kept it in the (heap) operation struct.
package toolchainguard

import (
	"strconv"
	"strings"
)

// firstFixedPatch is the first 1.26 patch release known to carry the fix
// (the earliest one whose source was inspected; 1.26.1 to 1.26.4 were not).
const firstFixedPatch = 5

// UDPReadFromUnsafe reports whether a Go version string (runtime.Version())
// is a Windows toolchain with the stack-resident WSARecvFrom length: go1.26.0
// to go1.26.4. Versions it cannot parse are reported safe.
func UDPReadFromUnsafe(version string) bool {
	rest, ok := strings.CutPrefix(version, "go1.26")
	if !ok {
		return false
	}
	if rest == "" {
		return true // "go1.26" is the .0 release
	}
	rest, ok = strings.CutPrefix(rest, ".")
	if !ok {
		return false // go1.26rc1 and the like are not judged here
	}
	end := 0
	for end < len(rest) && rest[end] >= '0' && rest[end] <= '9' {
		end++
	}
	patch, err := strconv.Atoi(rest[:end])
	if err != nil {
		return false
	}
	return patch < firstFixedPatch
}
