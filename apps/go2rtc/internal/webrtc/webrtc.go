package webrtc

import (
	"errors"
	"net"
	"strings"

	"github.com/AlexxIT/go2rtc/internal/api"
	"github.com/AlexxIT/go2rtc/internal/api/ws"
	"github.com/AlexxIT/go2rtc/internal/app"
	"github.com/AlexxIT/go2rtc/internal/nvenc"
	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/webrtc"
	pion "github.com/pion/webrtc/v4"
	"github.com/rs/zerolog"
)

func Init() {
	var cfg struct {
		Mod struct {
			Listen     string           `yaml:"listen"`
			Candidates []string         `yaml:"candidates"`
			IceServers []pion.ICEServer `yaml:"ice_servers"`
			Filters    webrtc.Filters   `yaml:"filters"`
			BWE        webrtc.BWE       `yaml:"bwe"`
		} `yaml:"webrtc"`
	}

	cfg.Mod.Listen = ":8555"
	cfg.Mod.IceServers = []pion.ICEServer{
		{URLs: []string{"stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"}},
	}

	app.LoadConfig(&cfg)

	log = app.GetLogger("webrtc")

	if log.Debug().Enabled() {
		itfs, _ := net.Interfaces()
		for _, itf := range itfs {
			addrs, _ := itf.Addrs()
			log.Debug().Msgf("[webrtc] interface %+v addrs %v", itf, addrs)
		}
	}

	address, network, _ := strings.Cut(cfg.Mod.Listen, "/")
	for _, candidate := range cfg.Mod.Candidates {
		AddCandidate(network, candidate)

		if strings.HasPrefix(candidate, "stun:") && stuns == nil {
			for _, ice := range cfg.Mod.IceServers {
				for _, url := range ice.URLs {
					if strings.HasPrefix(url, "stun:") {
						stuns = append(stuns, url[5:])
					}
				}
			}
		}
	}

	webrtc.OnNewListener = func(ln any) {
		switch ln := ln.(type) {
		case *net.TCPListener:
			log.Info().Stringer("addr", ln.Addr()).Msg("[webrtc] listen tcp")
		case *net.UDPConn:
			log.Info().Stringer("addr", ln.LocalAddr()).Msg("[webrtc] listen udp")
		}
	}

	var err error

	// create pionAPI with custom codecs list and custom network settings
	serverAPI, err = webrtc.NewServerAPI(network, address, &cfg.Mod.Filters, cfg.Mod.BWE)
	if err != nil {
		log.Error().Err(err).Caller().Send()
		return
	}

	// use same API for WebRTC server and client if no address
	clientAPI = serverAPI

	if address != "" {
		clientAPI, _ = webrtc.NewAPI()
	}

	pionConf = pion.Configuration{
		ICEServers:   cfg.Mod.IceServers,
		SDPSemantics: pion.SDPSemanticsUnifiedPlanWithFallback,
	}

	PeerConnection = func(active bool) (*pion.PeerConnection, error) {
		// active - client, passive - server
		if active {
			return clientAPI.NewPeerConnection(pionConf)
		} else {
			return serverAPI.NewPeerConnection(pionConf)
		}
	}

	// async WebRTC server (two API versions)
	ws.HandleFunc("webrtc", asyncHandler)
	ws.HandleFunc("webrtc/offer", asyncHandler)
	ws.HandleFunc("webrtc/candidate", candidateHandler)

	// sync WebRTC server (two API versions)
	api.HandleFunc("api/webrtc", syncHandler)
	// WHEP resource paths (".../api/webrtc/{id}", whep.go) are a subtree of
	// the same endpoint -- net/http's ServeMux only matches a pattern
	// ending in "/" against anything below it, so the exact match above
	// does not cover them and this second registration is required
	// alongside it, not instead of it.
	api.HandleFunc("api/webrtc/", syncHandler)

	// WebRTC client
	streams.HandleFunc("webrtc", streamsHandler)
}

var serverAPI, clientAPI *webrtc.API

var pionConf pion.Configuration

var log zerolog.Logger

var PeerConnection func(active bool) (*pion.PeerConnection, error)

// ICEOptions carries per-request ICE overrides that the BUSINESS layer, not
// go2rtc, decides to inject -- see PLAN_GO2RTC.md WP2. Both fields are
// independent and optional:
//   - Servers == nil means "use whatever ice_servers the YAML config set"
//     (Init's cfg.Mod.IceServers, baked into pionConf below). This is what
//     every caller that predates WP2 already relied on.
//   - TransportPolicy's zero value is pion.ICETransportPolicyAll, which is
//     ALSO what an unset Configuration.ICETransportPolicy means to pion
//     itself, so a caller that only wants to inject TURN credentials
//     without forcing relay-only can leave TransportPolicy unset and get
//     exactly that.
//
// go2rtc does not decide WHEN to populate this -- see ServerConn's own doc
// comment for how the zero value keeps every non-opted-in request on the
// exact pre-WP2 code path.
type ICEOptions struct {
	Servers         []pion.ICEServer
	TransportPolicy pion.ICETransportPolicy
}

