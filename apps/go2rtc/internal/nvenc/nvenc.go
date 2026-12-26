//go:build cgo && nvenc

// nvenc.go registers the "nvenc" stream scheme (PLAN_GO2RTC.md WP3b): a
// producer that opens camd's NVDEC/NVENC pipeline (media_cgo.go, this same
// package) against a source URL parsed by url.go, wraps it as a
// pkg/nvenc.AUSource, and hands the resulting pkg/nvenc.Producer to
// streams the same way every other streams.HandleFunc scheme does. WP3a
// occupied this build-tag slot with a placeholder that always returned
// "not implemented yet" (see git history) -- this replaces that handler's
// body; Init()'s shape (streams.HandleFunc("nvenc", nvencHandle)) is
// unchanged.
package nvenc

import (
	"time"

	"github.com/AlexxIT/go2rtc/internal/app"
	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/AlexxIT/go2rtc/pkg/core"
	pkgnvenc "github.com/AlexxIT/go2rtc/pkg/nvenc"
	"github.com/rs/zerolog"
)

func Init() {
	var cfg struct {
		Mod struct {
			// FloorBps/CeilingBps: PLAN_GO2RTC.md WP4's
			// pkg/control.TargetBitrate clamp range -- CeilingBps also
			// doubles as the public-bandwidth hard cap (that function's
			// own doc comment), so it must win if the two are ever
			// misconfigured inconsistently, which TargetBitrate already
			// guarantees.
			FloorBps   int `yaml:"floor_bps"`
			CeilingBps int `yaml:"ceiling_bps"`
			// LoopIntervalMs: how often the lazily-constructed control
			// loop (loop.go's lazyLookup) polls connected viewers'
			// bitrate estimates. Milliseconds, not time.Duration, because
			// YAML has no native duration literal and go2rtc's other
			// config structs (e.g. internal/webrtc's BWE) follow the same
			// plain-integer convention.
			LoopIntervalMs int `yaml:"loop_interval_ms"`
			// GPU contention reporting (contention.go). Empty URL: off.
			ContentionURL        string `yaml:"gpu_contention_url"`
			FirstFrameBudgetMs   int    `yaml:"first_frame_budget_ms"`
			LagBudgetMs          int    `yaml:"lag_budget_ms"`
			ContentionResendSecs int    `yaml:"contention_resend_seconds"`
		} `yaml:"nvenc"`
	}
	cfg.Mod.FloorBps = 500_000
	cfg.Mod.CeilingBps = 12_000_000
	cfg.Mod.LoopIntervalMs = 1000
	cfg.Mod.FirstFrameBudgetMs = 6500
	cfg.Mod.LagBudgetMs = 500
	cfg.Mod.ContentionResendSecs = 10

	app.LoadConfig(&cfg)

	log = app.GetLogger("nvenc")

	SetContentionOptions(ContentionOptions{
		URL:              cfg.Mod.ContentionURL,
		FirstFrameBudget: time.Duration(cfg.Mod.FirstFrameBudgetMs) * time.Millisecond,
		LagBudget:        time.Duration(cfg.Mod.LagBudgetMs) * time.Millisecond,
		ResendInterval:   time.Duration(cfg.Mod.ContentionResendSecs) * time.Second,
	}, log)

	SetDefaultLoopOptions(&LoopOptions{
		FloorBps:   cfg.Mod.FloorBps,
		CeilingBps: cfg.Mod.CeilingBps,
		Interval:   time.Duration(cfg.Mod.LoopIntervalMs) * time.Millisecond,
	})

	streams.HandleFunc("nvenc", nvencHandle)
}

var log zerolog.Logger

// nvencHandle implements streams.Handler. See url.go's parseNvencURL doc
// comment for the "nvenc:{rtsp-url}#key=value..." URL shape.
func nvencHandle(rawURL string) (core.Producer, error) {
	parsed, err := parseNvencURL(rawURL)
	if err != nil {
		return nil, err
	}

	codec := CodecHEVCNVENC
	if parsed.Codec == pkgnvenc.CodecH264 {
		codec = CodecH264NVENC
	}

	// Started before Open, not after: under GPU contention Open and the
	// first-AU probe below are exactly what runs slow (contention.go).
	watch := watchEncoder()

	m, err := Open(OpenOptions{
		SourceURL:       parsed.SourceURL,
		StartBitrateBps: parsed.StartBps,
		FPS:             parsed.FPS,
		GOP:             parsed.GOP,
		Codec:           codec,
		RateControl:     RateControl(parsed.RateControl),
		OutWidth:        parsed.OutWidth,
		OutHeight:       parsed.OutHeight,
	})
	if err != nil {
		watch.Closed()
		return nil, err
	}

	stop := make(chan struct{})
	src := &mediaAUSource{m: m, codec: parsed.Codec, stop: stop, watch: watch}

	prod, err := pkgnvenc.Open(src)
	if err != nil {
		m.Close()
		watch.Closed()
		return nil, err
	}
	// Only settable once prod exists -- see mediaAUSource's owner field
	// doc comment for why this can't be passed in at construction.
	src.owner = prod

	// See internal/nvenc/loop.go's RecordOpen/lazyLookup doc comments for
	// why this is the ONLY hook available to attach a control loop to
	// this producer: streams.Handler (internal/streams/handlers.go) never
	// receives the *streams.Stream this producer is being dialed for, so
	// nothing in this function can call Register(stream, loop) itself.
	RecordOpen(prod, parsed.StartBps, time.Now(), stop)

	log.Debug().
		Str("source", parsed.SourceURL).
		Str("codec", parsed.Codec).
		Int("bitrate", parsed.StartBps).
		Msg("[nvenc] opened encoder")

	return prod, nil
}
