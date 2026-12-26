package webrtc

// resource.go is PLAN_GO2RTC_DATA.md §1.2's generalized resource layer,
// exported for internal/datasession: a data session is a bare
// *pion.PeerConnection carrying only DataChannels (no media tracks, no
// pkg/webrtc.Conn), but it still needs exactly what a WHEP viewer resource
// already has -- an opaque id, an ETag, PATCH-driven ICE trickle, DELETE,
// and Failed-state retention -- so that `.88`'s own resource-forwarding
// route (camera-whep-resources.ts + .../signal/resource/[resourceId])
// keeps working against it completely unchanged. This file does not
// duplicate whepSessions/whepRegister/whepServeResource/whepPatch/
// whepDelete/whepHandlePeerState/whepExpireFailed/whepCloseSession: it
// reuses every one of them verbatim by constructing a *whepSession by hand,
// exactly as whepCreate does for a media viewer, only with closeFn set to a
// data session's own teardown instead of conn.Close (see whepSession's own
// doc comment in whep.go for why closeFn exists at all).
import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	pkgwebrtc "github.com/AlexxIT/go2rtc/pkg/webrtc"
	pion "github.com/pion/webrtc/v4"
)

// NewDataPeerConnection builds a bare, server-side PeerConnection for a data
// session -- the same serverAPI/pionConf a media viewer's Conn is built on
// top of (ServerConn, webrtc.go), but without pkg/webrtc.Conn's track
// wiring, since a data session carries no media. The zero value ICEOptions{}
// reuses pionConf unchanged, for the exact reason ServerConn's own doc
// comment gives: every caller that does not opt in must stay on the
// byte-for-byte pre-existing code path.
func NewDataPeerConnection(opts ICEOptions) (*pion.PeerConnection, error) {
	if opts.Servers == nil && opts.TransportPolicy == pion.ICETransportPolicyAll {
		return serverAPI.NewPeerConnection(pionConf)
	}
	conf := pionConf
	if opts.Servers != nil {
		conf.ICEServers = opts.Servers
	}
	conf.ICETransportPolicy = opts.TransportPolicy
	return serverAPI.NewPeerConnection(conf)
}

// ServeResource exports whepServeResource so internal/datasession's own
// "api/datasession/" subtree handler can dispatch GET/PATCH/DELETE for a
// data session's resource id through the exact same generation-fencing/
// ETag/trickle/Failed-retention machinery a WHEP viewer's "api/webrtc/{id}"
// already goes through (whepPatch never distinguishes what kind of resource
// id it was given -- it only ever looks whepSessionByID up and works off
// item.pc/item.remoteUfrag/item.etag, all of which RegisterResource fills in
// identically for a data session). id is whatever
// internal/datasession's own handler already extracted from its request
// path -- this function does not re-derive it, unlike whepResourceID (whose
// own path-segment convention is specific to "/api/webrtc/" and has no
// reason to know about "/api/datasession/" too).
func ServeResource(w http.ResponseWriter, r *http.Request, id string) { whepServeResource(w, r, id) }

// CloseResource tears a resource down through the exact same whepCloseSession
// every other close path (DELETE, Failed-retention expiry, a superseded
// registration) uses -- idempotent, a no-op if id names nothing (already
// closed, or never existed). internal/datasession's own idle timeout
// (PLAN_GO2RTC_DATA.md §1.4: "会话10分钟无任何控制消息...自己关闭") calls
// this instead of pc.Close() directly, so an idle data session is removed
// from whepSessions/whepByClient immediately, the same way every other close
// path already is, rather than only relying on the Closed-state callback to
// eventually notice and clean the map up on its own.
func CloseResource(id string) {
	if item := whepSessionByID(id); item != nil {
		whepCloseSession(item)
	}
}

// RequestICEOptions exports ice_request.go's requestICEOptions so
// internal/datasession can decode the same X-Go2rtc-Ice-Servers/
// X-Go2rtc-Ice-Transport-Policy headers `.88` already sends on the WHEP
// path, unmodified, rather than a second, drifting copy of that parser.
func RequestICEOptions(r *http.Request) (ICEOptions, error) { return requestICEOptions(r) }

// NegotiateOffer runs the one non-trickle SDP exchange of a bare PeerConnection
// (a data session): apply the offer, answer it, and return the answer with
// every ICE candidate gathered by pkgwebrtc.GatherDeadline. None are sent after
// it (RFC 9725 4.3.2). incomplete means the deadline came first.
func NegotiateOffer(pc *pion.PeerConnection, offerSDP string) (answer string, incomplete bool, err error) {
	return NegotiateOfferContext(context.Background(), pc, offerSDP)
}

// NegotiateOfferContext is NegotiateOffer bounded by ctx so an aborted HTTP
// request stops waiting for ICE gathering immediately.
func NegotiateOfferContext(ctx context.Context, pc *pion.PeerConnection, offerSDP string) (answer string, incomplete bool, err error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err = ctx.Err(); err != nil {
		return "", false, err
	}
	if err = pc.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeOffer, SDP: offerSDP}); err != nil {
		return "", false, err
	}
	desc, err := pc.CreateAnswer(nil)
	if err != nil {
		return "", false, err
	}
	if err = pc.SetLocalDescription(desc); err != nil {
		return "", false, err
	}
	return CompleteAnswerContext(ctx, pc)
}

