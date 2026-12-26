package webrtc

// whep.go gives outputWebRTC's application/sdp exchange (the actual WHEP
// wire protocol, RFC-shaped: POST creates a resource, PATCH trickles ICE or
// restarts it, DELETE tears it down) the resource semantics
// PLAN_GO2RTC.md §3.3② found missing from upstream's minimal implementation:
// a resource URL instead of a bare query-param DELETE, ETag/If-Match
// preconditions, generation fencing so a reloaded browser tab cannot be
// starved by its own stale previous connection, and a PATCH that can
// actually perform an ICE restart instead of returning 405.
//
// This is a port of apps/camd/internal/whep/server.go (PLAN_GO2RTC.md WP1;
// camd was a standalone WHEP/NVENC service, since retired and deleted from
// the repo -- see git history, this path no longer exists), which itself
// is a port of agriculture's
// embed/orangepi/webrtc/pion_whep/whep/server.go. It keeps every piece of
// that lineage's hard-won behaviour -- generation fencing, the
// pc.Close()-before-anything-else teardown order, failed-state retention --
// but the shape of the code had to change because this package's own Conn
// (pkg/webrtc) is not camd's bare *pion.PeerConnection: it already owns
// track wiring, RTCP draining (pkg/webrtc/conn.go's startRTCPReaders) and
// stream attachment (streams.Stream.AddConsumer/AddProducer), so whepCreate
// builds on top of that instead of duplicating it. The one place this
// package's Conn does NOT already do what a WHEP resource needs is ICE
// restart -- see whepPatch's own doc comment for why that path talks to the
// underlying *pion.PeerConnection directly (via conn.Transport) instead of
// going through Conn.SetOffer.
//
// Naming: this file's own types/functions are prefixed whep* throughout
// (whepSession, whepSessions, whepCreate, ...) even where camd's equivalent
// used a shorter, unprefixed name (session, sessions, ...) -- this package
// already has an unprefixed, unrelated `sessions` map (server.go, WHIP
// producers only). The prefix is what keeps the two apart; see server.go's
// doc comment on `sessions` for why they are deliberately not merged.
import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/AlexxIT/go2rtc/internal/nvenc"
	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/webrtc"
	pion "github.com/pion/webrtc/v4"
)

const (
	// whepResourceSegment is searched for with strings.LastIndex rather than
	// assumed to be a fixed prefix, so this works regardless of the api
	// package's own configurable base_path (api.go's HandleFunc prepends it
	// before ever reaching syncHandler).
	whepResourceSegment = "/api/webrtc/"

	// whepSessionHeader/whepGenerationHeader mirror camd's
	// X-Camd-Session-ID/X-Camd-Peer-Generation (internal/whep/server.go),
	// renamed for this project. A client with no reason to track identity
	// across reconnects (a one-shot viewer) can omit both -- see
	// whepCreate's clientID fallback.
	whepSessionHeader    = "X-Go2rtc-Session-Id"
	whepGenerationHeader = "X-Go2rtc-Peer-Generation"

	whepMaxFragmentBytes = 256 * 1024
)

// whepFailedRetention is how long a Failed PeerConnection is kept alive
// waiting for a restart PATCH before whepExpireFailed gives up and closes it
// for good. Matches camd's default (internal/whep/server.go's
// ServerConfig.FailedPeerRetention). A var, not a const, purely so
// whep_test.go's failed-retention test does not have to run for 45 real
// seconds to prove the timer path -- production never changes it.
var whepFailedRetention = 45 * time.Second

// whepConnectTimeout bounds how long a newly-created WHEP session may sit
// without ever reaching Connected (e.g., an abandoned offer whose client
// never completes ICE) before being closed automatically.
var whepConnectTimeout = 45 * time.Second

var ErrWhepStaleGeneration = errors.New("WHEP session generation is stale")

