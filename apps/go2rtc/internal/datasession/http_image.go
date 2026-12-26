package datasession

// http_image.go is the one place a data session ever speaks HTTP to
// anything other than the browser's own DataChannels: Jellyfin's anonymous
// image endpoint (`/Items/{id}/Images/Primary`, PLAN_GO2RTC_DATA.md §0.3④).
// Restricting to loopback is the whole point -- go2rtc runs on `.11`
// alongside Jellyfin (both loopback-bound), so a misconfigured
// `http_images` entry pointing anywhere else must fail at startup, not
// silently turn this into an open relay to an arbitrary LAN/internet host.
import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/imagescale"
)

const httpImageTimeout = 5 * time.Second

type httpImageSource struct {
	baseURL *url.URL
	client  *http.Client
}

// newHTTPImageSource validates rawBaseURL and refuses anything not loopback.
// Called once per configured `http_images` entry at Init -- a rejection here
// must stop that ONE source from registering (Init's own doc comment), not
// the whole datasession module.
func newHTTPImageSource(rawBaseURL string) (*httpImageSource, error) {
	parsed, err := url.Parse(rawBaseURL)
	if err != nil {
		return nil, fmt.Errorf("invalid http image source URL: %w", err)
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return nil, fmt.Errorf("http image source must be http or https")
	}
	if !isLoopbackHost(parsed.Hostname()) {
		return nil, fmt.Errorf("http image source host must be loopback (127.0.0.1/::1/localhost)")
	}
	return &httpImageSource{
		baseURL: parsed,
		client: &http.Client{
			Timeout: httpImageTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// fetch requests requestPath (already validated by scope.go's
// jellyfinImagePathPattern against a real scope entry -- this function does
// not re-validate its shape) against this source's loopback base URL.
func (source *httpImageSource) fetch(ctx context.Context, requestPath string) ([]byte, error) {
	target := *source.baseURL
	target.Path = requestPath
	target.RawQuery = ""

	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return nil, err
	}
	response, err := source.client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("http image source returned status %d", response.StatusCode)
	}
	limited := io.LimitReader(response.Body, imagescale.MaxSourceBytes+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		return nil, err
	}
	if len(data) > imagescale.MaxSourceBytes {
		return nil, fmt.Errorf("http image source response too large")
	}
	return data, nil
}
