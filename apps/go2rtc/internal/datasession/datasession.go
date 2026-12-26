// Package datasession is PLAN_GO2RTC_DATA.md §1's replacement for
// apps/opera-media-agent: a second thing go2rtc's own PeerConnection can
// serve (alongside WHEP media), carrying `.88`-scoped recordings/thumbnails/
// opera catalogs over OPRA v2 DataChannels instead of a second Go binary
// long-polling `.88` over HTTPS. It never reads a credential and never opens
// fileDB.db3 -- `.88` builds the scope (what this session may serve) and
// posts it once, at signalling time; everything after that is scopedfs
// (pkg/scopedfs) re-checking every path itself, exactly as if `.88` were not
// trusted at all.
//
// No `datasession:` block in go2rtc.yaml means this module registers no
// routes at all (Init returns early) -- a deployment that has not yet rolled
// out the new roots/http_images config keeps running exactly as it did
// before this module existed.
package datasession

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/AlexxIT/go2rtc/internal/api"
	"github.com/AlexxIT/go2rtc/internal/app"
	"github.com/AlexxIT/go2rtc/internal/webrtc"
	"github.com/AlexxIT/go2rtc/pkg/scopedfs"
	pion "github.com/pion/webrtc/v4"
	"github.com/rs/zerolog"
)

const (
	defaultMaxSessions        = 8
	defaultImageCacheMB       = 32
	defaultImageMaxConcurrent = 4

	// maxBodyBytes bounds the POST body (offer + scope JSON together) --
	// PLAN_GO2RTC_DATA.md §1.4 says "≤1 MiB"; a day's worth of recording+
	// thumbnail entries (a few hundred, each a short JSON object) measures in
	// the tens of KB, so 1 MiB is headroom against a malformed/hostile body,
	// not a realistic scope size.
	maxBodyBytes = 1 << 20

	// idleTimeout: PLAN_GO2RTC_DATA.md §1.4's "会话10分钟无任何控制消息...
	// 自己关闭" -- reset on every control-channel message this session
	// receives. A session with nothing left to say (the browser closed the
	// tab, or the tab is just sitting idle on a fully-loaded day) is not
	// worth keeping a PeerConnection alive for.
	idleTimeout = 10 * time.Minute
)

type Config struct {
	MaxSessions        int               `yaml:"max_sessions"`
	ImageCacheMB       int               `yaml:"image_cache_mb"`
	ImageMaxConcurrent int               `yaml:"image_max_concurrent"`
	Roots              map[string]string `yaml:"roots"`
	HTTPImages         map[string]string `yaml:"http_images"`
}

var (
	log zerolog.Logger

	moduleFileRoots      map[string]scopedfs.Root
	moduleHTTPSources    map[string]*httpImageSource
	moduleImageCache     *imageCache
	moduleImageSemaphore chan struct{}
	moduleSources        map[string]sourceKind

	moduleMaxSessions   int
	activeSessionsCount atomic.Int64
)

func Init() {
	var cfg struct {
		Mod *Config `yaml:"datasession"`
	}
	app.LoadConfig(&cfg)

	log = app.GetLogger("datasession")

	if cfg.Mod == nil {
		// No block at all: stay silent and register nothing (this package's
		// own doc comment). This is the expected state on `.11` until the
		// deploy rollout in deploy/camera-go2rtc/README.md's "datasession
		// 升级" section actually adds the block.
		return
	}

	fileRoots := make(map[string]scopedfs.Root, len(cfg.Mod.Roots))
	sources := make(map[string]sourceKind, len(cfg.Mod.Roots)+len(cfg.Mod.HTTPImages))
	for name, rawRoot := range cfg.Mod.Roots {
		root, err := scopedfs.NewRoot(rawRoot)
		if err != nil {
			// A bad root is a deploy misconfiguration, not a request to
			// ignore just that one source: refusing to register ANY route
			// fails loudly (a 404 on the whole feature) instead of silently
			// running with a half-broken scope every future request would
			// trip over one entry at a time.
			log.Error().Err(err).Str("root", name).Msg("[datasession] invalid root, module disabled")
			return
		}
		fileRoots[name] = root
		sources[name] = sourceFile
	}

	httpSources := make(map[string]*httpImageSource, len(cfg.Mod.HTTPImages))
	for name, rawURL := range cfg.Mod.HTTPImages {
		source, err := newHTTPImageSource(rawURL)
		if err != nil {
			log.Error().Err(err).Str("source", name).Msg("[datasession] invalid http image source, module disabled")
			return
		}
		httpSources[name] = source
		sources[name] = sourceHTTP
	}

	imageCacheMB := cfg.Mod.ImageCacheMB
	if imageCacheMB <= 0 {
		imageCacheMB = defaultImageCacheMB
	}
	imageMaxConcurrent := cfg.Mod.ImageMaxConcurrent
	if imageMaxConcurrent <= 0 {
		imageMaxConcurrent = defaultImageMaxConcurrent
	}
	moduleMaxSessions = cfg.Mod.MaxSessions
	if moduleMaxSessions <= 0 {
		moduleMaxSessions = defaultMaxSessions
	}

	moduleFileRoots = fileRoots
	moduleHTTPSources = httpSources
	moduleSources = sources
	moduleImageCache = newImageCache(int64(imageCacheMB) << 20)
	moduleImageSemaphore = make(chan struct{}, imageMaxConcurrent)

	api.HandleFunc("api/datasession", createHandler)
	// ".../api/datasession/{id}" (PATCH trickle, DELETE, GET probe) is a
	// subtree of the create endpoint, same dual-registration reason
	// internal/webrtc/webrtc.go's own Init gives for "api/webrtc"/
	// "api/webrtc/": net/http's ServeMux only matches a pattern ending in
	// "/" against anything below it.
	api.HandleFunc("api/datasession/", resourceHandler)

	log.Info().Int("roots", len(fileRoots)).Int("http_images", len(httpSources)).Msg("[datasession] ready")
}

