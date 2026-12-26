package scopedfs

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestRootOpenUsesReadAtAndRejectsPathEscape(t *testing.T) {
	rootDir := t.TempDir()
	contents := bytes.Repeat([]byte("opra-range"), 1024)
	if err := os.WriteFile(filepath.Join(rootDir, "sample.mp4"), contents, 0o600); err != nil {
		t.Fatal(err)
	}
	root, err := NewRoot(rootDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, relativePath := range []string{"", "..\\outside.mp4", filepath.Join("..", "outside.mp4"), filepath.Join(rootDir, "sample.mp4")} {
		if _, err := root.Open(relativePath); err == nil {
			t.Fatalf("accepted unsafe path %q", relativePath)
		}
	}
	file, err := root.Open("sample.mp4")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	buffer := make([]byte, 37)
	n, err := file.ReadAt(buffer, 7)
	if err != nil {
		t.Fatal(err)
	}
	if n != len(buffer) || !bytes.Equal(buffer, contents[7:44]) {
		t.Fatal("ReadAt returned the wrong interval")
	}
	if _, err := file.ReadAt(make([]byte, 1), int64(len(contents))); err == nil || err != io.EOF {
		t.Fatalf("expected io.EOF past the end of the file, got %v", err)
	}
}

func TestRootRejectsSymlinkEscapingRootPlantedAfterConstruction(t *testing.T) {
	// NewRoot only validates the root itself, once. A link appearing under it
	// after that must still be refused on every Resolve/Open -- this is the
	// whole reason Resolve/Open re-run the safety chain instead of caching it.
	rootDir := t.TempDir()
	outside := t.TempDir()
	outsideFile := filepath.Join(outside, "outside.mp4")
	if err := os.WriteFile(outsideFile, []byte("private"), 0o600); err != nil {
		t.Fatal(err)
	}
	root, err := NewRoot(rootDir)
	if err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(rootDir, "escape.mp4")
	if err := os.Symlink(outsideFile, link); err != nil {
		t.Skipf("Windows symlink privilege unavailable: %v", err)
	}
	if _, err := root.Open("escape.mp4"); err == nil {
		t.Fatal("accepted symlink that resolves outside the root")
	}
	if _, err := root.Resolve("escape.mp4"); err == nil {
		t.Fatal("Resolve accepted symlink that resolves outside the root")
	}
}

func TestFingerprintDistinguishesFilesSharingSizeAndModTime(t *testing.T) {
	// Two files sharing length and mtime: a fingerprint built only from those
	// would call them the same source, so a seek in one could be served from
	// the other's cached generation.
	rootDir := t.TempDir()
	stamp := time.Now().Add(-time.Hour)
	for _, name := range []string{"first.mp4", "second.mp4"} {
		path := filepath.Join(rootDir, name)
		if err := os.WriteFile(path, []byte("same-length"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	root, err := NewRoot(rootDir)
	if err != nil {
		t.Fatal(err)
	}
	first, err := root.Open("first.mp4")
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	second, err := root.Open("second.mp4")
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	if first.Fingerprint() == second.Fingerprint() {
		t.Fatal("distinct sources reported the same fingerprint")
	}
}

func TestFingerprintChangesWhenFileIsReplacedInPlace(t *testing.T) {
	rootDir := t.TempDir()
	path := filepath.Join(rootDir, "clip.mp4")
	if err := os.WriteFile(path, []byte("original-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	root, err := NewRoot(rootDir)
	if err != nil {
		t.Fatal(err)
	}
	before, err := root.Open("clip.mp4")
	if err != nil {
		t.Fatal(err)
	}
	beforeFingerprint := before.Fingerprint()
	before.Close()

	future := time.Now().Add(time.Hour)
	if err := os.WriteFile(path, []byte("replaced-bytes-longer"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, future, future); err != nil {
		t.Fatal(err)
	}
	after, err := root.Open("clip.mp4")
	if err != nil {
		t.Fatal(err)
	}
	defer after.Close()
	if after.Fingerprint() == beforeFingerprint {
		t.Fatal("fingerprint did not change when the file was replaced in place")
	}
}

func TestNewRootRejectsRelativeAndNonDirectoryRoots(t *testing.T) {
	if _, err := NewRoot("relative/root"); err == nil {
		t.Fatal("accepted relative root")
	}
	if _, err := NewRoot(""); err == nil {
		t.Fatal("accepted empty root")
	}
	rootDir := t.TempDir()
	file := filepath.Join(rootDir, "not-a-directory")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := NewRoot(file); err == nil {
		t.Fatal("accepted a file as the root")
	}
}
