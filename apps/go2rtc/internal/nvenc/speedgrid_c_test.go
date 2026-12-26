package nvenc

// Compiles the real speedgrid.h that media.c includes and runs it against the
// Go reference on the same timestamp sequences. cgo is not allowed in _test
// files, so the C side is a tiny program built with the host C compiler.

import (
	"bufio"
	"bytes"
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

const speedGridHarness = `
#include <stdio.h>
#include <stdlib.h>
#include "speedgrid.h"
int main(int argc, char **argv) {
    SpeedGrid g;
    long long pts;
    int has;
    int speed = atoi(argv[1]), fps = atoi(argv[2]);
    speedgrid_init(&g, speed, fps);
    while (scanf("%lld %d", &pts, &has) == 2) {
        int64_t out = 0;
        int keep = speedgrid_select(&g, pts, has, &out);
        printf("%d %lld\n", keep, (long long)out);
    }
    return 0;
}
`

func buildSpeedGridHarness(t *testing.T) string {
	t.Helper()
	cc, err := exec.LookPath("gcc")
	if err != nil {
		if cc, err = exec.LookPath("cc"); err != nil {
			t.Skip("no C compiler on PATH; speedgrid.h parity not checked here")
		}
	}
	dir := t.TempDir()
	src := filepath.Join(dir, "h.c")
	if err := os.WriteFile(src, []byte(speedGridHarness), 0o644); err != nil {
		t.Fatal(err)
	}
	exe := filepath.Join(dir, "h.exe")
	cmd := exec.Command(cc, "-Wall", "-Werror", "-I", ".", "-o", exe, src)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("compile speedgrid.h harness: %v\n%s", err, out)
	}
	return exe
}

func TestSpeedGridCHeaderMatchesGoReference(t *testing.T) {
	exe := buildSpeedGridHarness(t)
	r := rand.New(rand.NewSource(7))

	type frame struct {
		pts int64
		has bool
	}
	sequences := map[string][]frame{}
	steady := func(n int, fps, start int64) []frame {
		f := make([]frame, n)
		for i := range f {
			f[i] = frame{start + ticksToUs(int64(i)*90000/fps), true}
		}
		return f
	}
	sequences["steady15"] = steady(900, 15, 987654321)
	sequences["steady30"] = steady(900, 30, 0)
	jit := steady(900, 15, 1_000_000)
	for i := 1; i < len(jit); i++ {
		jit[i].pts += int64(r.Intn(40001)) - 20000
	}
	sequences["jitter"] = jit
	gap := steady(600, 15, 0)
	for i := 200; i < len(gap); i++ {
		gap[i].pts += 33_000_000
	}
	sequences["gap"] = gap
	rewind := append(steady(200, 15, 50_000_000), steady(200, 15, 0)...)
	sequences["rewind"] = rewind
	nopts := steady(300, 15, 0)
	for i := range nopts {
		if i%7 == 3 || i < 2 {
			nopts[i].has = false
		}
	}
	sequences["nopts"] = nopts
	rnd := make([]frame, 2000)
	var cur int64
	for i := range rnd {
		cur += int64(r.Intn(200_000))
		if r.Intn(10) == 0 {
			cur -= int64(r.Intn(3_000_000))
		}
		rnd[i] = frame{cur, r.Intn(20) != 0}
	}
	sequences["random"] = rnd

	for name, seq := range sequences {
		for _, speed := range []int{2, 4, 10} {
			var in bytes.Buffer
			for _, f := range seq {
				has := 0
				if f.has {
					has = 1
				}
				fmt.Fprintf(&in, "%d %d\n", f.pts, has)
			}
			cmd := exec.Command(exe, strconv.Itoa(speed), "15")
			cmd.Stdin = &in
			out, err := cmd.Output()
			if err != nil {
				t.Fatalf("%s N=%d: run harness: %v", name, speed, err)
			}
			g := NewSpeedGrid(speed, 15)
			sc := bufio.NewScanner(bytes.NewReader(out))
			kept := 0
			for i, f := range seq {
				if !sc.Scan() {
					t.Fatalf("%s N=%d: harness output ended at frame %d", name, speed, i)
				}
				parts := strings.Fields(sc.Text())
				cKeep := parts[0] == "1"
				cOut, _ := strconv.ParseInt(parts[1], 10, 64)
				goOut, goKeep := g.Select(f.pts, f.has)
				if cKeep != goKeep || (goKeep && cOut != goOut) {
					t.Fatalf("%s N=%d frame %d: C=(%v,%d) Go=(%v,%d)", name, speed, i, cKeep, cOut, goKeep, goOut)
				}
				if goKeep {
					kept++
				}
			}
			if kept == 0 {
				t.Fatalf("%s N=%d: nothing kept, the comparison proves nothing", name, speed)
			}
		}
	}
}