// CompleteAnswer is the one "wait for ICE gathering, then answer" every
// answer in this package uses (pkg/webrtc.CompleteLocalDescription with this
// package's candidate filter, the configured static candidates and the shared
// pkgwebrtc.GatherDeadline). Call it after SetLocalDescription on a bare
// PeerConnection; incomplete means the deadline came first.
func CompleteAnswer(pc *pion.PeerConnection) (answer string, incomplete bool, err error) {
	return CompleteAnswerContext(context.Background(), pc)
}

// CompleteAnswerContext is CompleteAnswer bounded by ctx.
func CompleteAnswerContext(ctx context.Context, pc *pion.PeerConnection) (answer string, incomplete bool, err error) {
	return pkgwebrtc.CompleteLocalDescriptionContext(ctx, pc, FilterCandidate, GetCandidates(), pkgwebrtc.GatherDeadline)
}

// WarnGatherIncomplete logs that an answer went out without waiting for ICE
// gathering to finish -- a TURN or STUN server was not answering (see
// pkgwebrtc.GatherDeadline). The answer is still correct, it just lacks the
// candidates of the server that did not answer. Greppable: "gathering incomplete".
func WarnGatherIncomplete(incomplete bool, what string, id any) {
	if incomplete {
		log.Warn().Interface("id", id).Msgf("[webrtc] %s: ICE gathering incomplete after %s, answering with the candidates gathered so far", what, pkgwebrtc.GatherDeadline)
	}
}

// RegisterResource turns a negotiated data session into a WHEP-shaped
// resource: same id/ETag/generation-fencing bookkeeping a media viewer gets
// (whepRegister), same Location shape (".../{id}", under whatever path this
// request itself arrived on -- internal/datasession's own POST is
// api/datasession, so the resource this returns lives under
// api/datasession/{id}, PATCHed/DELETEd by the exact same whepServeResource
// dispatch a WHEP viewer's api/webrtc/{id} goes through), same
// Failed-retention timer (whepHandlePeerState/whepExpireFailed). closeFn is
// the one thing a data session supplies that a media viewer does not: there
// is no pkg/webrtc.Conn to close here, only internal/datasession's own
// Session (pkg/opra) plus the bare PeerConnection this function was given --
// the caller's closeFn must release both (see whepSession's own doc comment
// in whep.go for why the field exists).
//
// Returns the minted resource id (not just the Location header this also
// writes) so a caller that needs to close its OWN resource later by some
// trigger other than an inbound DELETE/PATCH -- internal/datasession's idle
// timeout, PLAN_GO2RTC_DATA.md §1.4 -- can do so via CloseResource(id)
// without scraping its own Location header back out of the ResponseWriter.
func RegisterResource(w http.ResponseWriter, r *http.Request, pc *pion.PeerConnection, closeFn func() error, offerSDP, answerSDP string) (string, error) {
	remoteUfrag, _, err := descriptionCredentials(offerSDP)
	if err != nil {
		return "", fmt.Errorf("offer has no ICE credentials: %w", err)
	}
	localUfrag, _, err := descriptionCredentials(answerSDP)
	if err != nil {
		return "", fmt.Errorf("answer has no ICE credentials: %w", err)
	}

	clientID := strings.TrimSpace(r.Header.Get(whepSessionHeader))
	clientGeneration, err := optionalGeneration(r.Header.Get(whepGenerationHeader))
	if err != nil {
		return "", fmt.Errorf("%s must be an unsigned integer", whepGenerationHeader)
	}
	id, err := randomID()
	if err != nil {
		return "", fmt.Errorf("allocate resource: %w", err)
	}
	if clientID == "" {
		// A data session posted with no X-Go2rtc-Session-Id (`.88` never
		// sends one today -- camera-data-signal/route.ts's own POST carries
		// only the ICE-override headers) gets no cross-request replacement
		// policy either, exactly like whepCreate's own "viewer-<id>"
		// fallback for an anonymous WHEP viewer.
		clientID = "data-" + id
	}

	item := &whepSession{
		id: id, clientID: clientID, generation: whepGeneration.Add(1), clientGeneration: clientGeneration,
		closeFn: closeFn, pc: pc, createdAt: time.Now(),
		remoteOffer: offerSDP, remoteUfrag: remoteUfrag, etag: quoteETag(localUfrag),
	}

	if err := r.Context().Err(); err != nil {
		return "", err
	}

	if err = whepRegister(item); err != nil {
		return "", err
	}

	pc.OnConnectionStateChange(func(state pion.PeerConnectionState) {
		whepHandlePeerState(item, state)
	})
	if state := pc.ConnectionState(); state == pion.PeerConnectionStateConnected || state == pion.PeerConnectionStateFailed || state == pion.PeerConnectionStateClosed {
		whepHandlePeerState(item, state)
	}

	if whepConnectTimeout > 0 {
		item.mu.Lock()
		if !item.closed && !item.everConnected && item.state != pion.PeerConnectionStateConnected {
			item.connectTimer = time.AfterFunc(whepConnectTimeout, func() { whepExpireConnect(item) })
		}
		item.mu.Unlock()
	}

	if r.Context().Err() != nil {
		whepCloseSession(item)
		return item.id, nil
	}

	w.Header().Set("Content-Type", MimeSDP)
	w.Header().Set("Accept-Patch", trickleICEContentType)
	w.Header().Set("Location", strings.TrimSuffix(r.URL.Path, "/")+"/"+item.id)
	w.Header().Set("ETag", item.etag)
	w.Header().Set(whepGenerationHeader, strconv.FormatUint(item.generation, 10))
	w.WriteHeader(http.StatusCreated)
	_, writeErr := w.Write([]byte(answerSDP))
	if writeErr != nil || r.Context().Err() != nil {
		whepCloseSession(item)
	}
	return item.id, nil
}