// whepSession is one WHEP-shaped resource: PLAN_GO2RTC_DATA.md §1.2's
// "resource" generalization, done as an additive field rather than a type
// rename -- ice_test.go reads item.conn.Feedback() directly in three places,
// so conn stays exactly what it always was (this resource's own Conn,
// populated for a media viewer) and closeFn is the new, generic teardown
// hook every resource has: whepCreate sets it to conn.Close (so behaviour
// for every existing media resource is byte-for-byte unchanged), and
// resource.go's RegisterResource sets it to a bare data session's own
// cleanup for a resource that has no Conn at all (no tracks, only
// DataChannels) instead of leaving a nil Conn for whepCloseSession to crash
// on. It does NOT duplicate anything Conn/core.Connection already track
// (tracks, RTCP counters, bandwidth estimate) -- item.conn is that same Conn,
// not a copy.
type whepSession struct {
	id               string
	clientID         string
	generation       uint64
	clientGeneration uint64
	// conn is this resource's own Conn (pkg/webrtc), when this resource has
	// one -- immutable after construction (set once in whepCreate, before
	// the session is ever reachable from another goroutine via whepRegister).
	// nil for a data session (resource.go's RegisterResource), which has no
	// media tracks and therefore no Conn to wrap.
	conn *webrtc.Conn
	// closeFn is what whepCloseSession actually calls to release this
	// resource's transport. Every construction path sets it: whepCreate sets
	// conn.Close (a bound method value, not a new closure) for a media
	// resource, resource.go's RegisterResource sets a data session's own
	// combined "stop serving OPRA, then close the bare PeerConnection" for a
	// data resource.
	closeFn func() error
	// pc is conn.Transport.(*pion.PeerConnection) for a media resource, or
	// the bare PeerConnection resource.go was given for a data resource --
	// cached once so whepPatch's ICE-restart path never has to repeat a type
	// assertion under item.mu. Same immutable-after-construction contract as
	// conn.
	pc        *pion.PeerConnection
	createdAt time.Time

	mu            sync.Mutex
	closed        bool
	everConnected bool
	state         pion.PeerConnectionState
	remoteOffer   string
	remoteUfrag   string
	etag          string
	failureTimer  *time.Timer
	connectTimer  *time.Timer
}

var (
	whepMu         sync.Mutex
	whepSessions   = map[string]*whepSession{}
	whepByClient   = map[string]*whepSession{}
	whepGeneration atomic.Uint64
)

// whepResourceID reports whether path addresses one specific WHEP resource
// (".../api/webrtc/{id}") as opposed to the collection endpoint itself
// (".../api/webrtc"). Both the exact pattern and the "/api/webrtc/" subtree
// pattern must be registered against syncHandler (webrtc.go's Init) for a
// resource path to ever reach here at all -- net/http's ServeMux has no
// built-in path-parameter support on the Go version this module targets, so
// this function, not the router, is what recognizes "{id}".
func whepResourceID(path string) (string, bool) {
	path = strings.TrimSuffix(path, "/")
	idx := strings.LastIndex(path, whepResourceSegment)
	if idx < 0 {
		return "", false
	}
	id := path[idx+len(whepResourceSegment):]
	return id, id != "" && !strings.Contains(id, "/")
}

func whepSessionByID(id string) *whepSession {
	whepMu.Lock()
	defer whepMu.Unlock()
	return whepSessions[id]
}

func whepIsStaleClientGeneration(clientID string, generation uint64) bool {
	whepMu.Lock()
	defer whepMu.Unlock()
	current := whepByClient[clientID]
	return current != nil && generation <= current.clientGeneration
}

// whepRegister is the generation-fencing gate (PLAN_GO2RTC.md WP1's white-box
// test target): a client that supplies a HIGHER clientGeneration than the
// one currently on file always wins and evicts the old resource; a client
// that supplies a generation at or below the current one is rejected before
// ever touching the map, so a stale/reordered POST (e.g. a delayed retry
// from a browser tab the user already navigated away from) cannot un-current
// a newer session. Concurrent POSTs for the same clientID race here exactly
// once, both holding whepMu for the compare-and-store -- whichever loses is
// closed OUTSIDE the lock (mirrors camd's own register/closeSession split:
// closing under whepMu would let a slow pc.Close() block every other
// client's registration).
func whepRegister(item *whepSession) error {
	whepMu.Lock()
	previous := whepByClient[item.clientID]
	if previous != nil && item.clientGeneration > 0 && item.clientGeneration <= previous.clientGeneration {
		whepMu.Unlock()
		return ErrWhepStaleGeneration
	}
	whepSessions[item.id] = item
	whepByClient[item.clientID] = item
	whepMu.Unlock()
	if previous != nil && previous != item {
		whepCloseSession(previous)
	}
	return nil
}