// ServerConn creates a passive (server-side) Conn. It exists separately from
// PeerConnection because the Conn has to be built in the same call as its
// PeerConnection -- see (*webrtc.API).NewServerConn.
//
// opts == ICEOptions{} (the zero value: no Servers, TransportPolicy == All)
// reuses pionConf UNCHANGED -- not a Configuration rebuilt with the same-
// looking fields copied over -- so every caller that does not opt in stays
// byte-for-byte the pre-WP2 code path. Per PLAN_GO2RTC.md WP2's "流量闸不能
// 破": that is every LAN request today, since nothing downstream of here
// populates opts unless a request explicitly carried WP2's own headers
// (internal/webrtc/ice_request.go's requestICEOptions) or the WS path's
// pre-existing offer.ICEServers (asyncHandler below).
//
// When either field IS set, pionConf is copied then selectively overridden,
// not replaced -- this also fixes a latent bug in the pre-WP2 version of
// this function (`pion.Configuration{ICEServers: iceServers}`, discarding
// every other pionConf field): it silently dropped SDPSemantics back to its
// zero value (SDPSemanticsUnifiedPlan) instead of the configured
// SDPSemanticsUnifiedPlanWithFallback, for every WS caller that supplied
// offer.ICEServers. Copy-then-override cannot reintroduce that class of bug
// for any field pionConf gains in the future.
func ServerConn(opts ICEOptions) (*webrtc.Conn, error) {
	if opts.Servers == nil && opts.TransportPolicy == pion.ICETransportPolicyAll {
		return serverAPI.NewServerConn(pionConf)
	}
	conf := pionConf
	if opts.Servers != nil {
		conf.ICEServers = opts.Servers
	}
	conf.ICETransportPolicy = opts.TransportPolicy
	return serverAPI.NewServerConn(conf)
}

func asyncHandler(tr *ws.Transport, msg *ws.Message) (err error) {
	var stream *streams.Stream
	var mode core.Mode

	query := tr.Request.URL.Query()
	if name := query.Get("src"); name != "" {
		stream, _ = streams.GetOrPatch(query)
		mode = core.ModePassiveConsumer
		log.Debug().Str("src", name).Msg("[webrtc] new consumer")
	} else if name = query.Get("dst"); name != "" {
		stream = streams.Get(name)
		mode = core.ModePassiveProducer
		log.Debug().Str("src", name).Msg("[webrtc] new producer")
	}

	if stream == nil {
		return errors.New(api.StreamNotFound)
	}

	var offer struct {
		Type       string           `json:"type"`
		SDP        string           `json:"sdp"`
		ICEServers []pion.ICEServer `json:"ice_servers"`
	}

	// V2 - json/object exchange, V1 - raw SDP exchange
	apiV2 := msg.Type == "webrtc"

	if apiV2 {
		if err = msg.Unmarshal(&offer); err != nil {
			return err
		}
	} else {
		offer.SDP = msg.String()
	}

	// create new Conn (and its PeerConnection) together, so the Conn keeps its
	// own bandwidth estimator -- see (*webrtc.API).NewServerConn.
	var conn *webrtc.Conn
	if conn, err = ServerConn(ICEOptions{Servers: offer.ICEServers}); err != nil {
		log.Error().Err(err).Caller().Send()
		return err
	}

	var sendAnswer core.Waiter

	// protect from blocking on errors
	defer sendAnswer.Done(nil)

	conn.Mode = mode
	conn.Protocol = "ws"
	conn.UserAgent = tr.Request.UserAgent()
	conn.Listen(func(msg any) {
		switch msg := msg.(type) {
		case pion.PeerConnectionState:
			if msg != pion.PeerConnectionStateClosed {
				return
			}
			switch mode {
			case core.ModePassiveConsumer:
				stream.RemoveConsumer(conn)
				// PLAN_GO2RTC.md WP4: release this viewer's IDRLimiter
				// state -- mirrors the OnPLI registration below; see
				// control.IDRLimiter.Forget's own doc comment for why
				// skipping this leaks one map entry per viewer for the
				// life of the process. A no-op if this stream has no
				// registered control loop (internal/nvenc/loop.go's
				// registry doc comment), which is every stream today.
				nvenc.HandleDisconnect(stream, nvenc.ViewerID(conn.ID))
			case core.ModePassiveProducer:
				stream.RemoveProducer(conn)
			}

		case *pion.ICECandidate:
			if !FilterCandidate(msg) {
				return
			}
			_ = sendAnswer.Wait()

			s := msg.ToJSON().Candidate
			log.Trace().Str("candidate", s).Msg("[webrtc] local ")
			tr.Write(&ws.Message{Type: "webrtc/candidate", Value: s})
		}
	})

	log.Trace().Msgf("[webrtc] offer:\n%s", offer.SDP)

	// 1. SetOffer, so we can get remote client codecs
	if err = conn.SetOffer(offer.SDP); err != nil {
		log.Warn().Err(err).Caller().Send()
		return err
	}

	switch mode {
	case core.ModePassiveConsumer:
		// 2. AddConsumer, so we get new tracks
		if err = stream.AddConsumer(conn); err != nil {
			log.Debug().Err(err).Msg("[webrtc] add consumer")
			_ = conn.Close()
			return err
		}
		// PLAN_GO2RTC.md WP4: forward this viewer's PLI/FIR requests into
		// whatever control loop (if any) is registered for this stream.
		// A lookup, not a direct call, is what keeps this wiring generic
		// across every stream type this handler serves (most have no
		// encoder behind them at all) -- see internal/nvenc/loop.go's
		// registry doc comment.
		conn.OnPLI = func() { nvenc.HandlePLI(stream, nvenc.ViewerID(conn.ID)) }
		// ...and start the loop now rather than at this viewer's first PLI --
		// see nvenc.HandleConnect's doc comment.
		nvenc.HandleConnect(stream)
	case core.ModePassiveProducer:
		stream.AddProducer(conn)
	}

	// 3. Exchange SDP without waiting all candidates
	answer, err := conn.GetAnswer()
	log.Trace().Msgf("[webrtc] answer\n%s", answer)

	if err != nil {
		log.Error().Err(err).Caller().Send()
		return err
	}

	if apiV2 {
		desc := pion.SessionDescription{Type: pion.SDPTypeAnswer, SDP: answer}
		tr.Write(&ws.Message{Type: "webrtc", Value: desc})
	} else {
		tr.Write(&ws.Message{Type: "webrtc/answer", Value: answer})
	}

	sendAnswer.Done(nil)

	asyncCandidates(tr, conn)

	return nil
}

