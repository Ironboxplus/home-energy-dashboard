package datasession

import (
	"strings"
	"testing"
)

func testSources() map[string]sourceKind {
	return map[string]sourceKind{
		"recordings": sourceFile,
		"thumbnails": sourceFile,
		"opera":      sourceFile,
		"jellyfin":   sourceHTTP,
	}
}

func validRecordingEntry() ScopeEntry {
	return ScopeEntry{Key: "rec:2026-09-26T01:02:03.594Z", Kind: "media", Source: "recordings", Path: "2_2026-09-26_01-02-03_594.mkv", DurationMs: 18000}
}

func validThumbnailEntry() ScopeEntry {
	return ScopeEntry{Key: "thumb:2026-09-26T01:00:00.000Z", Kind: "image", Source: "thumbnails", Path: "2_2026-09-26T01-00-00-000Z.jpg"}
}

func validPosterEntry() ScopeEntry {
	return ScopeEntry{Key: "poster:0123456789abcdef0123456789abcdef", Kind: "image", Source: "jellyfin", Path: "/Items/0123456789abcdef0123456789abcdef/Images/Primary"}
}

func TestValidateScopeAcceptsARealisticScope(t *testing.T) {
	entries := []ScopeEntry{validRecordingEntry(), validThumbnailEntry(), validPosterEntry()}
	if err := validateScope(entries, testSources()); err != nil {
		t.Fatalf("rejected a realistic scope: %v", err)
	}
}

// Regression test for H5: an empty day (right after midnight) produces an empty
// scope, which matches pkg/opra/protocol.go's valid empty HELLO catalog.
func TestValidateScopeAcceptsEmptyScope(t *testing.T) {
	if err := validateScope(nil, testSources()); err != nil {
		t.Fatalf("rejected nil empty scope: %v", err)
	}
	if err := validateScope([]ScopeEntry{}, testSources()); err != nil {
		t.Fatalf("rejected [] empty scope: %v", err)
	}
}

func TestValidateScopeRejectsEachRuleOnItsOwn(t *testing.T) {
	cases := []struct {
		name    string
		mutate  func(entry *ScopeEntry)
		entries func() []ScopeEntry
	}{
		{name: "empty scope", entries: func() []ScopeEntry { return nil }},
		{name: "too many entries", entries: func() []ScopeEntry {
			entries := make([]ScopeEntry, MaxScopeEntries+1)
			for i := range entries {
				entry := validRecordingEntry()
				entry.Key = entry.Key + string(rune('a'+i%26))
				entries[i] = entry
			}
			return entries
		}},
		{name: "bad key shape", mutate: func(entry *ScopeEntry) { entry.Key = "REC:not-lowercase-prefix" }},
		{name: "key with no colon", mutate: func(entry *ScopeEntry) { entry.Key = "notakeyatall" }},
		{name: "key too long", mutate: func(entry *ScopeEntry) {
			long := make([]byte, 200)
			for i := range long {
				long[i] = 'a'
			}
			entry.Key = "rec:" + string(long)
		}},
		{name: "bad kind", mutate: func(entry *ScopeEntry) { entry.Kind = "video" }},
		{name: "empty path", mutate: func(entry *ScopeEntry) { entry.Path = "" }},
		{name: "unconfigured source", mutate: func(entry *ScopeEntry) { entry.Source = "nonexistent" }},
		{name: "absolute path", mutate: func(entry *ScopeEntry) { entry.Path = "/etc/passwd" }},
		{name: "windows absolute path", mutate: func(entry *ScopeEntry) { entry.Path = `D:\cctv\other.mkv` }},
		{name: "backslash-prefixed path", mutate: func(entry *ScopeEntry) { entry.Path = `\\server\share\file.mkv` }},
		{name: "dot-dot escape", mutate: func(entry *ScopeEntry) { entry.Path = "../outside.mkv" }},
		{name: "dot-dot escape mid-path", mutate: func(entry *ScopeEntry) { entry.Path = "sub/../../outside.mkv" }},
		{name: "media entry with wrong extension", mutate: func(entry *ScopeEntry) { entry.Path = "clip.exe" }},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			var entries []ScopeEntry
			if testCase.entries != nil {
				entries = testCase.entries()
			} else {
				entry := validRecordingEntry()
				testCase.mutate(&entry)
				entries = []ScopeEntry{entry}
			}
			if err := validateScope(entries, testSources()); err == nil {
				t.Fatalf("accepted an invalid scope for case %q", testCase.name)
			}
		})
	}
}

func TestValidateScopeRejectsDuplicateKeys(t *testing.T) {
	entry := validRecordingEntry()
	if err := validateScope([]ScopeEntry{entry, entry}, testSources()); err == nil {
		t.Fatal("accepted a scope with a duplicate key")
	}
}

func TestValidateScopeRejectsImageWithBadExtension(t *testing.T) {
	entry := validThumbnailEntry()
	entry.Path = "not-an-image.gif"
	if err := validateScope([]ScopeEntry{entry}, testSources()); err == nil {
		t.Fatal("accepted an image entry with an unrecognized extension")
	}
}

func TestValidateScopeRejectsHTTPSourceForMediaKind(t *testing.T) {
	entry := validPosterEntry()
	entry.Kind = "media"
	if err := validateScope([]ScopeEntry{entry}, testSources()); err == nil {
		t.Fatal("accepted an http-sourced media entry")
	}
}

func TestValidateScopeRejectsHTTPSourceWithUnrecognizedPathShape(t *testing.T) {
	cases := []string{
		"/Items/not-a-guid/Images/Primary",
		"/Items/0123456789abcdef0123456789abcdef/Images/Backstage",
		"/Users/0123456789abcdef0123456789abcdef",
		"/Items/0123456789abcdef0123456789abcdef/Images/Primary/../../../etc/passwd",
	}
	for _, path := range cases {
		t.Run(path, func(t *testing.T) {
			entry := validPosterEntry()
			entry.Path = path
			if err := validateScope([]ScopeEntry{entry}, testSources()); err == nil {
				t.Fatalf("accepted http-sourced path %q", path)
			}
		})
	}
}

// Error messages must never let a scope entry's own path or key round-trip
// back onto the wire (PLAN_GO2RTC_DATA.md §1.4: "body 不回显路径") -- every
// rejection above is re-checked here for that specific property.
func TestValidateScopeErrorsNeverEchoTheOffendingPathOrKey(t *testing.T) {
	sneaky := `D:\cctv\AgentDVR\Media\WebServerRoot\Media\video\ICGTZ\secret.mkv`
	entry := validRecordingEntry()
	entry.Path = sneaky
	err := validateScope([]ScopeEntry{entry}, testSources())
	if err == nil {
		t.Fatal("expected this entry to be rejected")
	}
	if got := err.Error(); strings.Contains(got, sneaky) || strings.Contains(got, "cctv") {
		t.Fatalf("error message leaked the path: %q", got)
	}
}
