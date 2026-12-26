// Package scopedfs is a rooted, read-only filesystem accessor for
// internal/datasession's Catalog implementations (PLAN_GO2RTC_DATA.md §1.2).
// It is the generalized, package-independent form of
// apps/opera-media-agent/internal/provider/localfs.go's resolveUnderRoot/
// Handle: that file validated one path once, at construction, for a single
// standalone video. datasession opens whatever relative path a `.88`-posted
// scope entry names, against whichever root that entry's source configures
// (camera recordings root, camera thumbnails root, or the Jellyfin library
// root for opera) -- so the safety chain has to be a reusable primitive, not
// bespoke per-caller string surgery, and it has to re-run on every Open, not
// just once, because a root's contents change while go2rtc keeps running.
package scopedfs

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// ErrUnsafePath is returned by Root.Resolve/Root.Open for any relative path
// that is empty, absolute, drive-qualified, climbs out with "..", or --
// after symlink resolution -- lands outside the root. It is one error for
// all of those cases on purpose: a caller mapping it to an OPRA "not-found"
// (never "bad-request") must not be able to use the distinction to probe
// which specific rule tripped.
var ErrUnsafePath = errors.New("scopedfs: unsafe path")

// MediaExtensions is an optional defense-in-depth allow-list a Catalog may
// consult before calling Root.Open on a scope entry's path: scope entries
// come from the dashboard (already trusted to have built them from its own
// Agent DVR/Jellyfin metadata), but nothing stops a future caller from
// wiring an entry to an arbitrary relative path, and this catches that
// class of bug for free.
var MediaExtensions = map[string]bool{
	".mp4": true, ".mkv": true, ".mov": true, ".m4v": true, ".webm": true, ".ts": true,
}

// Root is one resolved, validated root directory. Constructing it once and
// reusing it is not an optimization over resolving the root string on every
// call -- filepath.EvalSymlinks on the root itself is assumed stable for the
// life of a process (deploy/camera-go2rtc's roots are bind mounts set up
// before go2rtc starts), whereas a path UNDER the root is never assumed
// stable, which is why Resolve/Open re-run the full chain every time.
type Root struct{ real string }

// NewRoot validates root and resolves it through symlinks once. root must be
// an absolute path to an existing directory.
func NewRoot(root string) (Root, error) {
	if root == "" {
		return Root{}, fmt.Errorf("scopedfs: root is required")
	}
	if !filepath.IsAbs(root) {
		return Root{}, ErrUnsafePath
	}
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return Root{}, fmt.Errorf("scopedfs: resolve root: %w", err)
	}
	info, err := os.Stat(realRoot)
	if err != nil || !info.IsDir() {
		return Root{}, fmt.Errorf("scopedfs: root is not a directory")
	}
	return Root{real: realRoot}, nil
}

// Resolve turns a caller-supplied relative path into a real, on-disk path
// still inside root, or refuses with ErrUnsafePath. The symlink resolution
// on the candidate has to happen before the containment check, not after,
// or a link inside the root pointing out of it would pass.
func (root Root) Resolve(relativePath string) (string, error) {
	if relativePath == "" {
		return "", ErrUnsafePath
	}
	if filepath.IsAbs(relativePath) || filepath.VolumeName(relativePath) != "" {
		return "", ErrUnsafePath
	}
	clean := filepath.Clean(relativePath)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", ErrUnsafePath
	}
	candidate := filepath.Join(root.real, clean)
	realFile, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		return "", fmt.Errorf("scopedfs: resolve path: %w", err)
	}
	relative, err := filepath.Rel(root.real, realFile)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return "", ErrUnsafePath
	}
	info, err := os.Stat(realFile)
	if err != nil || !info.Mode().IsRegular() {
		return "", fmt.Errorf("scopedfs: not a regular file")
	}
	return realFile, nil
}

// File is one open, read-only file under a Root. It satisfies
// pkg/opra.MediaFile directly (ReadAt/Size/Fingerprint/Close) -- a
// datasession Catalog only needs to add Pace() on top, since pacing is a
// property of the scope entry (paced recording vs. unpaced opera VOD), not
// of the file itself.
type File struct {
	file        *os.File
	size        uint64
	fingerprint string
}

// Open resolves relativePath under root and opens it. Fingerprint mixes the
// relative path, size and modification time, hashed, so it changes when the
// underlying file is replaced (a recording re-encoded in place) without ever
// containing a readable filesystem location.
func (root Root) Open(relativePath string) (*File, error) {
	realFile, err := root.Resolve(relativePath)
	if err != nil {
		return nil, err
	}
	handle, err := os.Open(realFile)
	if err != nil {
		return nil, err
	}
	info, err := handle.Stat()
	if err != nil {
		_ = handle.Close()
		return nil, err
	}
	digest := sha256.Sum256([]byte(fmt.Sprintf("scopedfs:%s:%d:%d", relativePath, info.Size(), info.ModTime().UnixNano())))
	return &File{file: handle, size: uint64(info.Size()), fingerprint: hex.EncodeToString(digest[:12])}, nil
}

func (file *File) Size() uint64        { return file.size }
func (file *File) Fingerprint() string { return file.fingerprint }
func (file *File) Close() error        { return file.file.Close() }

// ReadAt is io.ReaderAt's exact signature (unlike localfs.go's ancestor
// Handle.ReadAt, which took an offset/length pair): pkg/opra.MediaFile
// embeds io.ReaderAt so Session can read straight off whatever Catalog.
// OpenMedia returns.
func (file *File) ReadAt(p []byte, off int64) (int, error) { return file.file.ReadAt(p, off) }