// ExchangeSDP negotiates stream against a plain offer/answer exchange (the
// JSON/form/raw-SDP branches of outputWebRTC in server.go, plus the hass and
// webtorrent integrations). iceOpts is WP2's per-request override -- see
// ICEOptions and ServerConn's own doc comments; a caller with nothing to
// inject passes the zero value ICEOptions{}, which is exactly what every
// caller other than outputWebRTC does today.
func ExchangeSDP(stream *streams.Stream, offer, desc, userAgent string, iceOpts ICEOptions) (answer string, err error) {
	// create new Conn (and its PeerConnection) together, so the Conn keeps its
	// own bandwidth estimator -- see (*webrtc.API).NewServerConn.
	var conn *webrtc.Conn
	if conn, err = ServerConn(iceOpts); err != nil {
		log.Error().Err(err).Caller().Send()
		return
	}

	conn.FormatName = desc
	conn.UserAgent = userAgent
	conn.Protocol = "http"
	conn.Listen(func(msg any) {
		switch msg := msg.(type) {
		case pion.PeerConnectionState:
			if msg != pion.PeerConnectionStateClosed {
				return
			}
			if conn.Mode == core.ModePassiveConsumer {
				stream.RemoveConsumer(conn)
				// PLAN_GO2RTC.md WP4 -- see asyncHandler's identical
				// wiring (above in this file) for the rationale.
				nvenc.HandleDisconnect(stream, nvenc.ViewerID(conn.ID))
			} else {
				stream.RemoveProducer(conn)
			}
		}
	})

	// 1. SetOffer, so we can get remote client codecs
	log.Trace().Msgf("[webrtc] offer:\n%s", offer)

	if err = conn.SetOffer(offer); err != nil {
		log.Warn().Err(err).Caller().Send()
		return
	}

	if IsConsumer(conn) {
		conn.Mode = core.ModePassiveConsumer

		// 2. AddConsumer, so we get new tracks
		if err = stream.AddConsumer(conn); err != nil {
			log.Warn().Err(err).Caller().Send()
			_ = conn.Close()
			return
		}
		// PLAN_GO2RTC.md WP4 -- see asyncHandler's identical wiring above
		// for the rationale. NOT wired for WHEP's own consumer path
		// (whep.go's whepCreate, which does not call this function) --
		// see this WP4 submission's own report for that gap.
		conn.OnPLI = func() { nvenc.HandlePLI(stream, nvenc.ViewerID(conn.ID)) }
		// ...and start the loop now rather than at this viewer's first PLI --
		// see nvenc.HandleConnect's doc comment.
		nvenc.HandleConnect(stream)
	} else {
		conn.Mode = core.ModePassiveProducer

		stream.AddProducer(conn)
	}

	var gatherIncomplete bool
	answer, gatherIncomplete, err = conn.GetCompleteAnswer(GetCandidates(), FilterCandidate)
	WarnGatherIncomplete(gatherIncomplete, "webrtc", conn.ID)
	log.Trace().Msgf("[webrtc] answer\n%s", answer)

	if err != nil {
		log.Error().Err(err).Caller().Send()
	}

	return
}

func IsConsumer(conn *webrtc.Conn) bool {
	// if wants get video - consumer
	for _, media := range conn.GetMedias() {
		if media.Kind == core.KindVideo && media.Direction == core.DirectionSendonly {
			return true
		}
	}
	// if wants send video - producer
	for _, media := range conn.GetMedias() {
		if media.Kind == core.KindVideo && media.Direction == core.DirectionRecvonly {
			return false
		}
	}
	// if wants something - consumer
	for _, media := range conn.GetMedias() {
		if media.Direction == core.DirectionSendonly {
			return true
		}
	}
	return false
}
