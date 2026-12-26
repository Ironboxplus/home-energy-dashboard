//go:build windows

package toolchainguard

import (
	"bytes"
	"net"
	"runtime"
	"sync"
	"testing"
)

const (
	readers = 48
	canary  = 0xAA
)

// grow forces the goroutine's stack up to a few hundred KB and returns, so
// the next GC finds a mostly empty big stack and shrinks it, which is the
// move that strands the address a pending WSARecvFrom holds.
//
//go:noinline
func grow(depth int) byte {
	var pad [32 << 10]byte
	pad[depth%len(pad)] = byte(depth)
	if depth > 0 {
		return grow(depth-1) + pad[depth%len(pad)]
	}
	return pad[0]
}

// Real UDP sockets, real datagrams, the real runtime: parked ReadFrom calls
// have their stacks shrunk by the GC, the datagrams then arrive, and the
// stacks and heap spans freed by the shrink must not change under the other
// goroutines that reuse them. On go1.26.0 the kernel's late write of the
// sockaddr length (16) lands in them and a canary byte changes.
func TestUDPReadFromDoesNotWriteIntoFreedStacks(t *testing.T) {
	conns := make([]*net.UDPConn, readers)
	received := make(chan struct{}, readers)
	var parked sync.WaitGroup
	for i := range conns {
		c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		conns[i] = c
		defer c.Close()
		parked.Add(1)
		go func() {
			grow(6)
			buf := make([]byte, 1500)
			parked.Done()
			if _, _, err := c.ReadFromUDP(buf); err == nil {
				received <- struct{}{}
			}
		}()
	}
	parked.Wait()
	// the readers are about to block (or already have); shrink their stacks
	for i := 0; i < 4; i++ {
		runtime.GC()
		runtime.Gosched()
	}

	// goroutines and heap blocks of the sizes that were just freed, each
	// filled with a canary the stray write would change
	const holders = 64
	ready := make(chan struct{}, holders)
	release := make(chan struct{})
	corrupt := make(chan string, holders*2)
	var wg sync.WaitGroup
	for i := 0; i < holders; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var stack [96 << 10]byte
			for j := range stack {
				stack[j] = canary
			}
			heap := bytes.Repeat([]byte{canary}, 160<<10)
			ready <- struct{}{}
			<-release
			if bytes.Count(stack[:], []byte{canary}) != len(stack) {
				corrupt <- "stack"
			}
			if bytes.Count(heap, []byte{canary}) != len(heap) {
				corrupt <- "heap"
			}
		}()
	}
	for i := 0; i < holders; i++ {
		<-ready
	}

	sender, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer sender.Close()
	for _, c := range conns {
		if _, err := sender.WriteToUDP([]byte("x"), c.LocalAddr().(*net.UDPAddr)); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < readers; i++ {
		<-received // each parked ReadFrom completed: the kernel has written its results
	}
	close(release)
	wg.Wait()
	close(corrupt)
	var where []string
	for w := range corrupt {
		where = append(where, w)
	}
	if len(where) > 0 {
		t.Fatalf("%d canary regions changed after UDP datagrams completed parked ReadFroms (%v) on %s", len(where), where, runtime.Version())
	}
}