func whepRemoveIfCurrent(item *whepSession) {
	whepMu.Lock()
	if whepSessions[item.id] != item {
		whepMu.Unlock()
		return
	}
	delete(whepSessions, item.id)
	if whepByClient[item.clientID] == item {
		delete(whepByClient, item.clientID)
	}
	whepMu.Unlock()
}

// whepCreate handles a POST whose Content-Type is true WHEP
// (application/sdp) -- outputWebRTC (server.go) has already resolved
// `stream` and read the offer body before calling this. It runs the same
// negotiation ExchangeSDP would (SetOffer -> AddConsumer/AddProducer ->
// GetCompleteAnswer), because a WHEP viewer is not otherwise special to
// streams.Stream, but adds the resource registration ExchangeSDP has no
// concept of.
// iceOpts is WP2's per-request ICE override (PLAN_GO2RTC.md §3.3①/WP2):
// server.go's outputWebRTC decodes it via requestICEOptions (ice_request.go)
// before ever calling here, so this function only has to thread it into
// ServerConn -- the zero value ICEOptions{} behaves exactly like the pre-WP2
// ServerConn(nil) this replaced.
func whepCreate(w http.ResponseWriter, r *http.Request, stream *streams.Stream, offerSDP, userAgent string, iceOpts ICEOptions) {
	if r.Context().Err() != nil {
		return
	}

	clientID := strings.TrimSpace(r.Header.Get(whepSessionHeader))
	if clientID == "" {
		clientID = strings.TrimSpace(r.URL.Query().Get("session_id"))
	}
	clientGeneration, err := optionalGeneration(r.Header.Get(whepGenerationHeader))
	if err != nil {
		http.Error(w, whepGenerationHeader+" must be an unsigned integer", http.StatusUnprocessableEntity)
		return
	}
	if clientID != "" && clientGeneration > 0 && whepIsStaleClientGeneration(clientID, clientGeneration) {
		http.Error(w, "stale peer generation", http.StatusConflict)
		return
	}

	// create new Conn (and its PeerConnection) together, so the Conn keeps
	// its own bandwidth estimator -- see (*webrtc.API).NewServerConn.
	conn, err := ServerConn(iceOpts)
	if err != nil {
		log.Error().Err(err).Caller().Send()
		http.Error(w, "create WebRTC session", http.StatusInternalServerError)
		return
	}
	pc, ok := conn.Transport.(*pion.PeerConnection)
	if !ok {
		// Unreachable in production: NewConn (pkg/webrtc/conn.go) always
		// sets Transport to the very *pion.PeerConnection it wraps. Guarded
		// anyway because whepPatch's ICE-restart path depends on this
		// exact assertion having already succeeded once -- a silent nil pc
		// surfacing three requests later, at restart time, would be a far
		// more confusing failure than refusing to create the resource here.
		_ = conn.Close()
		http.Error(w, "internal: WHEP session has no underlying PeerConnection", http.StatusInternalServerError)
		return
	}
	// See RetainOnFailure's own doc comment (pkg/webrtc/conn.go): without
	// this, Conn's OnConnectionStateChange handler closes the PeerConnection
	// the instant ICE reports Disconnected/Failed, and a restart PATCH would
	// always find a already-dead resource.
	conn.RetainOnFailure = true

	var registeredItem *whepSession
	var addedConsumer bool
	var addedProducer bool
	keep := false
	defer func() {
		if keep {
			return
		}
		// Detach from the stream FIRST, before closing the PeerConnection:
		// when a client cancels mid-gather against an unresponsive TURN
		// server, pion/ice's agent.Close() blocks until pion/turn's UDP
		// retransmit loop unwinds (~7.8s). Removing the consumer up front
		// releases the stream, NVENC encoder, and /api/streams slot in <1ms
		// so zero zombie consumer lingers while pion finishes tearing down.
		if addedConsumer {
			stream.RemoveConsumer(conn)
			nvenc.HandleDisconnect(stream, nvenc.ViewerID(conn.ID))
		} else if addedProducer {
			stream.RemoveProducer(conn)
		}
		if registeredItem != nil {
			whepCloseSession(registeredItem)
		} else {
			_ = conn.Close()
		}
	}()

	id, err := randomID()
	if err != nil {
		http.Error(w, "allocate resource", http.StatusInternalServerError)
		return
	}
	if clientID == "" {
		// No client identity means no cross-tab replacement policy -- lets
		// independent one-shot viewers coexist while explicit IDs stay
		// generation-fenced.
		clientID = "viewer-" + id
	}

	item := &whepSession{
		id: id, clientID: clientID, generation: whepGeneration.Add(1), clientGeneration: clientGeneration,
		conn: conn, closeFn: conn.Close, pc: pc, createdAt: time.Now(),
	}

	conn.FormatName = "webrtc/whep"
	conn.UserAgent = userAgent
	conn.Protocol = "http"
	conn.Listen(func(msg any) {
		state, isState := msg.(pion.PeerConnectionState)
		if !isState {
			return
		}
		whepHandlePeerState(item, state)
		if state != pion.PeerConnectionStateClosed {
			return
		}
		// Same cleanup ExchangeSDP's own Listen callback does (webrtc.go) --
		// duplicated rather than shared because ExchangeSDP is not called on
		// this path at all (see this function's own doc comment).
		if conn.Mode == core.ModePassiveConsumer {
			stream.RemoveConsumer(conn)
			// PLAN_GO2RTC.md WP4: release this viewer's IDRLimiter state,
			// mirroring webrtc.go's ModePassiveConsumer branch. Skipping it
			// leaks one map entry per viewer for the life of the process
			// (control.IDRLimiter.Forget's own doc comment).
			nvenc.HandleDisconnect(stream, nvenc.ViewerID(conn.ID))
		} else {
			stream.RemoveProducer(conn)
		}
	})

	// 1. SetOffer, so we can get remote client codecs
	if err = conn.SetOffer(offerSDP); err != nil {
		log.Warn().Err(err).Caller().Send()
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	if IsConsumer(conn) {
		conn.Mode = core.ModePassiveConsumer
		// PLAN_GO2RTC.md WP4: wire PLI/FIR before AddConsumerContext so pion's
		// RTCP reader goroutine can never observe an unsynchronized write.
		conn.SetOnPLI(func() { nvenc.HandlePLI(stream, nvenc.ViewerID(conn.ID)) })
		// 2. AddConsumerContext, so we get new tracks and abort quickly if the
		// client disconnects during cold start.
		if err = stream.AddConsumerContext(r.Context(), conn); err != nil {
			if r.Context().Err() != nil {
				return
			}
			log.Warn().Err(err).Caller().Send()
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		addedConsumer = true
		if r.Context().Err() != nil {
			return
		}
		// Start the control loop now rather than at this viewer's first PLI.
		// See nvenc.HandleConnect's doc comment: without this the bitrate
		// half of the loop never runs for a viewer that never sends a PLI,
		// which is the normal case on a healthy network.
		nvenc.HandleConnect(stream)
	} else {
		conn.Mode = core.ModePassiveProducer
		stream.AddProducer(conn)
		addedProducer = true
	}

	if r.Context().Err() != nil {
		return
	}

	// 3. Exchange SDP -- WHEP is not trickle from the server's own initial
	// answer (unlike the restart path below), matching this package's
	// pre-existing non-WHEP exchange styles.
	answer, gatherIncomplete, err := conn.GetCompleteAnswerContext(r.Context(), GetCandidates(), FilterCandidate)
	if err != nil {
		if r.Context().Err() != nil {
			return
		}
		log.Error().Err(err).Caller().Send()
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	WarnGatherIncomplete(gatherIncomplete, "whep create", id)

	if r.Context().Err() != nil {
		return
	}

	remoteUfrag, _, err := descriptionCredentials(offerSDP)
	if err != nil {
		http.Error(w, "offer has no ICE credentials", http.StatusBadRequest)
		return
	}
	localUfrag, _, err := descriptionCredentials(answer)
	if err != nil {
		http.Error(w, "answer has no ICE credentials", http.StatusInternalServerError)
		return
	}
	item.remoteOffer = offerSDP
	item.remoteUfrag = remoteUfrag
	item.etag = quoteETag(localUfrag)

	if r.Context().Err() != nil {
		return
	}

	if err = whepRegister(item); err != nil {
		if errors.Is(err, ErrWhepStaleGeneration) {
			http.Error(w, err.Error(), http.StatusConflict)
		} else {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
		return
	}
	registeredItem = item

	if r.Context().Err() != nil {
		return
	}

	if whepConnectTimeout > 0 {
		item.mu.Lock()
		if !item.closed && !item.everConnected && item.state != pion.PeerConnectionStateConnected {
			item.connectTimer = time.AfterFunc(whepConnectTimeout, func() { whepExpireConnect(item) })
		}
		item.mu.Unlock()
	}

	w.Header().Set("Content-Type", MimeSDP)
	w.Header().Set("Accept-Patch", trickleICEContentType)
	w.Header().Set("Location", strings.TrimSuffix(r.URL.Path, "/")+"/"+item.id)
	w.Header().Set("ETag", item.etag)
	w.Header().Set(whepGenerationHeader, strconv.FormatUint(item.generation, 10))
	w.WriteHeader(http.StatusCreated)
	_, writeErr := w.Write([]byte(answer))
	if writeErr == nil && r.Context().Err() == nil {
		keep = true
	}
}

// whepServeResource dispatches every method addressed at one specific
// resource path (".../api/webrtc/{id}"); syncHandler (server.go) routes here
// before its own method switch runs, so none of the collection-level POST/
// DELETE-by-query-param behaviour below is reachable from a resource path.
func whepServeResource(w http.ResponseWriter, r *http.Request, id string) {
	switch r.Method {
	case http.MethodGet:
		if whepSessionByID(id) == nil {
			http.NotFound(w, r)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	case http.MethodPatch:
		whepPatch(w, r, id)
	case http.MethodDelete:
		whepDelete(w, r, id)
	case http.MethodOptions:
		w.Header().Set("Allow", "GET, PATCH, DELETE, OPTIONS")
		w.Header().Set("Accept-Patch", trickleICEContentType)
		w.WriteHeader(http.StatusNoContent)
	default:
		w.Header().Set("Allow", "GET, PATCH, DELETE, OPTIONS")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// whepPatch handles both ordinary ICE trickle (the client sends candidates
// it gathered after the initial answer) and ICE restart, distinguished by
// whether the fragment's ice-ufrag differs from what this resource already
// has on file -- same test camd's handlePatch uses.
//
// The restart branch talks to item.pc (the raw *pion.PeerConnection)
// directly instead of going through conn.SetOffer (pkg/webrtc/helpers.go).
// SetOffer's job is building this Conn's transceivers from an offer's
// m-lines the FIRST time -- calling it again here would add a second,
// duplicate set of transceivers for media that already exists, since a
// restart's offer has the exact same m-lines as the original, only new ICE
// credentials. An ICE restart is a like-for-like renegotiation on the
// SAME transceivers, which is exactly what SetRemoteDescription/
// CreateAnswer/SetLocalDescription on the underlying PeerConnection already
// give us with no extra bookkeeping.
func whepPatch(w http.ResponseWriter, r *http.Request, resourceID string) {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != trickleICEContentType {
		http.Error(w, "Content-Type must be "+trickleICEContentType, http.StatusUnsupportedMediaType)
		return
	}
	ifMatch := strings.TrimSpace(r.Header.Get("If-Match"))
	if ifMatch == "" {
		http.Error(w, "If-Match is required", http.StatusPreconditionRequired)
		return
	}
	item := whepSessionByID(resourceID)
	if item == nil {
		http.NotFound(w, r)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, whepMaxFragmentBytes))
	if err != nil {
		http.Error(w, "invalid SDP fragment", http.StatusBadRequest)
		return
	}
	var fragment iceFragment
	if err = fragment.unmarshal(body); err != nil {
		http.Error(w, "invalid SDP fragment", http.StatusBadRequest)
		return
	}

	item.mu.Lock()
	locked := true
	defer func() {
		if locked {
			item.mu.Unlock()
		}
	}()
	if item.closed {
		http.NotFound(w, r)
		return
	}
	if err = validateWhepResourceFence(r, item); err != nil {
		writeWhepFenceError(w, err)
		return
	}

	ufrag, password, hasCredentials := fragment.credentials()
	restarting := hasCredentials && ufrag != item.remoteUfrag
	if restarting {
		if ifMatch != "*" {
			http.Error(w, "ICE restart requires If-Match: *", http.StatusPreconditionFailed)
			return
		}
	} else if ifMatch != item.etag {
		http.Error(w, "ICE generation does not match", http.StatusPreconditionFailed)
		return
	}
	candidates, err := fragment.candidates()
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	if !restarting {
		for _, candidate := range candidates {
			if err = item.pc.AddICECandidate(candidate); err != nil {
				http.Error(w, "Pion rejected ICE candidate", http.StatusBadRequest)
				return
			}
		}
		// RFC 9725 4.3.2 / WHEP 4.5.2: a plain candidate PATCH answers 204 and
		// MUST NOT carry an ETag (only create and restart do).
		w.WriteHeader(http.StatusNoContent)
		return
	}

	restartedOffer, err := replaceCredentials(item.remoteOffer, ufrag, password)
	if err != nil {
		http.Error(w, "cannot apply ICE restart", http.StatusUnprocessableEntity)
		return
	}
	if err = item.pc.SetRemoteDescription(pion.SessionDescription{Type: pion.SDPTypeOffer, SDP: restartedOffer}); err != nil {
		http.Error(w, "Pion rejected ICE restart", http.StatusUnprocessableEntity)
		return
	}
	answer, err := item.pc.CreateAnswer(nil)
	if err != nil {
		http.Error(w, "create restart answer", http.StatusInternalServerError)
		return
	}
	if err = item.pc.SetLocalDescription(answer); err != nil {
		http.Error(w, "set restart answer", http.StatusInternalServerError)
		return
	}
	// Release item.mu while waiting for ICE gathering so pion's OnConnectionStateChange
	// callback (which acquires item.mu in whepHandlePeerState) cannot stall pion's
	// ops queue behind GatherDeadline.
	pc := item.pc
	itemID := item.id
	item.mu.Unlock()
	locked = false
	localSDP, gatherIncomplete, err := CompleteAnswerContext(r.Context(), pc)
	if err != nil {
		if r.Context().Err() != nil {
			return
		}
		http.Error(w, "restart has no local answer", http.StatusInternalServerError)
		return
	}
	WarnGatherIncomplete(gatherIncomplete, "whep restart", itemID)
	item.mu.Lock()
	locked = true
	if item.closed {
		http.NotFound(w, r)
		return
	}
	for _, candidate := range candidates {
		if err = item.pc.AddICECandidate(candidate); err != nil {
			http.Error(w, "Pion rejected restart candidate", http.StatusBadRequest)
			return
		}
	}
	responseFragment, err := answerFragment(localSDP)
	if err != nil {
		http.Error(w, "encode restart fragment", http.StatusInternalServerError)
		return
	}
	encoded, err := responseFragment.marshal()
	if err != nil {
		http.Error(w, "marshal restart fragment", http.StatusInternalServerError)
		return
	}
	localUfrag, _, err := descriptionCredentials(localSDP)
	if err != nil {
		http.Error(w, "restart answer has no ICE credentials", http.StatusInternalServerError)
		return
	}
	item.remoteOffer, item.remoteUfrag, item.etag = restartedOffer, ufrag, quoteETag(localUfrag)
	w.Header().Set("Content-Type", trickleICEContentType)
	w.Header().Set("ETag", item.etag)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(encoded)
}

func whepDelete(w http.ResponseWriter, r *http.Request, resourceID string) {
	item := whepSessionByID(resourceID)
	if item != nil {
		item.mu.Lock()
		if !item.closed {
			if err := validateWhepResourceFence(r, item); err != nil {
				item.mu.Unlock()
				writeWhepFenceError(w, err)
				return
			}
			if ifMatch := strings.TrimSpace(r.Header.Get("If-Match")); ifMatch != "" && ifMatch != item.etag {
				item.mu.Unlock()
				http.Error(w, "ICE generation does not match", http.StatusPreconditionFailed)
				return
			}
		}
		item.mu.Unlock()
	}
	if item != nil {
		whepCloseSession(item)
	}
	// Idempotent: a Pion state-change callback (whepHandlePeerState) can win
	// this race and close the resource itself first -- same final state
	// either way, so DELETE still reports success.
	w.WriteHeader(http.StatusOK)
}

// whepHandlePeerState is this session's single subscriber to Conn's own
// Fire(state) (registered via conn.Listen in whepCreate). It never touches
// whepSessions/whepByClient directly -- Failed starts (or Closed
// short-circuits straight to) whepCloseSession, which owns that.
func whepHandlePeerState(item *whepSession, state pion.PeerConnectionState) {
	item.mu.Lock()
	if item.closed {
		item.mu.Unlock()
		return
	}
	item.state = state
	if state == pion.PeerConnectionStateConnected {
		item.everConnected = true
		if item.connectTimer != nil {
			item.connectTimer.Stop()
			item.connectTimer = nil
		}
	}
	if state == pion.PeerConnectionStateClosed {
		item.mu.Unlock()
		whepCloseSession(item)
		return
	}
	if state == pion.PeerConnectionStateFailed {
		if item.failureTimer == nil {
			item.failureTimer = time.AfterFunc(whepFailedRetention, func() { whepExpireFailed(item) })
		}
	} else if item.failureTimer != nil {
		// A same-resource ICE restart (or a spontaneous ICE recovery) moved
		// the live PeerConnection out of Failed -- cancel the pending
		// expiry, this resource does not need to die anymore.
		item.failureTimer.Stop()
		item.failureTimer = nil
	}
	item.mu.Unlock()
}

func whepExpireFailed(item *whepSession) {
	item.mu.Lock()
	if item.closed || item.state != pion.PeerConnectionStateFailed {
		item.failureTimer = nil
		item.mu.Unlock()
		return
	}
	item.failureTimer = nil
	item.mu.Unlock()
	whepCloseSession(item)
}

func whepExpireConnect(item *whepSession) {
	item.mu.Lock()
	if item.closed || item.everConnected {
		item.connectTimer = nil
		item.mu.Unlock()
		return
	}
	item.connectTimer = nil
	item.mu.Unlock()
	whepCloseSession(item)
}

// whepCloseSession must stay bounded regardless of what item.closeFn's
// underlying transport is doing -- every caller (whepDelete,
// whepHandlePeerState, whepExpireFailed, whepRegister's eviction of a
// superseded session) depends on that. item.closeFn() is conn.Close
// (pkg/webrtc/conn.go) for a media resource -- which closes the raw pion
// PeerConnection, the thing that actually unblocks anything stuck on a dead
// transport -- or a data session's own combined session-then-PeerConnection
// teardown (resource.go) for a data resource. There is no separate
// "outbound queue" to stop afterward the way camd's sessionOutbound needed
// (this package's Conn writes RTP directly through Pion's own senders, no
// per-viewer coalescing queue in front of it), so the ordering hazard camd's
// closeSession doc comment warns about does not apply here -- but the
// idempotency guard (alreadyClosed) still does: this can be reached from
// multiple, genuinely racing callers.
func whepCloseSession(item *whepSession) {
	item.mu.Lock()
	if item.failureTimer != nil {
		item.failureTimer.Stop()
		item.failureTimer = nil
	}
	if item.connectTimer != nil {
		item.connectTimer.Stop()
		item.connectTimer = nil
	}
	alreadyClosed := item.closed
	item.closed = true
	item.mu.Unlock()
	whepRemoveIfCurrent(item)
	if !alreadyClosed {
		_ = item.closeFn()
	}
}

// validateWhepResourceFence lets a standards-generic WHEP client (no
// X-Go2rtc-* headers at all) PATCH/DELETE its own resource freely, but once
// a client identifies itself, only that same identity may mutate it -- an
// old browser tab/generation cannot reach into a newer one's resource.
// clientID/clientGeneration are set once at session construction and never
// mutated afterward, so reading them here needs no lock of their own (item's
// other, mutable fields still require item.mu, held by every caller).
func validateWhepResourceFence(r *http.Request, item *whepSession) error {
	clientID := strings.TrimSpace(r.Header.Get(whepSessionHeader))
	generation, err := optionalGeneration(r.Header.Get(whepGenerationHeader))
	if err != nil {
		return fmt.Errorf("%s must be an unsigned integer: %w", whepGenerationHeader, err)
	}
	if clientID != "" && clientID != item.clientID {
		return ErrWhepStaleGeneration
	}
	if generation > 0 && item.clientGeneration > 0 && generation != item.clientGeneration {
		return ErrWhepStaleGeneration
	}
	return nil
}

func writeWhepFenceError(w http.ResponseWriter, err error) {
	if errors.Is(err, ErrWhepStaleGeneration) {
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}
	http.Error(w, err.Error(), http.StatusUnprocessableEntity)
}

func optionalGeneration(raw string) (uint64, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0, nil
	}
	return strconv.ParseUint(raw, 10, 64)
}

func quoteETag(value string) string { return `"` + strings.ReplaceAll(value, `"`, "") + `"` }

func randomID() (string, error) {
	buffer := make([]byte, 18)
	if _, err := rand.Read(buffer); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buffer), nil
}
