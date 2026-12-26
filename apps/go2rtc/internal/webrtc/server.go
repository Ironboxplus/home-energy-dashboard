package webrtc

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/AlexxIT/go2rtc/internal/api"
	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/webrtc"
	pion "github.com/pion/webrtc/v4"
)

const (
	MimeSDP       = "application/sdp"
	maxOfferBytes = 256 << 10
)

// sessions tracks WHIP producer connections (inputWebRTC) by the id handed
// out in the Location header, so a later `DELETE ?id=` can find and close
// them. It does NOT track WHEP (outputWebRTC/application-sdp) sessions --
// those get their own resource registry with generation fencing and ICE
// restart support in whep.go, because a viewer resource needs state (ETag,
// remote offer, failed-retention timer) a WHIP producer never does.
//
// sessionsMu guards every access. Before it existed this map had none at
// all, despite every caller running on its own net/http request goroutine
// (PLAN_GO2RTC.md §3.3②): two WHIP POSTs arriving at the same instant -- not
// a hostile client, just two ordinary ones -- raced on the same map header
// and either tripped Go's own "fatal error: concurrent map writes" (a
// runtime fatal, unrecoverable, takes the whole process down) or were
// silently corrupted when the runtime didn't happen to catch it. See
// whep_test.go's TestWHIPSessions_ConcurrentCreate_NoDataRace, which
// reproduces this deterministically under `go test -race` before this fix.
var (
	sessionsMu sync.Mutex
	sessions   = map[string]*webrtc.Conn{}
)

func syncHandler(w http.ResponseWriter, r *http.Request) {
	// A WHEP resource URL (POST's own Location: .../{id}) is routed to
	// whep.go before anything else below -- GET/PATCH/DELETE on that path
	// address one specific viewer resource and need its generation-fencing
	// and ICE-restart state, which this file's plain `sessions` map (WHIP
	// producers only, see its own doc comment) does not carry. A bare
	// collection-level request (no trailing /{id}) falls through to the
	// switch below unchanged.
	if id, ok := whepResourceID(r.URL.Path); ok {
		whepServeResource(w, r, id)
		return
	}

	switch r.Method {
	case "POST":
		query := r.URL.Query()
		if query.Get("src") != "" {
			// WHEP or JSON SDP or raw SDP exchange
			outputWebRTC(w, r)
		} else if query.Get("dst") != "" {
			// WHIP SDP exchange
			inputWebRTC(w, r)
		} else {
			http.Error(w, "", http.StatusBadRequest)
		}

	case "PATCH":
		// TODO: WHIP (WHEP's own PATCH is handled above, via whepResourceID)
		http.Error(w, "", http.StatusMethodNotAllowed)

	case "DELETE":
		if id := r.URL.Query().Get("id"); id != "" {
			sessionsMu.Lock()
			conn, ok := sessions[id]
			if ok {
				delete(sessions, id)
			}
			sessionsMu.Unlock()
			if ok {
				_ = conn.Close()
			} else {
				http.Error(w, "", http.StatusNotFound)
			}
		} else {
			http.Error(w, "", http.StatusBadRequest)
		}

	case "OPTIONS":
		w.WriteHeader(http.StatusNoContent)

	default:
		http.Error(w, "", http.StatusMethodNotAllowed)
	}
}

