package webrtc

// ice_request.go decodes WP2's per-request ICE overrides on the sync/WHEP
// HTTP path (PLAN_GO2RTC.md §3.3①/WP2): headers, not the request body,
// because the body on this path IS the offer (SDP, or a JSON/form-encoded
// wrapper around one) and true WHEP specifically pins Content-Type to
// application/sdp -- there is no room for an extra JSON field the way the
// WS path's offer.ICEServers (asyncHandler, webrtc.go) already has one.
//
// Headers over a query string, for the same reason whep.go's
// X-Go2rtc-Session-Id/X-Go2rtc-Peer-Generation are headers rather than
// ?session_id=/?generation=: the value normally carried here is a
// short-lived COTURN REST credential (src/server/opera/turn-rest.ts's
// issueTurnIceServer), not a static secret, but it is still a credential --
// and query strings end up in reverse-proxy/CDN access logs, browser
// history, and Referer headers far more routinely than request headers do.
//
// go2rtc does not decide WHEN to send these -- that is explicitly the
// business layer's call (PLAN_GO2RTC.md WP2: "降级决策不在 go2rtc"). This
// file only decodes what showed up on one request; go2rtc's own job stops
// at executing it faithfully (ServerConn, webrtc.go) and reporting back
// what candidate type actually got selected (pkg/webrtc/conn.go's
// Feedback).
import (
	"fmt"
	"net/http"
	"strings"

	"github.com/AlexxIT/go2rtc/pkg/webrtc"
	pion "github.com/pion/webrtc/v4"
)

const (
	// iceServersHeader carries the same JSON shape the WS path's
	// offer.ICEServers field already accepts (an array of pion.ICEServer-
	// shaped objects), decoded by the same pkg/webrtc.UnmarshalICEServers
	// this repo already uses for that -- one parser for one wire shape, not
	// two slightly-different ones.
	iceServersHeader = "X-Go2rtc-Ice-Servers"

	// iceTransportPolicyHeader is "all" or "relay" (case-insensitive).
	// PLAN_GO2RTC.md WP2 asks for exactly these two; pion's own
	// NewICETransportPolicy also recognizes "nohost", which is deliberately
	// NOT accepted here -- WP2 never asked for it, and admitting a third
	// value before the business layer's contract even exists is a way to
	// grow undocumented surface by accident.
	iceTransportPolicyHeader = "X-Go2rtc-Ice-Transport-Policy"
)

// requestICEOptions decodes both WP2 headers into an ICEOptions. Absence of
// a header is not an error -- it leaves the corresponding ICEOptions field
// at its zero value, which ServerConn (webrtc.go) treats as "use go2rtc's
// own configured default". Presence with a value that fails to parse IS an
// error: failing closed (caller turns this into 400, no Conn ever created)
// is safer than silently falling back to the permissive default the caller
// was presumably trying to move away from -- an ICETransportPolicy typo
// that quietly downgraded "relay" to "all" would be exactly the kind of
// traffic-gate leak PLAN_GO2RTC.md §0 constraint 1 warns about.
func requestICEOptions(r *http.Request) (ICEOptions, error) {
	var opts ICEOptions

	if raw := strings.TrimSpace(r.Header.Get(iceServersHeader)); raw != "" {
		servers, err := webrtc.UnmarshalICEServers([]byte(raw))
		if err != nil {
			return opts, fmt.Errorf("%s: %w", iceServersHeader, err)
		}
		opts.Servers = servers
	}

	if raw := strings.TrimSpace(r.Header.Get(iceTransportPolicyHeader)); raw != "" {
		switch strings.ToLower(raw) {
		case "all":
			opts.TransportPolicy = pion.ICETransportPolicyAll
		case "relay":
			opts.TransportPolicy = pion.ICETransportPolicyRelay
		default:
			return opts, fmt.Errorf("%s: unknown policy %q (want \"all\" or \"relay\")", iceTransportPolicyHeader, raw)
		}
	}

	return opts, nil
}