// resourceHandler extracts the trailing path segment as a resource id and
// dispatches through internal/webrtc's exported ServeResource -- the exact
// same whepServeResource a WHEP viewer's "/api/webrtc/{id}" goes through
// (generation-fencing, ETag, PATCH trickle, DELETE, Failed retention), none
// of it duplicated here.
func resourceHandler(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSuffix(r.URL.Path, "/")
	if idx := strings.LastIndex(id, "/"); idx >= 0 {
		id = id[idx+1:]
	}
	if id == "" {
		http.NotFound(w, r)
		return
	}
	webrtc.ServeResource(w, r, id)
}

type createRequest struct {
	Offer string       `json:"offer"`
	Scope ScopeRequest `json:"scope"`
}

func createHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	if err != nil {
		http.Error(w, "request body too large or unreadable", http.StatusBadRequest)
		return
	}
	var request createRequest
	if err := json.Unmarshal(body, &request); err != nil {
		http.Error(w, "invalid request body", http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(request.Offer) == "" {
		http.Error(w, "offer is required", http.StatusBadRequest)
		return
	}
	if err := validateScope(request.Scope.Entries, moduleSources); err != nil {
		// Never err.Error() to the client: validateScope's own messages are
		// static and never interpolate a key/path, but failing closed here
		// (a fixed message) means that guarantee does not depend on every
		// future edit to scope.go remembering it.
		http.Error(w, "invalid scope", http.StatusBadRequest)
		return
	}

	if !acquireSessionSlot() {
		http.Error(w, "too many active data sessions", http.StatusServiceUnavailable)
		return
	}
	var releaseSlotOnce sync.Once
	releaseSlot := func() { releaseSlotOnce.Do(releaseSessionSlot) }
	keepSlot := false
	defer func() {
		if !keepSlot {
			releaseSlot()
		}
	}()

	iceOptions, err := webrtc.RequestICEOptions(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	pc, err := webrtc.NewDataPeerConnection(iceOptions)
	if err != nil {
		log.Error().Err(err).Msg("[datasession] create PeerConnection")
		http.Error(w, "create data session", http.StatusInternalServerError)
		return
	}
	keepPC := false
	defer func() {
		if !keepPC {
			_ = pc.Close()
		}
	}()

	catalog := NewCatalog(request.Scope.Entries, moduleFileRoots, moduleHTTPSources, moduleImageCache, moduleImageSemaphore)

	var holder sessionHolder
	var idleMu sync.Mutex
	var idleTimer *time.Timer
	var idleStopped bool
	touchIdle := func() {
		idleMu.Lock()
		defer idleMu.Unlock()
		if !idleStopped && idleTimer != nil {
			idleTimer.Reset(idleTimeout)
		}
	}
	// closeFn releases exactly this session's own state (the OPRA Session,
	// then the bare PeerConnection) -- it is called ONLY by
	// internal/webrtc's own whepCloseSession (DELETE, Failed-retention
	// expiry, a superseded registration, or the Closed-state callback),
	// never directly by this file, so it is idempotent-by-construction the
	// same way every other resource's closeFn already is (whepCloseSession's
	// own alreadyClosed guard). This module's idle timeout (below) goes
	// through webrtc.CloseResource(id) for exactly that reason, not by
	// calling this closure or pc.Close() itself.
	closeFn := func() error {
		idleMu.Lock()
		idleStopped = true
		if idleTimer != nil {
			idleTimer.Stop()
			idleTimer = nil
		}
		idleMu.Unlock()
		releaseSlot()
		holder.close()
		return pc.Close()
	}

	wireDataChannels(pc, catalog, &holder, touchIdle)

	answer, gatherIncomplete, err := webrtc.NegotiateOfferContext(r.Context(), pc, request.Offer)
	if err != nil {
		if r.Context().Err() != nil {
			return
		}
		log.Warn().Err(err).Msg("[datasession] negotiate")
		http.Error(w, "negotiate data session", http.StatusInternalServerError)
		return
	}

	if r.Context().Err() != nil {
		return
	}

	id, err := webrtc.RegisterResource(w, r, pc, closeFn, request.Offer, answer)
	if err != nil {
		if r.Context().Err() != nil {
			return
		}
		log.Warn().Err(err).Msg("[datasession] register resource")
		if errors.Is(err, webrtc.ErrWhepStaleGeneration) {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		http.Error(w, "register data session", http.StatusInternalServerError)
		return
	}
	webrtc.WarnGatherIncomplete(gatherIncomplete, "datasession", id)

	holder.setOnClose(func() { go webrtc.CloseResource(id) })

	idleMu.Lock()
	if !idleStopped {
		idleTimer = time.AfterFunc(idleTimeout, func() { webrtc.CloseResource(id) })
	}
	idleMu.Unlock()

	keepSlot = true
	keepPC = true
}

// sessionHolder lets closeFn (built before the session exists -- it is only
// constructed once all three DataChannels have arrived) reach it, or no-op if
// they never did.
type sessionHolder struct {
	mu      sync.Mutex
	s       *session
	closed  bool
	onClose func()
}

func (holder *sessionHolder) set(s *session) {
	holder.mu.Lock()
	if holder.closed {
		holder.mu.Unlock()
		go s.close()
		return
	}
	holder.s = s
	fn := holder.onClose
	holder.mu.Unlock()
	if fn != nil {
		s.setOnClose(fn)
	}
}

func (holder *sessionHolder) setOnClose(fn func()) {
	holder.mu.Lock()
	holder.onClose = fn
	s := holder.s
	alreadyClosed := holder.closed
	holder.mu.Unlock()
	if s != nil {
		s.setOnClose(fn)
	}
	if alreadyClosed && fn != nil {
		fn()
	}
}

func (holder *sessionHolder) close() {
	holder.mu.Lock()
	holder.closed = true
	s := holder.s
	holder.s = nil
	holder.mu.Unlock()
	if s != nil {
		s.close()
	}
}

// wireDataChannels matches three DataChannels by label (anything else is
// closed) and builds the session once all three have arrived.
func wireDataChannels(pc *pion.PeerConnection, catalog *Catalog, holder *sessionHolder, touchIdle func()) {
	var mu sync.Mutex
	var control, media, image *pion.DataChannel
	var built bool

	pc.OnDataChannel(func(channel *pion.DataChannel) {
		mu.Lock()
		if built {
			mu.Unlock()
			_ = channel.Close()
			return
		}
		switch channel.Label() {
		case "opra-control":
			if control != nil {
				mu.Unlock()
				_ = channel.Close()
				return
			}
			control = channel
		case "opra-media":
			if media != nil {
				mu.Unlock()
				_ = channel.Close()
				return
			}
			media = channel
		case "opra-image":
			if image != nil {
				mu.Unlock()
				_ = channel.Close()
				return
			}
			image = channel
		default:
			mu.Unlock()
			_ = channel.Close()
			return
		}
		if control == nil || media == nil || image == nil {
			mu.Unlock()
			return
		}
		built = true
		c, m, i := control, media, image
		mu.Unlock()

		s := newSession(c, m, i, catalog, cap(moduleImageSemaphore)+1)
		holder.set(s)
		s.closeWith(c, m, i)
		// Failed, not Disconnected: Disconnected is pion's 5 s without traffic and recovers on its own (a phone on a
		// poor network), so the stream keeps going; Failed comes 25 s later, when a killed app's GPU slot is freed.
		// In a goroutine: interrupt waits for the stream to exit, and pion's ICE callback must not block on that.
		pc.OnICEConnectionStateChange(func(state pion.ICEConnectionState) {
			switch state {
			case pion.ICEConnectionStateFailed, pion.ICEConnectionStateClosed:
				go s.interrupt()
			}
		})

		c.OnMessage(func(message pion.DataChannelMessage) {
			touchIdle()
			s.handle(message.Data, message.IsString)
		})
		maybeHello := func() {
			if c.ReadyState() == pion.DataChannelStateOpen &&
				m.ReadyState() == pion.DataChannelStateOpen &&
				i.ReadyState() == pion.DataChannelStateOpen {
				s.sendHello()
			}
		}
		c.OnOpen(maybeHello)
		m.OnOpen(maybeHello)
		i.OnOpen(maybeHello)
		maybeHello()
	})
}

func acquireSessionSlot() bool {
	for {
		current := activeSessionsCount.Load()
		if int(current) >= moduleMaxSessions {
			return false
		}
		if activeSessionsCount.CompareAndSwap(current, current+1) {
			return true
		}
	}
}

func releaseSessionSlot() { activeSessionsCount.Add(-1) }

// ActiveSessions reports the current number of registered data sessions --
// exported for tests only (this package's own datasession_test.go asserts
// max_sessions is enforced and released again after DELETE/idle-close).
func ActiveSessions() int64 { return activeSessionsCount.Load() }
