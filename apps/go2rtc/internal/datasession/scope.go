package datasession

// scope.go is PLAN_GO2RTC_DATA.md §1.4's scope contract: what `.88` is
// allowed to say a data session may serve, checked once at POST time before
// any DataChannel exists. This is NOT the real path-safety boundary --
// scopedfs.Root.Resolve runs again, independently, every time a browser
// actually OPENs or asks for an IMAGE (catalog.go) -- this file exists so an
// obviously malformed scope (a typo'd source, a key shape nothing else on
// the wire could ever produce, an absolute path) fails loudly at session
// creation instead of silently becoming a per-entry ERROR the first time a
// browser happens to touch it.
import (
	"fmt"
	"path"
	"regexp"
	"strings"

	"github.com/AlexxIT/go2rtc/pkg/opra"
	"github.com/AlexxIT/go2rtc/pkg/scopedfs"
)

// MaxScopeEntries bounds one session's whole catalog. A day of camera
// recordings plus thumbnails, or one opera library's poster+trickplay set,
// measures in the hundreds -- 4000 is headroom, not a realistic count, so
// hitting it means the request is malformed, not merely a big day.
const MaxScopeEntries = 4000

// keyPattern matches what `.88` mints today (rec:<ISO>, thumb:<ISO>,
// media:<itemId>, poster:<itemId>, trick:<itemId>:<width>:<index>) without
// hardcoding any of those specific prefixes -- the shape (kind-prefix colon
// opaque-body) is the actual contract, not the specific kinds `.88` happens
// to mint today.
var keyPattern = regexp.MustCompile(`^[a-z]+:[A-Za-z0-9:._-]{1,160}$`)

// jellyfinImagePathPattern is the only path shape an http-sourced (Jellyfin)
// image entry may name: Jellyfin's own anonymous image endpoint, by item
// GUID. Nothing else Jellyfin exposes is ever proxied.
var jellyfinImagePathPattern = regexp.MustCompile(`^/Items/[0-9a-f]{32}/Images/(Primary|Thumb|Backdrop)$`)

var scopeImageExtensions = map[string]bool{".jpg": true, ".jpeg": true, ".png": true}

// ScopeEntry mirrors the wire shape `.88` posts for one catalog entry
// (camera-data-signal/route.ts's DataSessionEntry, opera/signal's
// equivalent). Deliberately the same field set as pkg/opra.Entry plus
// source/path -- source/path are what this package needs to actually open
// the thing; they are stripped before anything becomes an opra.Entry
// (catalog.go's Entries()).
type ScopeEntry struct {
	Key        string `json:"key"`
	Kind       string `json:"kind"`
	Source     string `json:"source"`
	Path       string `json:"path"`
	StartMs    int64  `json:"startMs,omitempty"`
	DurationMs int64  `json:"durationMs,omitempty"`
	Label      string `json:"label,omitempty"`
}

// ScopeRequest is the top-level `{"scope":{"entries":[...]}}` body shape.
type ScopeRequest struct {
	Entries []ScopeEntry `json:"entries"`
}

// sourceKind distinguishes a scopedfs-rooted source (recordings/thumbnails/
// opera) from an http-proxied one (jellyfin) -- validateScope needs to know
// which rule set applies to a given entry.Source without depending on
// catalog.go's own runtime wiring.
type sourceKind int

const (
	sourceUnknown sourceKind = iota
	sourceFile
	sourceHTTP
)

// validateScope checks shape, uniqueness, source existence and coarse path
// safety for a whole scope at once. sources maps a configured source name
// (go2rtc.yaml's roots/http_images keys) to its kind. Every error message is
// static -- never interpolates entry.Key or entry.Path -- so a 400 response
// built from this error can never echo a filename back to a browser
// (PLAN_GO2RTC_DATA.md §1.4's own "body 不回显路径" requirement).
func validateScope(entries []ScopeEntry, sources map[string]sourceKind) error {
	if len(entries) == 0 {
		return fmt.Errorf("scope has no entries")
	}
	if len(entries) > MaxScopeEntries {
		return fmt.Errorf("scope has too many entries")
	}
	seen := make(map[string]struct{}, len(entries))
	for _, entry := range entries {
		if err := validateScopeEntry(entry, sources); err != nil {
			return err
		}
		if _, duplicate := seen[entry.Key]; duplicate {
			return fmt.Errorf("scope has a duplicate entry key")
		}
		seen[entry.Key] = struct{}{}
	}
	return nil
}

func validateScopeEntry(entry ScopeEntry, sources map[string]sourceKind) error {
	if !keyPattern.MatchString(entry.Key) {
		return fmt.Errorf("entry key has an invalid shape")
	}
	if entry.Kind != string(opra.KindMedia) && entry.Kind != string(opra.KindImage) {
		return fmt.Errorf("entry kind must be media or image")
	}
	if entry.Path == "" {
		return fmt.Errorf("entry path is required")
	}
	kind, configured := sources[entry.Source]
	if !configured {
		return fmt.Errorf("entry source is not configured")
	}
	switch kind {
	case sourceFile:
		return validateFileEntry(entry)
	case sourceHTTP:
		return validateHTTPEntry(entry)
	default:
		return fmt.Errorf("entry source is not configured")
	}
}

func validateFileEntry(entry ScopeEntry) error {
	if isAbsoluteOrEscaping(entry.Path) {
		return fmt.Errorf("entry path is not a safe relative path")
	}
	ext := strings.ToLower(path.Ext(strings.ReplaceAll(entry.Path, `\`, "/")))
	if entry.Kind == string(opra.KindMedia) {
		if !scopedfs.MediaExtensions[ext] {
			return fmt.Errorf("media entry has an unrecognized extension")
		}
		return nil
	}
	if !scopeImageExtensions[ext] {
		return fmt.Errorf("image entry has an unrecognized extension")
	}
	return nil
}

func validateHTTPEntry(entry ScopeEntry) error {
	if entry.Kind != string(opra.KindImage) {
		return fmt.Errorf("http-sourced entries must be images")
	}
	if !jellyfinImagePathPattern.MatchString(entry.Path) {
		return fmt.Errorf("http-sourced entry path has an unrecognized shape")
	}
	return nil
}

// isAbsoluteOrEscaping is a coarse, string-level pre-check -- the real
// safety boundary is scopedfs.Root.Resolve, run again independently at
// OPEN/IMAGE time. This just refuses to even construct a Catalog around an
// entry that could not possibly resolve safely, on either path convention
// (the recordings/thumbnails roots are Windows paths; opera's relative paths
// come from jellyfin-client.ts's own backslash-to-forward-slash
// normalization, so both separators are checked here regardless of which
// platform go2rtc itself runs on).
func isAbsoluteOrEscaping(entryPath string) bool {
	if strings.HasPrefix(entryPath, "/") || strings.HasPrefix(entryPath, `\`) {
		return true
	}
	if len(entryPath) >= 2 && entryPath[1] == ':' {
		return true // drive-letter absolute, e.g. "D:\..."
	}
	normalized := strings.ReplaceAll(entryPath, `\`, "/")
	for _, segment := range strings.Split(normalized, "/") {
		if segment == ".." {
			return true
		}
	}
	return false
}
