package datasession

// catalog.go implements pkg/opra.Catalog for one data session's already-
// validated scope (scope.go). It is the one place source+path ever get
// resolved against a real filesystem or a real (loopback-only) HTTP source
// -- everything above this (datasession.go's handler, scope.go's static
// checks) only ever sees keys and configured source names.
import (
	"container/list"
	"context"
	"errors"
	"fmt"
	"io"
	"sort"
	"sync"
	"time"

	"github.com/AlexxIT/go2rtc/internal/ondemand"
	"github.com/AlexxIT/go2rtc/pkg/imagescale"
	"github.com/AlexxIT/go2rtc/pkg/opra"
	"github.com/AlexxIT/go2rtc/pkg/scopedfs"
)

// imageDecodeTimeout bounds how long Catalog.Image waits for a free global
// decode slot (imageSemaphore) before giving up -- a caller stuck behind a
// burst of other sessions' decodes gets an honest ERROR instead of hanging
// the browser's IMAGE request forever.
const imageDecodeTimeout = 10 * time.Second

var errNotFound = errors.New("datasession: entry not found in scope")

// entryRecord is one scope entry plus what Catalog needs to actually open
// it -- opra.Entry (announced in HELLO) is derived from it, never the
// reverse.
type entryRecord struct {
	info   opra.Entry
	source string
	kind   sourceKind
	path   string
}

// Catalog implements pkg/opra.Catalog for one session's scope. fileRoots/
// httpSources/imageCache/imageSemaphore are shared, process-wide (built once
// in Init) -- only entries/byKey are unique per session.
type Catalog struct {
	entries []opra.Entry
	byKey   map[string]*entryRecord

	fileRoots      map[string]scopedfs.Root
	httpSources    map[string]*httpImageSource
	imageCache     *imageCache
	imageSemaphore chan struct{}
}

// NewCatalog builds a Catalog from an already-validated scope (the caller
// must have run validateScope first -- this constructor trusts entry.Source
// to name something present in fileRoots/httpSources and does not
// re-validate path shape).
func NewCatalog(entries []ScopeEntry, fileRoots map[string]scopedfs.Root, httpSources map[string]*httpImageSource, imageCache *imageCache, imageSemaphore chan struct{}) *Catalog {
	catalog := &Catalog{
		byKey:          make(map[string]*entryRecord, len(entries)),
		fileRoots:      fileRoots,
		httpSources:    httpSources,
		imageCache:     imageCache,
		imageSemaphore: imageSemaphore,
	}
	for _, entry := range entries {
		kind := sourceFile
		if _, isHTTP := httpSources[entry.Source]; isHTTP {
			kind = sourceHTTP
		}
		record := &entryRecord{
			info: opra.Entry{
				Key: entry.Key, Kind: opra.EntryKind(entry.Kind),
				StartMs: entry.StartMs, DurationMs: entry.DurationMs, Label: entry.Label,
			},
			source: entry.Source, kind: kind, path: entry.Path,
		}
		catalog.byKey[entry.Key] = record
		catalog.entries = append(catalog.entries, record.info)
	}
	return catalog
}

func (catalog *Catalog) Entries() []opra.Entry { return catalog.entries }

// Item names a scope recording for ondemand; the file is opened (and its path
// re-checked by scopedfs) only when the stream reaches it.
func (catalog *Catalog) Item(key string) (ondemand.Item, error) {
	record, ok := catalog.byKey[key]
	if !ok || record.info.Kind != opra.KindMedia || record.kind != sourceFile {
		return ondemand.Item{}, errNotFound
	}
	root, ok := catalog.fileRoots[record.source]
	if !ok {
		return ondemand.Item{}, errNotFound
	}
	return ondemand.Item{Key: key, Open: func() (ondemand.File, error) { return root.Open(record.path) }}, nil
}