// outputWebRTC support API depending on Content-Type:
// 1. application/json - receive {"type":"offer","sdp":"v=0\r\n..."} and response {"type":"answer","sdp":"v=0\r\n..."}
// 2. application/sdp - receive/response SDP via WebRTC-HTTP Egress Protocol (WHEP)
// 3. other - receive/response raw SDP
func outputWebRTC(w http.ResponseWriter, r *http.Request) {
	u := r.URL.Query().Get("src")
	stream := streams.Get(u)
	if stream == nil {
		http.Error(w, api.StreamNotFound, http.StatusNotFound)
		return
	}

	mediaType := r.Header.Get("Content-Type")
	if mediaType != "" {
		mediaType, _, _ = strings.Cut(mediaType, ";")
		mediaType = strings.ToLower(strings.TrimSpace(mediaType))
	}

	// WP2 (PLAN_GO2RTC.md §3.3①): decode any per-request ICE override before
	// touching the body, so a malformed header fails fast (400, no
	// PeerConnection spent) instead of surfacing as a confusing error deep
	// inside SetOffer/GetCompleteAnswer. Absence of both headers is not an
	// error -- see requestICEOptions' own doc comment.
	iceOpts, err := requestICEOptions(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxOfferBytes)

	var offer string
	var maxBytesErr *http.MaxBytesError

	switch mediaType {
	case "application/json":
		var desc pion.SessionDescription
		if err := json.NewDecoder(r.Body).Decode(&desc); err != nil {
			if errors.As(err, &maxBytesErr) {
				http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
				return
			}
			log.Error().Err(err).Caller().Send()
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		offer = desc.SDP

	case "application/x-www-form-urlencoded":
		if err := r.ParseForm(); err != nil {
			if errors.As(err, &maxBytesErr) {
				http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
				return
			}
			log.Error().Err(err).Caller().Send()
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		offerB64 := r.Form.Get("data")
		b, err := base64.StdEncoding.DecodeString(offerB64)
		if err != nil {
			log.Error().Err(err).Caller().Send()
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		offer = string(b)

	default:
		body, err := io.ReadAll(r.Body)
		if err != nil {
			if errors.As(err, &maxBytesErr) {
				http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
				return
			}
			log.Error().Err(err).Caller().Send()
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		offer = string(body)
	}

	// True WHEP (RFC-shaped: application/sdp) gets resource semantics --
	// Location, ETag, generation fencing, PATCH-driven ICE restart -- that
	// the other two exchange styles below were never speced to have and
	// don't ask for (PLAN_GO2RTC.md §3.3②/WP1). whepCreate owns its own
	// response entirely (headers + body + status), so it returns here
	// rather than falling into the generic ExchangeSDP path below.
	if mediaType == MimeSDP {
		whepCreate(w, r, stream, offer, r.UserAgent(), iceOpts)
		return
	}

	var desc string

	switch mediaType {
	case "application/json":
		desc = "webrtc/json"
	default:
		desc = "webrtc/post"
	}

	answer, err := ExchangeSDP(stream, offer, desc, r.UserAgent(), iceOpts)
	if err != nil {
		log.Error().Err(err).Caller().Send()
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	switch mediaType {
	case "application/json":
		w.Header().Set("Content-Type", mediaType)

		v := pion.SessionDescription{
			Type: pion.SDPTypeAnswer, SDP: answer,
		}
		err = json.NewEncoder(w).Encode(v)

	case "application/x-www-form-urlencoded":
		w.Header().Set("Content-Type", mediaType)
		answerB64 := base64.StdEncoding.EncodeToString([]byte(answer))
		_, err = w.Write([]byte(answerB64))

	default:
		w.Header().Set("Content-Type", mediaType)

		_, err = w.Write([]byte(answer))
	}

	if err != nil {
		log.Error().Err(err).Caller().Send()
		http.Error(w, err.Error(), http.StatusInternalServerError)
	}
}

func inputWebRTC(w http.ResponseWriter, r *http.Request) {
	dst := r.URL.Query().Get("dst")
	stream := streams.Get(dst)
	if stream == nil {
		http.Error(w, api.StreamNotFound, http.StatusNotFound)
		return
	}

	// 1. Get offer
	r.Body = http.MaxBytesReader(w, r.Body, maxOfferBytes)
	offer, err := io.ReadAll(r.Body)
	if err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		log.Error().Err(err).Caller().Send()
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	log.Trace().Msgf("[webrtc] WHIP offer\n%s", offer)

	// create new Conn (and its PeerConnection) together, so the Conn keeps its
	// own bandwidth estimator -- see (*webrtc.API).NewServerConn. WHIP
	// producers (this function) are not in WP2's scope: the producer here is
	// always the camera/Agent DVR machine on the LAN, not a remote viewer
	// needing TURN, so this deliberately stays ServerConn(ICEOptions{}) --
	// go2rtc's configured default -- rather than threading a header override
	// through as well.
	prod, err := ServerConn(ICEOptions{})
	if err != nil {
		log.Error().Err(err).Caller().Send()
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	prod.Mode = core.ModePassiveProducer
	prod.Protocol = "http"
	prod.UserAgent = r.UserAgent()

	// prod.Listen must be registered before SetOffer/GetCompleteAnswer, not
	// after -- pkg/core.Listener has no synchronization of its own (Listen
	// appends to a plain slice, Fire ranges over it), and pion's
	// OnConnectionStateChange (registered inside NewConn, before this
	// function ever sees `prod`) can start firing as soon as a remote AND
	// local description are both set, which SetOffer/GetCompleteAnswer are
	// what actually trigger. On a real network this window is negligible;
	// on loopback (the speed every test in this package runs at) it is not
	// -- go test -race can and does catch prod.Listen's append racing
	// against a Connected/Disconnected notification's Fire from Pion's own
	// ICE goroutine. Computing `id` before the offer/answer exchange (it
	// only depends on the current time, not on anything negotiation
	// produces) is what makes registering the callback this early possible.
	id := strconv.FormatInt(time.Now().UnixNano(), 36)
	prod.Listen(func(msg any) {
		switch msg := msg.(type) {
		case pion.PeerConnectionState:
			if msg == pion.PeerConnectionStateClosed {
				stream.RemoveProducer(prod)
				sessionsMu.Lock()
				delete(sessions, id)
				sessionsMu.Unlock()
			}
		}
	})

	if err = prod.SetOffer(string(offer)); err != nil {
		log.Warn().Err(err).Caller().Send()
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	answer, gatherIncomplete, err := prod.GetCompleteAnswer(GetCandidates(), FilterCandidate)
	if err != nil {
		log.Warn().Err(err).Caller().Send()
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	WarnGatherIncomplete(gatherIncomplete, "whip", id)

	log.Trace().Msgf("[webrtc] WHIP answer\n%s", answer)

	sessionsMu.Lock()
	sessions[id] = prod
	sessionsMu.Unlock()

	stream.AddProducer(prod)

	w.Header().Set("Content-Type", MimeSDP)
	w.Header().Set("Location", "webrtc?id="+id)
	w.WriteHeader(http.StatusCreated)

	if _, err = w.Write([]byte(answer)); err != nil {
		log.Warn().Err(err).Caller().Send()
		return
	}
}
