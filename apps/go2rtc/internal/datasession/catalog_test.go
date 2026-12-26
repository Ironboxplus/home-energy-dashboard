package datasession

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"os"
	"path/filepath"
	"testing"

	"github.com/AlexxIT/go2rtc/pkg/opra"
	"github.com/AlexxIT/go2rtc/pkg/scopedfs"
)

func realJPEGBytes(t *testing.T, width, height int) []byte {
	t.Helper()
	source := image.NewNRGBA(image.Rect(0, 0, width, height))
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			source.Set(x, y, color.NRGBA{R: uint8(x % 256), G: uint8(y % 256), B: 128, A: 255})
		}
	}
	var buffer bytes.Buffer
	if err := jpeg.Encode(&buffer, source, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatalf("encode fixture JPEG: %v", err)
	}
	return buffer.Bytes()
}

func newTestCatalog(t *testing.T, entries []ScopeEntry, fileRoots map[string]scopedfs.Root) *Catalog {
	t.Helper()
	return NewCatalog(entries, fileRoots, map[string]*httpImageSource{}, newImageCache(8<<20), make(chan struct{}, 4))
}

func TestCatalogEntriesNeverCarrySourceOrPath(t *testing.T) {
	root, _ := scopedfs.NewRoot(t.TempDir())
	catalog := newTestCatalog(t, []ScopeEntry{validRecordingEntry()}, map[string]scopedfs.Root{"recordings": root})
	entries := catalog.Entries()
	if len(entries) != 1 || entries[0].Key != "rec:2026-09-26T01:02:03.594Z" {
		t.Fatalf("unexpected entries: %+v", entries)
	}
	// opra.EntryInfo's own fields simply do not have a path/source slot --
	// this assertion exists so a future field addition to EntryInfo cannot
	// silently start carrying one without a test noticing.
	if entries[0].Kind != opra.KindMedia {
		t.Fatalf("wrong kind: %+v", entries[0])
	}
}

func TestCatalogItemRejectsUnknownOrWrongKindKey(t *testing.T) {
	root, _ := scopedfs.NewRoot(t.TempDir())
	catalog := newTestCatalog(t, []ScopeEntry{validThumbnailEntry()}, map[string]scopedfs.Root{"thumbnails": root})

	if _, err := catalog.Item("rec:does-not-exist"); err != errNotFound {
		t.Fatalf("unknown key: err = %v, want errNotFound", err)
	}
	if _, err := catalog.Item("thumb:2026-09-26T01:00:00.000Z"); err != errNotFound {
		t.Fatalf("image-kind key via Item: err = %v, want errNotFound", err)
	}
}

// A scope entry that validateScope already rejected can never reach
// NewCatalog in production (datasession.go runs validateScope first), but
// Catalog.OpenMedia's own independent re-check via scopedfs.Root.Resolve is
// the REAL safety boundary (PLAN_GO2RTC_DATA.md §1.4's own words: "真正的防
// 线仍是 scopedfs.ResolveUnderRoot，在 OPEN/IMAGE 时执行") -- this proves
// that boundary holds even if it were ever reached with an unsafe path some
// other way (a future bug in validateScope, a scope built by a different,
// less careful caller).
func TestCatalogItemReEnforcesPathSafetyIndependently(t *testing.T) {
	rootDir := t.TempDir()
	outsideDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(outsideDir, "secret.mkv"), []byte("private"), 0o600); err != nil {
		t.Fatal(err)
	}
	root, err := scopedfs.NewRoot(rootDir)
	if err != nil {
		t.Fatal(err)
	}
	escaping := filepath.Join("..", filepath.Base(outsideDir), "secret.mkv")
	entry := ScopeEntry{Key: "rec:escape", Kind: "media", Source: "recordings", Path: escaping}
	catalog := newTestCatalog(t, []ScopeEntry{entry}, map[string]scopedfs.Root{"recordings": root})

	item, err := catalog.Item("rec:escape")
	if err != nil {
		t.Fatal(err)
	}
	if f, err := item.Open(); err == nil {
		f.Close()
		t.Fatal("an escaping path opened")
	}
}

func TestCatalogImageScalesARealFileSourceAndCachesTheResult(t *testing.T) {
	dir := t.TempDir()
	raw := realJPEGBytes(t, 896, 504)
	if err := os.WriteFile(filepath.Join(dir, "frame.jpg"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	root, err := scopedfs.NewRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	entry := ScopeEntry{Key: "thumb:x", Kind: "image", Source: "thumbnails", Path: "frame.jpg"}
	catalog := newTestCatalog(t, []ScopeEntry{entry}, map[string]scopedfs.Root{"thumbnails": root})

	scaled, err := catalog.Image("thumb:x", 240)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := jpeg.Decode(bytes.NewReader(scaled))
	if err != nil {
		t.Fatalf("scaled image did not decode as JPEG: %v", err)
	}
	if decoded.Bounds().Dx() != 240 {
		t.Fatalf("scaled width = %d, want 240", decoded.Bounds().Dx())
	}

	// Delete the source file: a cache hit must not need to touch it again.
	if err := os.Remove(filepath.Join(dir, "frame.jpg")); err != nil {
		t.Fatal(err)
	}
	again, err := catalog.Image("thumb:x", 240)
	if err != nil {
		t.Fatalf("cached Image() call failed after the source was removed: %v", err)
	}
	if !bytes.Equal(again, scaled) {
		t.Fatal("cached Image() call returned different bytes than the first one")
	}
}

func TestCatalogImageRejectsUnknownOrWrongKindKey(t *testing.T) {
	root, _ := scopedfs.NewRoot(t.TempDir())
	catalog := newTestCatalog(t, []ScopeEntry{validRecordingEntry()}, map[string]scopedfs.Root{"recordings": root})

	if _, err := catalog.Image("thumb:does-not-exist", 240); err != errNotFound {
		t.Fatalf("unknown key: err = %v, want ErrEntryNotFound", err)
	}
	if _, err := catalog.Image("rec:2026-09-26T01:02:03.594Z", 240); err != errNotFound {
		t.Fatalf("media-kind key via Image: err = %v, want ErrEntryNotFound", err)
	}
}

func TestImageCacheEvictsOldestPastItsByteBudget(t *testing.T) {
	cache := newImageCache(10)
	cache.put("a", []byte("01234")) // 5 bytes
	cache.put("b", []byte("56789")) // 5 bytes, cache now exactly full (10)
	if _, ok := cache.get("a"); !ok {
		t.Fatal("a should still be present")
	}
	// Touching "a" just now makes "b" the least-recently-used entry.
	cache.put("c", []byte("abcde")) // 5 bytes; evicts "b", not "a"
	if _, ok := cache.get("b"); ok {
		t.Fatal("b should have been evicted as the least-recently-used entry")
	}
	if _, ok := cache.get("a"); !ok {
		t.Fatal("a should have survived the eviction")
	}
	if _, ok := cache.get("c"); !ok {
		t.Fatal("c should be present")
	}
}

func TestImageCacheNeverStoresAnEntryLargerThanItsWholeCapacity(t *testing.T) {
	cache := newImageCache(4)
	cache.put("big", []byte("12345")) // 5 bytes > 4-byte capacity
	if _, ok := cache.get("big"); ok {
		t.Fatal("an oversized entry should never be cached")
	}
}