// Following is the recording `key` and every later recording of its source in the scope, oldest first: what a
// PLAY with follow plays, so a visit's end carries on into the day's next ones without the browser listing them.
func (catalog *Catalog) Following(key string) ([]ondemand.Item, error) {
	first, ok := catalog.byKey[key]
	if !ok {
		return nil, errNotFound
	}
	later := []*entryRecord{first}
	for _, entry := range catalog.entries {
		record := catalog.byKey[entry.Key]
		if record != first && record.source == first.source && record.info.Kind == opra.KindMedia && record.info.StartMs > first.info.StartMs {
			later = append(later, record)
		}
	}
	sort.SliceStable(later[1:], func(i, j int) bool { return later[1+i].info.StartMs < later[1+j].info.StartMs })
	items := make([]ondemand.Item, 0, len(later))
	for _, record := range later {
		item, err := catalog.Item(record.info.Key)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, nil
}

func (catalog *Catalog) Image(key string, width int) ([]byte, error) {
	record, ok := catalog.byKey[key]
	if !ok || record.info.Kind != opra.KindImage {
		return nil, errNotFound
	}

	// Checked BEFORE touching the source at all, deliberately not keyed on a
	// file's mtime/fingerprint the way go2rtc.yaml's own doc comment
	// (go2rtc.yaml.example) once sketched: a cache hit must survive the
	// source file being rotated/deleted out from under it (the whole point
	// of caching a SCALED result is to stop re-reading+re-decoding the same
	// source on every request), and there is no way to obtain a freshness
	// signal without first successfully opening the very file the cache is
	// trying to avoid touching. This is fine in practice: a thumbnail's
	// filename is timestamp-derived and never reused for different content
	// (`.11`'s own naming convention), and an opera poster/trickplay tile is
	// a library-scan artifact tied to a stable itemId that does not change
	// without a fresh library scan, which restarts go2rtc's own process via
	// the normal deploy path anyway.
	cacheKey := fmt.Sprintf("%s:%s:%d", record.source, record.path, width)
	if cached, hit := catalog.imageCache.get(cacheKey); hit {
		return cached, nil
	}

	raw, err := catalog.readRawImage(record)
	if err != nil {
		return nil, err
	}

	select {
	case catalog.imageSemaphore <- struct{}{}:
	case <-time.After(imageDecodeTimeout):
		return nil, fmt.Errorf("datasession: too many concurrent image decodes")
	}
	defer func() { <-catalog.imageSemaphore }()

	scaled, err := imagescale.Encode(raw, width)
	if err != nil {
		return nil, err
	}
	catalog.imageCache.put(cacheKey, scaled)
	return scaled, nil
}

// readRawImage returns the source's undecoded bytes, only ever called on an
// image-cache miss (Image, above).
func (catalog *Catalog) readRawImage(record *entryRecord) ([]byte, error) {
	switch record.kind {
	case sourceFile:
		root, ok := catalog.fileRoots[record.source]
		if !ok {
			return nil, errNotFound
		}
		file, err := root.Open(record.path)
		if err != nil {
			return nil, errNotFound
		}
		defer file.Close()
		size := file.Size()
		if size == 0 || size > imagescale.MaxSourceBytes {
			return nil, fmt.Errorf("datasession: image source size out of bounds")
		}
		raw := make([]byte, size)
		if _, err := file.ReadAt(raw, 0); err != nil && err != io.EOF {
			return nil, fmt.Errorf("datasession: read image source: %w", err)
		}
		return raw, nil
	case sourceHTTP:
		source, ok := catalog.httpSources[record.source]
		if !ok {
			return nil, errNotFound
		}
		ctx, cancel := context.WithTimeout(context.Background(), imageDecodeTimeout)
		defer cancel()
		raw, err := source.fetch(ctx, record.path)
		if err != nil {
			return nil, fmt.Errorf("datasession: fetch http image: %w", err)
		}
		return raw, nil
	default:
		return nil, errNotFound
	}
}

// imageCache is a byte-budget LRU shared across every session this process
// serves (Init builds one, sized by go2rtc.yaml's image_cache_mb): two
// different sessions asking for the same thumbnail at the same width is the
// common case (a camera timeline reopened, an opera poster wall revisited),
// and re-decoding a JPEG that was just decoded a second ago for a different
// browser tab is pure waste.
type imageCache struct {
	mu            sync.Mutex
	capacityBytes int64
	usedBytes     int64
	order         *list.List
	items         map[string]*list.Element
}

type imageCacheEntry struct {
	key   string
	value []byte
}

func newImageCache(capacityBytes int64) *imageCache {
	return &imageCache{capacityBytes: capacityBytes, order: list.New(), items: make(map[string]*list.Element)}
}

func (cache *imageCache) get(key string) ([]byte, bool) {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	element, ok := cache.items[key]
	if !ok {
		return nil, false
	}
	cache.order.MoveToFront(element)
	return element.Value.(*imageCacheEntry).value, true
}

func (cache *imageCache) put(key string, value []byte) {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if cache.capacityBytes <= 0 {
		return
	}
	if existing, ok := cache.items[key]; ok {
		cache.usedBytes -= int64(len(existing.Value.(*imageCacheEntry).value))
		cache.order.Remove(existing)
		delete(cache.items, key)
	}
	if int64(len(value)) > cache.capacityBytes {
		return // larger than the whole cache: not worth evicting everything else for
	}
	element := cache.order.PushFront(&imageCacheEntry{key: key, value: value})
	cache.items[key] = element
	cache.usedBytes += int64(len(value))
	for cache.usedBytes > cache.capacityBytes {
		oldest := cache.order.Back()
		if oldest == nil {
			break
		}
		entry := oldest.Value.(*imageCacheEntry)
		cache.usedBytes -= int64(len(entry.value))
		cache.order.Remove(oldest)
		delete(cache.items, entry.key)
	}
}
