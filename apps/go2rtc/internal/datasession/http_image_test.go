package datasession

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/AlexxIT/go2rtc/pkg/imagescale"
)

func TestNewHTTPImageSourceRejectsNonLoopbackHosts(t *testing.T) {
	cases := []string{
		"http://192.168.48.1:8096",
		"http://example.com:8096",
		"https://8.8.8.8",
		"ftp://127.0.0.1:8096",
		"not a url at all",
	}
	for _, rawURL := range cases {
		t.Run(rawURL, func(t *testing.T) {
			if _, err := newHTTPImageSource(rawURL); err == nil {
				t.Fatalf("accepted non-loopback/invalid source %q", rawURL)
			}
		})
	}
}

func TestNewHTTPImageSourceAcceptsLoopbackHosts(t *testing.T) {
	cases := []string{"http://127.0.0.1:8096", "http://localhost:8096", "http://[::1]:8096"}
	for _, rawURL := range cases {
		t.Run(rawURL, func(t *testing.T) {
			if _, err := newHTTPImageSource(rawURL); err != nil {
				t.Fatalf("rejected loopback source %q: %v", rawURL, err)
			}
		})
	}
}

func TestHTTPImageSourceFetchesFromARealLoopbackServer(t *testing.T) {
	body := []byte("fake-jpeg-bytes")
	var gotPath string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(body)
	}))
	defer server.Close()

	source, err := newHTTPImageSource(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	data, err := source.fetch(context.Background(), "/Items/0123456789abcdef0123456789abcdef/Images/Primary")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(data, body) {
		t.Fatal("fetch returned the wrong bytes")
	}
	if gotPath != "/Items/0123456789abcdef0123456789abcdef/Images/Primary" {
		t.Fatalf("upstream saw path %q", gotPath)
	}
}

func TestHTTPImageSourceRejectsNon200Responses(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "not found", http.StatusNotFound)
	}))
	defer server.Close()

	source, err := newHTTPImageSource(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := source.fetch(context.Background(), "/Items/x/Images/Primary"); err == nil {
		t.Fatal("accepted a non-200 upstream response")
	}
}

func TestHTTPImageSourceRejectsOversizedResponses(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(bytes.Repeat([]byte("x"), imagescale.MaxSourceBytes+1))
	}))
	defer server.Close()

	source, err := newHTTPImageSource(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := source.fetch(context.Background(), "/Items/x/Images/Primary"); err == nil {
		t.Fatal("accepted a response past MaxSourceBytes")
	} else if !strings.Contains(err.Error(), "too large") {
		t.Fatalf("unexpected error for an oversized response: %v", err)
	}
}

// Regression test for M3: httpImageSource must NOT follow 3xx redirects,
// preventing a loopback endpoint redirect from turning into an SSRF hop.
func TestHTTPImageSourceRefusesRedirects(t *testing.T) {
	targetHit := false
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetHit = true
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("secret-target-body"))
	}))
	defer target.Close()

	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/leaked", http.StatusFound)
	}))
	defer redirector.Close()

	source, err := newHTTPImageSource(redirector.URL)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := source.fetch(context.Background(), "/Items/0123456789abcdef0123456789abcdef/Images/Primary"); err == nil {
		t.Fatal("followed a 302 redirect instead of rejecting non-200")
	}
	if targetHit {
		t.Fatal("httpImageSource followed redirect to target server")
	}
}
