//go:build cgo && nvenc

// The build constraint above is NOT in camd's original copy of this file
// (apps/camd/internal/media/media.c) and is the ONE deliberate difference
// between them -- media_drift_test.go knows about it and compares the rest.
//
// Why it is needed: Go applies build constraints to .c files as well as .go
// files, and without one this .c sits in a package that internal/webrtc
// imports unconditionally. In the DEFAULT build on any machine that has a C
// compiler (CGO_ENABLED=1, no -tags nvenc) media_cgo.go is excluded by the
// nvenc tag, so nothing in the package does `import "C"` -- and Go then
// rejects the package outright: "C source files not allowed when not using
// cgo or SWIG: media.c". That breaks `go build ./...` for everyone building
// normally, which is how this was missed: this repo's Windows dev machine
// defaults to CGO_ENABLED=0 (where Go ignores .c files entirely) and every
// deliberate nvenc build passes -tags nvenc (where the .c is legal). The
// broken configuration is precisely the one nobody was building.

#define _GNU_SOURCE
/*
 * camd media producer implementation. See media.h for the ABI contract and
 * the three deliberate deviations from the ported source
 * (agriculture's embed/orangepi/webrtc/ffstreamer/media.c). This file keeps
 * that source's control-plane shape (state_mu/io_mu split, media_set_error's
 * fatal-status latch, the lazy encoder-open-on-first-frame pattern, the
 * nested avcodec_receive_packet/avcodec_receive_frame/av_read_frame pull
 * loop) but every libav call in the actual decode/encode path is new code
 * for RTSP+NVDEC+scale_cuda+NVENC, not a mechanical port -- ffstreamer never
 * touched a network demuxer, a CUDA hw_frames_ctx, or a filter graph.
 *
 * Real decisions made while writing this, kept here so nobody re-derives
 * them from scratch or silently regresses one:
 *
 *   1. NVENC's rate-control AVOption is named "rc", not "rc_mode" (the name
 *      ffstreamer's RKMPP port uses) -- confirmed by reading
 *      libavcodec/nvenc_h264.c and nvenc_hevc.c's own `options[]` tables
 *      directly (each file has its own copy, unit "rc", AV_OPT_TYPE_CONST
 *      values "vbr"/"cbr", both lowercase). AMD's amfenc_*.c files also
 *      define a option named "rc" but with a completely different value set
 *      (cqp/vbr_peak/qvbr/hqcbr/...) for a different encoder family --
 *      grepped those first and had to explicitly rule them out before
 *      trusting nvenc_h264.c/nvenc_hevc.c's table instead.
 *
 *   2. media_open_with_options() pre-allocates the AVFormatContext via
 *      avformat_alloc_context() and sets interrupt_callback BEFORE calling
 *      avformat_open_input(), with a fixed connect-phase deadline
 *      (MEDIA_OPEN_TIMEOUT_US below). This is not in the ported source (V4L2
 *      opens never hang on a remote peer); it exists because this same
 *      session already hit a real indefinite-hang failure mode against a
 *      different remote endpoint (a stalled `git clone`/`git fetch` against
 *      GitHub from .88, confirmed via `ps aux` showing near-zero CPU% for
 *      minutes) and an RTSP TCP connect to an unreachable/misbehaving
 *      go2rtc re-stream is the same class of risk -- fail this open call
 *      within a bounded time instead of hanging the caller forever. The
 *      deadline is cleared after avformat_find_stream_info() succeeds: the
 *      steady-state av_read_frame() wait for the next packet is normal
 *      blocking behaviour, not a hang, and bounding it is a separate
 *      concern (a runtime health/watchdog decision for whatever calls
 *      media_next_au() in a loop, not this file's job). This deadline's
 *      backing storage caused a real bug on camd's first-ever execution --
 *      see the "REAL BUG FOUND HERE" comment in media_open_with_options()
 *      right after avformat_find_stream_info() for the full account.
 *
 *   3. Every AU handed back by media_next_au() must have a real pts: unlike
 *      ffstreamer's media_next_au() (which maps AVERROR_NOPTS output-packet
 *      timestamps to 0), this file treats an encoder-produced AU with
 *      AV_NOPTS_VALUE as MEDIA_EENCODE. That is a real invariant violation
 *      here, not a benign gap: every frame handed to the encoder already
 *      has an explicit pts assigned by this file itself
 *      (media_encoder_pts(), see media_next_au() below) before
 *      avcodec_send_frame(), so the encoder should never emit a NOPTS packet
 *      from that input -- and turning "invariant broken" into a silent 0
 *      would hide the bug rather than surface it. The same reasoning does
 *      NOT apply to stats.last_input_pts_us (the raw incoming RTSP packets'
 *      timestamps are not under this file's control and genuinely can be
 *      missing); an unknown input pts there simply leaves the previous stats
 *      value alone instead of being coerced to 0.
 *
 *      That pts used to be a bare frame COUNTER (`media->next_pts++`) with
 *      the encoder time_base set to 1/fps, which quietly made the whole
 *      output timeline "frame index / configured fps" -- unrelated to when
 *      anything was actually captured. Measured on `.11` on 2026-09-10: a
 *      15 fps camera encoded with the default #fps=25 turned 25 seconds of
 *      wall clock into a 15.56 second timeline (ratio 0.62 ~= 15/25), so a
 *      live viewer's buffer grew without bound, and every dropped input
 *      frame silently shortened the timeline with nothing ever resyncing it.
 *      See media_encoder_pts() for what replaced it and why.
 *
 *   4. The buffersink at the end of the optional scale_cuda filter graph
 *      does not get an explicit AV_OPT pix_fmts restriction. scale_cuda's
 *      own output is always AV_PIX_FMT_CUDA (it does not do format
 *      conversion, only resize, per vf_scale_cuda.c), so there is nothing
 *      for a pix_fmts filter to reject; adding one would be dead code, not
 *      extra safety.
 */
#include "media.h"
#include "speedgrid.h"

#include <limits.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Windows target (Zig's bundled mingw-w64 headers do not ship pthread.h --
 * only the any-windows-any/pthread_*.h fragments meant to be included BY a
 * full winpthreads pthread.h, which is a separate mingw-w64 package Zig
 * does not bundle). Pulling that in from .88's system mingw-w64 install
 * would reintroduce exactly the "two ABI toolchains" problem PLAN_CAMERA.md
 * SS8 picked Zig to avoid. CRITICAL_SECTION is native Win32, always
 * available, no extra dependency -- use it instead of pthread_mutex_t. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <libavcodec/avcodec.h>
#include <libavfilter/avfilter.h>
#include <libavfilter/buffersink.h>
#include <libavfilter/buffersrc.h>
#include <libavformat/avformat.h>
#include <libavutil/avutil.h>
#include <libavutil/hwcontext.h>
#include <libavutil/opt.h>
#include <libavutil/pixdesc.h>
#include <libavutil/time.h>

/* The encoder's time_base denominator: 90 kHz, the RTP clock RFC 6184
 * (H.264) and RFC 7798 (H.265) both fix, and exactly what
 * pkg/nvenc.ptsToRTP converts an AU's pts into. Deliberately NOT 1/fps --
 * see media_encoder_pts() and decision #3 in this file's header. */
#define MEDIA_ENCODER_TIMEBASE_DEN 90000

/* 8s: generous for a LAN go2rtc re-stream's TCP connect + DESCRIBE/SETUP
 * round trip, short enough that an unreachable or misconfigured source
 * fails media_open_with_options() instead of hanging its caller
 * indefinitely -- see decision #2 in the file header comment above. */
#define MEDIA_OPEN_TIMEOUT_US (8 * 1000 * 1000)

struct Media {
    AVFormatContext *input;
    AVBufferRef *hw_device_ctx;
    AVCodecContext *decoder;
    AVCodecContext *encoder; /* lazy: source/filtered frame format is authoritative */
    const AVCodec *encoder_definition;
    enum AVPixelFormat hw_pix_fmt; /* read by media_get_hw_format() via decoder->opaque */

    AVFilterGraph *filter_graph;      /* NULL unless out_width/out_height > 0 */
    AVFilterContext *buffersrc_ctx;
    AVFilterContext *buffersink_ctx;

    AVPacket *input_packet;
    AVPacket *output_packet;
    AVFrame *decoded_frame;
    AVFrame *filtered_frame; /* only populated when filter_graph != NULL */

    int video_stream;
    /* Packet mode (no source_url): the caller feeds HEVC packets with pts in
     * 1/90000 through media_send_packet(); there is no demuxer. */
    int packet_mode;
    int enc_flushed;
    int64_t drop_before_pts; /* decode but do not encode frames earlier than this */
    AVRational source_tb;
    int fps;
    int gop;
    int out_width;
    int out_height;
    /* N-times playback (speed > 1): frames are selected on the output fps
     * grid by speedgrid.h before scaling/encoding, and speed_out_us is the
     * selected frame's output pts, consumed by media_encoder_pts(). */
    int speed;
    SpeedGrid speed_grid;
    int64_t speed_out_us;
    /* last_encoder_pts / has_last_encoder_pts: the previous frame's encoder
     * pts, in encoder time_base units. Two jobs, see media_encoder_pts():
     * enforcing the strictly-increasing pts NVENC requires (a live RTSP
     * source's timestamps are not guaranteed monotonic, and ONE
     * non-monotonic pts makes avcodec_send_frame fail for the rest of the
     * session), and supplying the nominal step for a frame that genuinely
     * arrives with AV_NOPTS_VALUE. */
    int64_t last_encoder_pts;
    int has_last_encoder_pts;
    int output_packet_live;
    int fatal_status;
    int encoder_started;
    int closing;
    _Atomic int abort_requested; /* set lock-free by media_request_stop() to interrupt av_read_frame() */
    int force_software_decode; /* debug/test only -- see media_open_with_options()'s
                                   MEDIA_DEBUG_DISABLE_HWACCEL comment. Never set by
                                   normal production callers; no public ABI surface. */
    int logged_pixfmt; /* guards the one-time "media: pixfmt:..." log line below --
                           see media_record_decoded_frame()'s comment for why this
                           reads the actual decoded AVFrame, not the requested config */
    int64_t open_deadline_us; /* see media_open_with_options()'s "REAL BUG FOUND HERE" comment --
                                  this must live as long as *media itself, not on the opener's stack */
    int64_t pending_bitrate_bps;
    int idr_requested;
    MediaCodec codec;
    char rate_control[8]; /* "VBR" | "CBR" */
    char last_error[256];
    MediaFormat format;
    MediaStats stats;
    CRITICAL_SECTION state_mu; /* control plane, telemetry and errors */
    CRITICAL_SECTION io_mu;    /* serializes the libav pull state and close */
};

static atomic_uint_fast64_t media_generation_counter = 1;
static INIT_ONCE media_network_init_ctl = INIT_ONCE_STATIC_INIT;

static BOOL CALLBACK media_network_init(PINIT_ONCE once, PVOID parameter, PVOID *context) {
    (void)once; (void)parameter; (void)context;
    avformat_network_init();
    return TRUE;
}

static const char *media_codec_name(MediaCodec codec) {
    return codec == MEDIA_CODEC_H264_NVENC ? "h264_nvenc" : "hevc_nvenc";
}

static int media_valid_rc_mode(const char *mode) {
    return mode && (!strcmp(mode, "CBR") || !strcmp(mode, "VBR"));
}

static void media_set_error(Media *media, int status, const char *operation, int av_error) {
    char av_text[AV_ERROR_MAX_STRING_SIZE] = "";
    if (!media) return;
    if (av_error < 0) av_strerror(av_error, av_text, sizeof(av_text));
    EnterCriticalSection(&media->state_mu);
    if (status < 0 && media->fatal_status == MEDIA_OK) media->fatal_status = status;
    snprintf(media->last_error, sizeof(media->last_error), "%s%s%s",
             operation ? operation : "media error",
             av_text[0] ? ": " : "", av_text);
    LeaveCriticalSection(&media->state_mu);
}

static int media_is_fatal(Media *media) {
    int status;
    EnterCriticalSection(&media->state_mu);
    status = media->fatal_status;
    LeaveCriticalSection(&media->state_mu);
    return status;
}

static int media_is_annexb_access_unit(const AVPacket *packet) {
    const uint8_t *data;
    if (!packet || packet->size < 4) return 0;
    data = packet->data;
    return (data[0] == 0 && data[1] == 0 && data[2] == 1) ||
           (data[0] == 0 && data[1] == 0 && data[2] == 0 && data[3] == 1);
}

static int media_open_interrupt_cb(void *opaque) {
    Media *media = (Media *)opaque;
    if (atomic_load(&media->abort_requested)) {
        return 1;
    }
    return av_gettime_relative() > media->open_deadline_us;
}

/* Fixed format-format callback: avcodec's AVCodecContext.get_format has no
 * per-call user-data parameter, so the owning Media is threaded through
 * ctx->opaque (set before avcodec_open2() below) rather than a global --
 * unlike doc/examples/hw_decode.c's single-stream `static hw_pix_fmt`, camd
 * can have more than one Media open at once (multiple cameras). */
static enum AVPixelFormat media_get_hw_format(AVCodecContext *ctx,
                                              const enum AVPixelFormat *pix_fmts) {
    const Media *media = ctx->opaque;
    const enum AVPixelFormat *p;
    for (p = pix_fmts; *p != AV_PIX_FMT_NONE; ++p) {
        if (*p == media->hw_pix_fmt) return *p;
    }
    fprintf(stderr, "media: decoder did not offer the CUDA hw pixel format\n");
    return AV_PIX_FMT_NONE;
}

static void media_record_decoded_frame(Media *media, const AVFrame *frame) {
    EnterCriticalSection(&media->state_mu);
    media->format.source_width = (uint32_t)frame->width;
    media->format.source_height = (uint32_t)frame->height;
    LeaveCriticalSection(&media->state_mu);
}

/* Built lazily, once, on the first decoded frame: like media_open_encoder()
 * below, the real geometry (and the CUDA hw_frames_ctx to hand the
 * buffersrc) is only known once a real frame exists, not at open time. Only
 * called when options->out_width/out_height were both positive, per
 * media.h's MediaOpenOptions contract. */
static int media_open_filter_graph(Media *media, const AVFrame *reference_frame) {
    const AVFilter *buffersrc = avfilter_get_by_name("buffer");
    const AVFilter *buffersink = avfilter_get_by_name("buffersink");
    const AVFilter *scale = avfilter_get_by_name("scale_cuda");
    AVFilterContext *scale_ctx = NULL;
    AVBufferSrcParameters *params = NULL;
    char scale_args[64];
    int av_result;

    if (!buffersrc || !buffersink || !scale) {
        media_set_error(media, MEDIA_EUNSUPPORTED, "find buffer/buffersink/scale_cuda filters", 0);
        return MEDIA_EUNSUPPORTED;
    }
    media->filter_graph = avfilter_graph_alloc();
    if (!media->filter_graph) {
        media_set_error(media, MEDIA_ENOMEM, "allocate filter graph", 0);
        return MEDIA_ENOMEM;
    }
    /* alloc, THEN set parameters, THEN init -- in that order, and NOT via
     * avfilter_graph_create_filter().
     *
     * This was a real, shipped bug, found on 2026-09-10 the first time this
     * function ever executed (see below for why that took so long).
     * avfilter_graph_create_filter() allocates AND initialises in one call,
     * and the `buffer` filter's init requires width/height/pix_fmt to be set
     * already -- so passing args=NULL there made init fail immediately with
     * "Unspecified pixel format" / AVERROR(EINVAL), long before the
     * av_buffersrc_parameters_set() call below could supply them. The
     * three-step sequence used here (avfilter_graph_alloc_filter ->
     * av_buffersrc_parameters_set -> avfilter_init_dict) is what FFmpeg's own
     * hardware examples do, and is the only form that can attach parameters
     * before init.
     *
     * Why this survived so long: media_next_au() only calls this function
     * when media->out_width > 0, i.e. only when SCALING is requested. camd's
     * production use and go2rtc's original `cam158_nvenc` stream both ran
     * with no #width/#height, so out_width was 0 and this whole function was
     * dead code in every configuration that had ever run. The first config
     * to ask for scaling (the three quality tiers, PLAN_ENCODER_REBUILD.MD
     * WP-C) was also the first to execute it. "It works in production" was
     * true and meant nothing about this path. */
    media->buffersrc_ctx = avfilter_graph_alloc_filter(media->filter_graph, buffersrc, "in");
    if (!media->buffersrc_ctx) {
        media_set_error(media, MEDIA_ENOMEM, "allocate buffer source filter", 0);
        return MEDIA_ENOMEM;
    }
    /* Geometry/format come from AVBufferSrcParameters, not a string args
     * blob, specifically so hw_frames_ctx (a pointer, unrepresentable as a
     * filter-graph string literal) can be attached -- confirmed by reading
     * vf_scale_cuda.c directly: it reads hw_frames_ctx off its input
     * AVFilterLink (inl->hw_frames_ctx), which is populated from exactly
     * this AVBufferSrcParameters field by the buffersrc filter. */
    params = av_buffersrc_parameters_alloc();
    if (!params) {
        media_set_error(media, MEDIA_ENOMEM, "allocate buffersrc parameters", 0);
        return MEDIA_ENOMEM;
    }
    params->format = reference_frame->format;
    params->width = reference_frame->width;
    params->height = reference_frame->height;
    params->sample_aspect_ratio = reference_frame->sample_aspect_ratio;
    params->time_base = media->source_tb;
    params->hw_frames_ctx = reference_frame->hw_frames_ctx;
    /* Colour metadata too, not just geometry. Omitting these leaves the
     * buffersrc initialised as "unknown", and the very first frame pushed
     * (range: tv, from this same camera) then counts as a property change,
     * which makes libavfilter log
     * "Changing video frame properties on the fly is not supported by all
     * filters" and reconfigure the entire graph one frame in. Observed on
     * `.11` on 2026-09-10 -- harmless-looking, but it is a full graph
     * teardown/rebuild on every stream start, and it is free to avoid since
     * the reference frame already carries both values. */
    params->color_space = reference_frame->colorspace;
    params->color_range = reference_frame->color_range;
    av_result = av_buffersrc_parameters_set(media->buffersrc_ctx, params);
    av_free(params);
    if (av_result < 0) {
        media_set_error(media, MEDIA_EDECODE, "set buffersrc parameters", av_result);
        return MEDIA_EDECODE;
    }
    av_result = avfilter_init_dict(media->buffersrc_ctx, NULL);
    if (av_result < 0) {
        media_set_error(media, MEDIA_EDECODE, "init buffer source filter", av_result);
        return MEDIA_EDECODE;
    }
    snprintf(scale_args, sizeof(scale_args), "w=%d:h=%d", media->out_width, media->out_height);
    av_result = avfilter_graph_create_filter(&scale_ctx, scale, "scale", scale_args,
                                             NULL, media->filter_graph);
    if (av_result < 0) {
        media_set_error(media, MEDIA_EDECODE, "create scale_cuda filter", av_result);
        return MEDIA_EDECODE;
    }
    av_result = avfilter_graph_create_filter(&media->buffersink_ctx, buffersink, "out",
                                             NULL, NULL, media->filter_graph);
    if (av_result < 0) {
        media_set_error(media, MEDIA_EDECODE, "create buffer sink filter", av_result);
        return MEDIA_EDECODE;
    }
    if ((av_result = avfilter_link(media->buffersrc_ctx, 0, scale_ctx, 0)) < 0 ||
        (av_result = avfilter_link(scale_ctx, 0, media->buffersink_ctx, 0)) < 0) {
        media_set_error(media, MEDIA_EDECODE, "link buffer -> scale_cuda -> buffersink", av_result);
        return MEDIA_EDECODE;
    }
    av_result = avfilter_graph_config(media->filter_graph, NULL);
    if (av_result < 0) {
        media_set_error(media, MEDIA_EDECODE, "configure scale_cuda filter graph", av_result);
        return MEDIA_EDECODE;
    }
    return MEDIA_OK;
}

static int media_open_encoder(Media *media, const AVFrame *frame) {
    int result;
    const char *rc_value;
    media->encoder = avcodec_alloc_context3(media->encoder_definition);
    if (!media->encoder) return MEDIA_ENOMEM;
    media->encoder->width = frame->width;
    media->encoder->height = frame->height;
    media->encoder->pix_fmt = frame->format;
    /* 90 kHz, NOT 1/fps. Two separate reasons, and the second one is a bug
     * this used to have (see media_encoder_pts):
     *   - 1/fps can only represent timestamps that land exactly on the
     *     nominal frame grid. A live camera's timestamps do not, so a
     *     1/fps time_base would round every real timestamp back onto the
     *     grid -- which is the very thing being fixed.
     *   - 90 kHz is the RTP clock for both H.264 (RFC 6184) and H.265
     *     (RFC 7798), and pkg/nvenc.ptsToRTP converts to exactly that, so
     *     using it here makes the conversion exact instead of two roundings.
     * framerate stays the configured #fps: that one IS a nominal hint, and
     * NVENC's rate control genuinely wants it. */
    media->encoder->time_base = (AVRational){1, MEDIA_ENCODER_TIMEBASE_DEN};
    media->encoder->framerate = (AVRational){media->fps, 1};
    media->encoder->gop_size = media->gop;
    media->encoder->max_b_frames = 0;
    EnterCriticalSection(&media->state_mu);
    media->encoder->bit_rate = media->pending_bitrate_bps;
    LeaveCriticalSection(&media->state_mu);
    if (!frame->hw_frames_ctx) {
        media_set_error(media, MEDIA_EENCODE, "require hw_frames_ctx on frame handed to NVENC", 0);
        return MEDIA_EENCODE;
    }
    media->encoder->hw_frames_ctx = av_buffer_ref(frame->hw_frames_ctx);
    /* See decision #1 in the file header comment: NVENC's option is named
     * "rc" (unit "rc", values "vbr"/"cbr"), not RKMPP's "rc_mode". */
    rc_value = !strcmp(media->rate_control, "CBR") ? "cbr" : "vbr";
    result = av_opt_set(media->encoder->priv_data, "rc", rc_value, 0);
    if (result < 0) {
        media_set_error(media, MEDIA_EENCODE, "set nvenc rc", result);
        return MEDIA_EENCODE;
    }
    /* Team-lead (2026-09-08), root-causing the §9.3 end-to-end p90 FAIL
     * that survived the IDRLimiter per-viewer-budget fix (control/idr.go)
     * untouched: NVENC's "forced-idr" AVOption defaults to 0. With it off,
     * the frame->pict_type = AV_PICTURE_TYPE_I that media_apply_controls()
     * sets on a requested keyframe (idr_requested) only asks NVENC for an
     * "I frame" in the loose sense -- NOT a real IDR: no SPS/PPS reinsertion,
     * no reference-frame-state reset. A mid-stream viewer's decoder cannot
     * start from that; it must wait for the encoder's own NEXT natural
     * GOP-boundary IDR instead, and every one of camd's own forced-keyframe
     * requests along the way is producing frames that look like a normal
     * keyframe to camd (real bytes, real "keyframe" RTP marker) but are
     * silently useless to a fresh viewer. This is a fourth instance of the
     * same "silent, not loud" failure class from earlier today, just one
     * layer deeper than any of the others (WHEP accepting a dead pipeline,
     * IDRLimiter's global gate, the missing debug-switch log). Setting
     * this to 1 makes camd's forced keyframes real IDRs. */
    result = av_opt_set(media->encoder->priv_data, "forced-idr", "1", 0);
    if (result < 0) {
        media_set_error(media, MEDIA_EENCODE, "set nvenc forced-idr", result);
        return MEDIA_EENCODE;
    }
    result = avcodec_open2(media->encoder, media->encoder_definition, NULL);
    if (result < 0) {
        media_set_error(media, MEDIA_EENCODE, "open nvenc encoder", result);
        return MEDIA_EENCODE;
    }
    EnterCriticalSection(&media->state_mu);
    media->encoder_started = 1;
    media->format.encoded_width = (uint32_t)media->encoder->width;
    media->format.encoded_height = (uint32_t)media->encoder->height;
    LeaveCriticalSection(&media->state_mu);
    fprintf(stderr, "media: encoder=%s %dx%d input_fmt=%s bitrate=%lld rc=%s\n",
            media_codec_name(media->codec), media->encoder->width, media->encoder->height,
            av_get_pix_fmt_name(media->encoder->pix_fmt),
            (long long)media->encoder->bit_rate, media->rate_control);
    return MEDIA_OK;
}

/* media_encoder_pts maps one decoded (or scaled) frame's OWN timestamp onto
 * the encoder's 90 kHz time base, and is the fix for the frame-counter
 * timeline described in decision #3 of this file's header.
 *
 * Where frame->pts comes from, on both paths, is the same clock:
 *   - no scaling: the frame comes straight from the decoder, whose
 *     pkt_timebase is set to the input stream's time_base
 *     (media_open_with_options), so frame->pts is in that time_base;
 *   - scaling: the frame comes from buffersink, and the buffersrc feeding
 *     it was configured with params->time_base = that same input stream
 *     time_base (media_open_filter_graph).
 * So there is exactly ONE source time_base to rescale from, not two.
 *
 * Monotonicity is enforced, not assumed. A live RTSP source can hand back
 * equal or briefly decreasing timestamps (reordering, a camera stepping its
 * clock), and NVENC rejects a non-increasing pts -- once, and then the
 * session is finished. Nudging by +1 tick (1/90000 s) keeps the stream alive
 * at a cost far below anything perceptible.
 *
 * A frame with no pts at all falls back to the nominal cadence, and ONLY
 * that frame does: the next frame that does carry a timestamp goes straight
 * back to real time. That is the whole difference from the old behaviour,
 * where every frame used the nominal cadence and the error accumulated
 * forever. */
static int64_t media_encoder_pts(Media *media, const AVFrame *frame) {
    const AVRational encoder_tb = (AVRational){1, MEDIA_ENCODER_TIMEBASE_DEN};
    AVRational source_tb = media->source_tb;
    int64_t nominal_step = media->fps > 0 ? MEDIA_ENCODER_TIMEBASE_DEN / media->fps : 0;
    int64_t pts;

    if (nominal_step <= 0) nominal_step = 1;

    if (media->speed > 1) {
        /* Already divided by N by speedgrid_select(). */
        pts = av_rescale_q(media->speed_out_us, AV_TIME_BASE_Q, encoder_tb);
    } else if (frame->pts != AV_NOPTS_VALUE) {
        pts = av_rescale_q(frame->pts, source_tb, encoder_tb);
    } else if (media->has_last_encoder_pts) {
        pts = media->last_encoder_pts + nominal_step;
    } else {
        pts = 0;
    }

    if (media->has_last_encoder_pts && pts <= media->last_encoder_pts)
        pts = media->last_encoder_pts + 1;

    media->last_encoder_pts = pts;
    media->has_last_encoder_pts = 1;
    return pts;
}

static void media_apply_controls(Media *media, AVFrame *frame) {
    EnterCriticalSection(&media->state_mu);
    if (media->pending_bitrate_bps > 0 &&
        media->pending_bitrate_bps != media->encoder->bit_rate)
        media->encoder->bit_rate = media->pending_bitrate_bps;
    if (media->idr_requested) {
        frame->pict_type = AV_PICTURE_TYPE_I;
        media->idr_requested = 0;
    } else {
        frame->pict_type = AV_PICTURE_TYPE_NONE;
    }
    LeaveCriticalSection(&media->state_mu);
}

static void media_release_libav(Media *media) {
    if (media->filtered_frame) av_frame_free(&media->filtered_frame);
    if (media->decoded_frame) av_frame_free(&media->decoded_frame);
    if (media->input_packet) av_packet_free(&media->input_packet);
    if (media->output_packet) av_packet_free(&media->output_packet);
    /* Frees buffersrc_ctx/buffersink_ctx along with the graph -- they are
     * owned by it, not separately released. */
    if (media->filter_graph) avfilter_graph_free(&media->filter_graph);
    if (media->encoder) avcodec_free_context(&media->encoder);
    if (media->decoder) avcodec_free_context(&media->decoder);
    if (media->input) avformat_close_input(&media->input);
    if (media->hw_device_ctx) av_buffer_unref(&media->hw_device_ctx);
}

Media *media_open_with_options(const MediaOpenOptions *options) {
    const AVCodec *decoder_definition = NULL;
    AVDictionary *input_options = NULL;
    Media *media = NULL;
    char timeout_value[16];
    int av_result;
    int hw_pix_fmt_found = 0;

    if (!options ||
        ((!options->source_url || !*options->source_url) && (!options->extradata || options->extradata_size <= 0)) ||
        options->fps <= 0 || options->gop <= 0 || options->start_bitrate_bps <= 0 ||
        (options->codec != MEDIA_CODEC_H264_NVENC && options->codec != MEDIA_CODEC_HEVC_NVENC) ||
        (options->rate_control && !media_valid_rc_mode(options->rate_control)) ||
        options->out_width < 0 || options->out_height < 0 ||
        ((options->out_width > 0) != (options->out_height > 0)) ||
        (options->speed != 0 && options->speed != 1 && options->speed != 2 &&
         options->speed != 4 && options->speed != 10 && options->speed != 100)) {
        fprintf(stderr, "media: require rtsp source_url, positive fps/gop/bitrate, H264/HEVC "
                        "NVENC, VBR/CBR rate_control, out_width/out_height both zero or both "
                        "positive\n");
        return NULL;
    }
    InitOnceExecuteOnce(&media_network_init_ctl, media_network_init, NULL, NULL);

    media = calloc(1, sizeof(*media));
    if (!media) return NULL;
    atomic_init(&media->abort_requested, 0);
    /* InitializeCriticalSection is void -- unlike pthread_mutex_init it has
     * no documented failure return on the versions of Windows this targets
     * (only InitializeCriticalSectionAndSpinCount can report ERROR_NO_SYSTEM_RESOURCES,
     * and only when a spin count is requested); nothing to check here. */
    InitializeCriticalSection(&media->state_mu);
    InitializeCriticalSection(&media->io_mu);
    /* DEBUG/TEST ONLY, not a real feature: forces the decoder open path to
     * skip CUDA hwaccel entirely and fall back to whatever software decoder
     * libavcodec picks by default. Exists solely to produce the negative
     * control for the "media: pixfmt:%s" log line below (PLAN_CAMERA.md
     * §9.3's C-layer gate needs BOTH a run that logs a real hw pixel format
     * AND a run that logs something else, e.g. yuv420p/nv12, to prove that
     * log line reflects the actual decoded frame rather than an
     * always-"cuda" self-certifying constant). Not exposed via
     * MediaOpenOptions -- a real production caller has no reason to ever
     * want software decode, and adding it to the public ABI would invite
     * someone to "helpfully" wire it up as a real fallback path later,
     * which is exactly the silent-degradation failure mode §2.8 already
     * warns about for -hwaccel cuda. getenv(), not a flag, keeps it out of
     * reach of normal callers entirely. */
    media->force_software_decode = getenv("MEDIA_DEBUG_DISABLE_HWACCEL") != NULL;
    if (media->force_software_decode) {
        /* Team-lead caution (2026-09-08): this is a hidden switch on a
         * binary that gets deployed to .11. If it's ever set by accident
         * there, the symptom is "NVENC rejects everything" with no other
         * clue -- nobody debugging that would think to suspect an env var.
         * A doc comment is not enough; this must be impossible to miss in
         * the log of any run it affects. */
        fprintf(stderr, "media: *** MEDIA_DEBUG_DISABLE_HWACCEL is set -- CUDA hwaccel is "
                        "FORCED OFF, this Media will run software decode only and NVENC "
                        "encode WILL fail. This is a debug/test-only switch, not a real "
                        "production fallback path -- if you did not set this on purpose, "
                        "unset it. ***\n");
    }
    media->video_stream = -1;
    media->packet_mode = !options->source_url || !*options->source_url;
    media->drop_before_pts = options->drop_before_pts;
    media->fps = options->fps;
    media->gop = options->gop;
    media->codec = options->codec;
    media->out_width = options->out_width;
    media->out_height = options->out_height;
    media->speed = options->speed > 1 ? options->speed : 1;
    if (media->speed > 1) speedgrid_init(&media->speed_grid, media->speed, media->fps);
    media->pending_bitrate_bps = options->start_bitrate_bps;
    snprintf(media->rate_control, sizeof(media->rate_control), "%s",
             options->rate_control ? options->rate_control : "VBR");
    media->format.generation = atomic_fetch_add_explicit(
        &media_generation_counter, 1, memory_order_relaxed);
    media->format.codec = options->codec;
    snprintf(media->format.decoder_name, sizeof(media->format.decoder_name), "%s",
             options->codec == MEDIA_CODEC_H264_NVENC ? "h264_nvdec" : "hevc_nvdec");
    snprintf(media->format.encoder_name, sizeof(media->format.encoder_name), "%s",
             media_codec_name(options->codec));

    if (!media->packet_mode) {
    media->input = avformat_alloc_context();
    if (!media->input) { media_set_error(media, MEDIA_ENOMEM, "allocate AVFormatContext", 0); goto fail; }
    media->open_deadline_us = av_gettime_relative() + MEDIA_OPEN_TIMEOUT_US;
    media->input->interrupt_callback.callback = media_open_interrupt_cb;
    media->input->interrupt_callback.opaque = media;
    av_dict_set(&input_options, "rtsp_transport", "tcp", 0);
    av_dict_set(&input_options, "allowed_media_types", "video", 0);
    av_dict_set(&input_options, "analyzeduration", "500000", 0);
    av_dict_set(&input_options, "probesize", "524288", 0);
    snprintf(timeout_value, sizeof(timeout_value), "%d", MEDIA_OPEN_TIMEOUT_US);
    av_dict_set(&input_options, "timeout", timeout_value, 0); /* microseconds -- rtsp.c's own "timeout" AVOption */
    av_result = avformat_open_input(&media->input, options->source_url, NULL, &input_options);
    av_dict_free(&input_options);
    if (av_result < 0) { media_set_error(media, MEDIA_EOPEN, "open RTSP source", av_result); goto fail; }
    media->input->max_analyze_duration = 500000;
    media->input->probesize = 524288;
    av_result = avformat_find_stream_info(media->input, NULL);
    if (av_result < 0) { media_set_error(media, MEDIA_EOPEN, "read RTSP stream info", av_result); goto fail; }
    /* Connect-phase deadline only -- see decision #2 in the file header.
     *
     * REAL BUG FOUND HERE ON FIRST-EVER EXECUTION (2026-09-08, camd.exe's
     * first real run against go2rtc on .11): this used to null out
     * media->input->interrupt_callback itself, on the assumption that doing
     * so would stop the deadline from firing during the steady-state
     * av_read_frame() loop in media_next_au(). It does not --
     * avformat_open_input()'s connect phase already copies
     * interrupt_callback (callback+opaque, by value) into every RTSP
     * transport URLContext it opens (the TCP control socket and any
     * RTP/RTCP sockets); those copies live for the demuxer's whole session,
     * not just the connect phase, and steady-state av_read_frame() consults
     * THOSE copies, not AVFormatContext.interrupt_callback. Nulling the
     * top-level struct's own copy did nothing to them.
     *
     * Worse, opaque used to point at a variable local to this function's
     * stack frame. Once media_open_with_options() returned, that address
     * was dangling; the next av_read_frame() (in pumpAccessUnits's
     * goroutine, well after this function's stack frame was gone) read back
     * whatever now occupied that slot, which read as a deadline already in
     * the past essentially every time -- so media_open_interrupt_cb()
     * returned true immediately and every read failed with AVERROR_EXIT.
     * Confirmed exactly that: "Failed reading RTSP data: Immediate exit
     * requested", within ~1s of camd printing its own "listening" line.
     *
     * Fix: open_deadline_us now lives in *media (heap-allocated, same
     * lifetime as the URLContexts' already-taken copies of its address), and
     * "disabling" the deadline means moving the VALUE to INT64_MAX so every
     * already-registered copy of the callback permanently evaluates false --
     * there is no API to reach into those URLContexts directly, so the fix
     * has to work by mutating what they already point at, not by replacing
     * the pointer. */
    media->open_deadline_us = INT64_MAX;

    for (unsigned index = 0; index < media->input->nb_streams; ++index) {
        if (media->input->streams[index]->codecpar->codec_type == AVMEDIA_TYPE_VIDEO) {
            media->video_stream = (int)index;
            break;
        }
    }
    if (media->video_stream < 0) {
        media_set_error(media, MEDIA_EOPEN, "find a video stream in RTSP source", 0);
        goto fail;
    }
    {
        enum AVCodecID codec_id = media->input->streams[media->video_stream]->codecpar->codec_id;
        if (codec_id != AV_CODEC_ID_H264 && codec_id != AV_CODEC_ID_HEVC) {
            media_set_error(media, MEDIA_EUNSUPPORTED, "require H264 or HEVC RTSP video", 0);
            goto fail;
        }
        decoder_definition = avcodec_find_decoder(codec_id);
    }
    media->source_tb = media->input->streams[media->video_stream]->time_base;
    } else {
        media->source_tb = (AVRational){1, MEDIA_ENCODER_TIMEBASE_DEN};
        decoder_definition = avcodec_find_decoder(AV_CODEC_ID_HEVC);
    }
    if (!decoder_definition) {
        media_set_error(media, MEDIA_EUNSUPPORTED, "find H264/HEVC decoder", 0);
        goto fail;
    }
    /* Standard (non-"_cuvid"-suffixed) decoder + hw_device_ctx + get_format
     * picking AV_PIX_FMT_CUDA: "generic hwaccel" NVDEC, matching FFmpeg
     * CLI's `-hwaccel cuda -hwaccel_output_format cuda`. Confirmed against
     * doc/examples/hw_decode.c (installed into the camd-variant prefix by
     * `make install`) rather than assumed. Skipped entirely under
     * force_software_decode (debug/test only, see its own comment above) --
     * that leaves get_format unset, so avcodec_open2 below picks whatever
     * software output format the decoder defaults to (yuv420p for a Main
     * profile H.264 stream), which is exactly the negative control the
     * pixfmt log line's evidence needs. */
    if (!media->force_software_decode) {
        for (int i = 0;; ++i) {
            const AVCodecHWConfig *config = avcodec_get_hw_config(decoder_definition, i);
            if (!config) break;
            if ((config->methods & AV_CODEC_HW_CONFIG_METHOD_HW_DEVICE_CTX) &&
                config->device_type == AV_HWDEVICE_TYPE_CUDA) {
                media->hw_pix_fmt = config->pix_fmt;
                hw_pix_fmt_found = 1;
                break;
            }
        }
        if (!hw_pix_fmt_found) {
            media_set_error(media, MEDIA_EUNSUPPORTED, "decoder has no CUDA NVDEC hwaccel config", 0);
            goto fail;
        }
        av_result = av_hwdevice_ctx_create(&media->hw_device_ctx, AV_HWDEVICE_TYPE_CUDA, NULL, NULL, 0);
        if (av_result < 0) {
            media_set_error(media, MEDIA_EOPEN, "create CUDA hw device", av_result);
            goto fail;
        }
    }
    media->decoder = avcodec_alloc_context3(decoder_definition);
    if (!media->decoder) { media_set_error(media, MEDIA_ENOMEM, "allocate decoder context", 0); goto fail; }
    if (media->packet_mode) {
        media->decoder->extradata = av_mallocz((size_t)options->extradata_size + AV_INPUT_BUFFER_PADDING_SIZE);
        if (!media->decoder->extradata) { media_set_error(media, MEDIA_ENOMEM, "allocate extradata", 0); goto fail; }
        memcpy(media->decoder->extradata, options->extradata, (size_t)options->extradata_size);
        media->decoder->extradata_size = options->extradata_size;
        av_result = 0;
    } else {
        av_result = avcodec_parameters_to_context(media->decoder,
                                                  media->input->streams[media->video_stream]->codecpar);
    }
    if (av_result < 0) { media_set_error(media, MEDIA_EDECODE, "copy RTSP codec parameters", av_result); goto fail; }
    media->decoder->pkt_timebase = media->source_tb;
    media->decoder->opaque = media;
    if (!media->force_software_decode) {
        media->decoder->get_format = media_get_hw_format;
        media->decoder->hw_device_ctx = av_buffer_ref(media->hw_device_ctx);
    }
    av_result = avcodec_open2(media->decoder, decoder_definition, NULL);
    if (av_result < 0) { media_set_error(media, MEDIA_EDECODE, "open NVDEC decoder", av_result); goto fail; }

    media->encoder_definition = avcodec_find_encoder_by_name(media_codec_name(options->codec));
    if (!media->encoder_definition) {
        media_set_error(media, MEDIA_EUNSUPPORTED, "find NVENC encoder", 0);
        goto fail;
    }
    media->input_packet = av_packet_alloc();
    media->output_packet = av_packet_alloc();
    media->decoded_frame = av_frame_alloc();
    media->filtered_frame = av_frame_alloc();
    if (!media->input_packet || !media->output_packet || !media->decoded_frame || !media->filtered_frame) {
        media_set_error(media, MEDIA_ENOMEM, "allocate libav packet/frame", 0);
        goto fail;
    }
    /* format.source_width/height stay 0 until a real decoded frame reports
     * them (media_record_decoded_frame(), below) -- never guessed from
     * codecpar here, same "don't present inference as measurement" rule
     * this whole project follows for energy data. */
    return media;

fail:
    media_release_libav(media);
    DeleteCriticalSection(&media->io_mu);
    DeleteCriticalSection(&media->state_mu);
    free(media);
    return NULL;
}

int media_next_au(Media *media, MediaAccessUnit *out) {
    int av_result;
    if (!media || !out) return MEDIA_EINVAL;
    memset(out, 0, sizeof(*out));
    EnterCriticalSection(&media->io_mu);
    if (media->closing || atomic_load(&media->abort_requested)) { LeaveCriticalSection(&media->io_mu); return MEDIA_ESTATE; }
    av_result = media_is_fatal(media);
    if (av_result) { LeaveCriticalSection(&media->io_mu); return av_result; }
    if (media->output_packet_live) { av_packet_unref(media->output_packet); media->output_packet_live = 0; }

    for (int guard = 0; guard < 600; ++guard) {
        if (media->encoder) {
            av_result = avcodec_receive_packet(media->encoder, media->output_packet);
            if (av_result == 0) {
                int64_t pts_us;
                if (!media_is_annexb_access_unit(media->output_packet)) {
                    media_set_error(media, MEDIA_EENCODE, "validate Annex-B encoded AU", 0);
                    LeaveCriticalSection(&media->io_mu);
                    return MEDIA_EENCODE;
                }
                if (media->output_packet->size > INT_MAX) {
                    media_set_error(media, MEDIA_EENCODE, "encoded AU exceeds C ABI size", 0);
                    LeaveCriticalSection(&media->io_mu);
                    return MEDIA_EENCODE;
                }
                if (media->output_packet->pts == AV_NOPTS_VALUE) {
                    /* See decision #3 in the file header: this file always
                     * assigns an explicit pts before send_frame, so a NOPTS
                     * AU means our own invariant broke -- surface it, don't
                     * paper over it with 0. */
                    media_set_error(media, MEDIA_EENCODE, "encoder produced AU without pts", 0);
                    LeaveCriticalSection(&media->io_mu);
                    return MEDIA_EENCODE;
                }
                pts_us = av_rescale_q(media->output_packet->pts, media->encoder->time_base, AV_TIME_BASE_Q);
                media->output_packet_live = 1;
                out->data = media->output_packet->data;
                out->size = (size_t)media->output_packet->size;
                out->pts_us = pts_us;
                if (media->output_packet->duration > 0) {
                    int64_t duration_us = av_rescale_q(media->output_packet->duration,
                                                       media->encoder->time_base, AV_TIME_BASE_Q);
                    out->duration_us = duration_us > 0 && duration_us <= UINT32_MAX
                                           ? (uint32_t)duration_us : 0;
                }
                /* Nominal cadence fallback (1/fps), not a measured duration
                 * -- the encoder simply didn't report one for this AU. */
                if (!out->duration_us) out->duration_us = (uint32_t)(1000000 / media->fps);
                out->flags = (media->output_packet->flags & AV_PKT_FLAG_KEY) ? MEDIA_AU_KEYFRAME : 0;
                EnterCriticalSection(&media->state_mu);
                ++media->stats.encoded_access_units;
                media->stats.encoded_access_unit_bytes += out->size;
                media->stats.last_au_pts_us = (uint64_t)pts_us;
                LeaveCriticalSection(&media->state_mu);
                LeaveCriticalSection(&media->io_mu);
                return (int)out->size;
            }
            if (av_result == AVERROR_EOF) {
                media_set_error(media, MEDIA_EOF, "NVENC encoder EOF", av_result);
                LeaveCriticalSection(&media->io_mu);
                return MEDIA_EOF;
            }
            if (av_result != AVERROR(EAGAIN)) {
                media_set_error(media, MEDIA_EENCODE, "receive encoded AU", av_result);
                LeaveCriticalSection(&media->io_mu);
                return MEDIA_EENCODE;
            }
        }

        av_result = avcodec_receive_frame(media->decoder, media->decoded_frame);
        if (av_result == 0) {
            AVFrame *frame_for_encoder = media->decoded_frame;
            media_record_decoded_frame(media, media->decoded_frame);
            EnterCriticalSection(&media->state_mu);
            ++media->stats.decoded_frames;
            LeaveCriticalSection(&media->state_mu);

            /* PLAN_CAMERA.md §2.8/§9.3's C-layer gate: `-hwaccel cuda`
             * failing is silent (no error, just a slower software frame),
             * so the only real evidence hardware decode engaged is the
             * ACTUAL decoded frame's pixel format -- not the fact that CUDA
             * was requested in this file's own config. This reads
             * decoded_frame->format straight off the just-received AVFrame,
             * every time this function is exercised, and is exactly as
             * capable of logging "yuv420p"/"nv12" (real software decode,
             * see force_software_decode above) as "cuda" -- it is not
             * hardcoded to either. Logged once per Media, not every frame,
             * to avoid spamming a long-running stream's log. */
            if (!media->logged_pixfmt) {
                media->logged_pixfmt = 1;
                fprintf(stderr, "media: pixfmt:%s\n", av_get_pix_fmt_name(media->decoded_frame->format));
            }

            if (media->packet_mode && media->decoded_frame->pts != AV_NOPTS_VALUE && media->decoded_frame->pts < media->drop_before_pts) {
                av_frame_unref(media->decoded_frame);
                continue;
            }

            if (media->speed > 1) {
                /* Skip before scaling/encoding: the skipped frames still had
                 * to be decoded (every non-key frame is a reference frame),
                 * but they cost no scale_cuda and no NVENC. */
                int has_pts = media->decoded_frame->pts != AV_NOPTS_VALUE;
                int64_t pts_us = has_pts
                    ? av_rescale_q(media->decoded_frame->pts,
                                   media->source_tb, AV_TIME_BASE_Q)
                    : 0;
                if (media->packet_mode && media->speed == 100 && has_pts) {
                    /* The packet caller already kept only random-access pictures.
                     * Retain every one, including short clips, on a variable-rate
                     * timeline instead of dropping whole visits on the fps grid. */
                    if (!media->speed_grid.started) {
                        media->speed_grid.started = 1;
                        media->speed_grid.first_us = pts_us;
                    }
                    media->speed_out_us = (pts_us - media->speed_grid.first_us) / 100;
                } else if (!speedgrid_select(&media->speed_grid, pts_us, has_pts, &media->speed_out_us)) {
                    av_frame_unref(media->decoded_frame);
                    continue;
                }
            }

            if (media->out_width > 0) {
                if (!media->filter_graph &&
                    media_open_filter_graph(media, media->decoded_frame) != MEDIA_OK) {
                    av_frame_unref(media->decoded_frame);
                    LeaveCriticalSection(&media->io_mu);
                    return MEDIA_EDECODE;
                }
                /* av_buffersrc_add_frame() takes ownership and resets
                 * decoded_frame on success; on failure it leaves it
                 * untouched, so the unref below is only needed there. */
                av_result = av_buffersrc_add_frame(media->buffersrc_ctx, media->decoded_frame);
                if (av_result < 0) {
                    media_set_error(media, MEDIA_EDECODE, "push decoded frame into scale_cuda", av_result);
                    av_frame_unref(media->decoded_frame);
                    LeaveCriticalSection(&media->io_mu);
                    return MEDIA_EDECODE;
                }
                av_result = av_buffersink_get_frame(media->buffersink_ctx, media->filtered_frame);
                if (av_result == AVERROR(EAGAIN)) continue; /* scale_cuda wants another input frame first */
                if (av_result == AVERROR_EOF) {
                    media_set_error(media, MEDIA_EOF, "scale_cuda filter EOF", av_result);
                    LeaveCriticalSection(&media->io_mu);
                    return MEDIA_EOF;
                }
                if (av_result < 0) {
                    media_set_error(media, MEDIA_EDECODE, "pull scaled frame from scale_cuda", av_result);
                    LeaveCriticalSection(&media->io_mu);
                    return MEDIA_EDECODE;
                }
                frame_for_encoder = media->filtered_frame;
            }

            if (!media->encoder && media_open_encoder(media, frame_for_encoder) != MEDIA_OK) {
                if (frame_for_encoder == media->filtered_frame) av_frame_unref(media->filtered_frame);
                av_frame_unref(media->decoded_frame);
                LeaveCriticalSection(&media->io_mu);
                return MEDIA_EENCODE;
            }
            media_apply_controls(media, frame_for_encoder);
            frame_for_encoder->pts = media_encoder_pts(media, frame_for_encoder);
            av_result = avcodec_send_frame(media->encoder, frame_for_encoder);
            if (frame_for_encoder == media->filtered_frame) av_frame_unref(media->filtered_frame);
            av_frame_unref(media->decoded_frame); /* no-op if already reset by av_buffersrc_add_frame above */
            if (av_result < 0) {
                media_set_error(media, MEDIA_EENCODE, "send frame to NVENC encoder", av_result);
                LeaveCriticalSection(&media->io_mu);
                return MEDIA_EENCODE;
            }
            continue;
        }
        if (av_result == AVERROR_EOF && media->packet_mode) {
            if (!media->encoder) {
                media_set_error(media, MEDIA_EOF, "no frames decoded", 0);
                LeaveCriticalSection(&media->io_mu);
                return MEDIA_EOF;
            }
            if (!media->enc_flushed) {
                media->enc_flushed = 1;
                av_result = avcodec_send_frame(media->encoder, NULL);
                if (av_result < 0) {
                    media_set_error(media, MEDIA_EENCODE, "flush NVENC encoder", av_result);
                    LeaveCriticalSection(&media->io_mu);
                    return MEDIA_EENCODE;
                }
            }
            continue;
        }
        if (av_result != AVERROR(EAGAIN)) {
            media_set_error(media, MEDIA_EDECODE, "receive NVDEC frame", av_result);
            LeaveCriticalSection(&media->io_mu);
            return MEDIA_EDECODE;
        }

        if (media->packet_mode) { /* decoder wants more input */
            LeaveCriticalSection(&media->io_mu);
            return MEDIA_AGAIN;
        }
        if (atomic_load(&media->abort_requested)) {
            LeaveCriticalSection(&media->io_mu);
            return MEDIA_ESTATE;
        }
        av_result = av_read_frame(media->input, media->input_packet);
        if (av_result < 0) {
            int status = av_result == AVERROR_EOF ? MEDIA_EOF : MEDIA_EIO;
            media_set_error(media, status, "read RTSP packet", av_result);
            LeaveCriticalSection(&media->io_mu);
            return status;
        }
        if (media->input_packet->stream_index != media->video_stream) {
            av_packet_unref(media->input_packet);
            continue;
        }
        EnterCriticalSection(&media->state_mu);
        ++media->stats.input_packets;
        media->stats.input_packet_bytes += (uint64_t)media->input_packet->size;
        /* Unknown input pts leaves the previous stats value alone -- never
         * coerced to 0, see decision #3 in the file header. */
        if (media->input_packet->pts != AV_NOPTS_VALUE)
            media->stats.last_input_pts_us = (uint64_t)av_rescale_q(
                media->input_packet->pts, media->source_tb, AV_TIME_BASE_Q);
        LeaveCriticalSection(&media->state_mu);
        av_result = avcodec_send_packet(media->decoder, media->input_packet);
        av_packet_unref(media->input_packet);
        if (av_result == AVERROR(EAGAIN)) {
            EnterCriticalSection(&media->state_mu);
            ++media->stats.dropped_packets;
            LeaveCriticalSection(&media->state_mu);
            continue;
        }
        if (av_result < 0) {
            media_set_error(media, MEDIA_EDECODE, "send RTSP packet to NVDEC decoder", av_result);
            LeaveCriticalSection(&media->io_mu);
            return MEDIA_EDECODE;
        }
    }
    EnterCriticalSection(&media->state_mu);
    ++media->stats.dropped_packets;
    LeaveCriticalSection(&media->state_mu);
    LeaveCriticalSection(&media->io_mu);
    return MEDIA_AGAIN;
}

int media_send_packet(Media *media, const uint8_t *data, size_t size, int64_t pts, int keyframe) {
    AVPacket *packet;
    int av_result;
    if (!media || !data || !size || size > INT_MAX) return MEDIA_EINVAL;
    EnterCriticalSection(&media->io_mu);
    if (media->closing || !media->packet_mode) { LeaveCriticalSection(&media->io_mu); return MEDIA_ESTATE; }
    packet = av_packet_alloc();
    if (!packet || av_new_packet(packet, (int)size) < 0) {
        av_packet_free(&packet);
        LeaveCriticalSection(&media->io_mu);
        return MEDIA_ENOMEM;
    }
    memcpy(packet->data, data, size);
    packet->pts = packet->dts = pts;
    if (keyframe) packet->flags |= AV_PKT_FLAG_KEY;
    av_result = avcodec_send_packet(media->decoder, packet);
    av_packet_free(&packet);
    if (av_result == AVERROR(EAGAIN)) { /* decoder is full: take output with media_next_au(), then resend */
        EnterCriticalSection(&media->state_mu);
        ++media->stats.packet_full;
        LeaveCriticalSection(&media->state_mu);
        LeaveCriticalSection(&media->io_mu);
        return MEDIA_EFULL;
    }
    if (av_result < 0) media_set_error(media, MEDIA_EDECODE, "send packet to NVDEC decoder", av_result);
    LeaveCriticalSection(&media->io_mu);
    return av_result < 0 ? MEDIA_EDECODE : MEDIA_OK;
}

int media_send_eof(Media *media) {
    int av_result;
    if (!media) return MEDIA_EINVAL;
    EnterCriticalSection(&media->io_mu);
    if (media->closing || !media->packet_mode) { LeaveCriticalSection(&media->io_mu); return MEDIA_ESTATE; }
    av_result = avcodec_send_packet(media->decoder, NULL);
    LeaveCriticalSection(&media->io_mu);
    return av_result < 0 ? MEDIA_EDECODE : MEDIA_OK;
}

int media_set_bitrate(Media *media, int bitrate_bps) {
    if (!media || bitrate_bps <= 0) return MEDIA_EINVAL;
    EnterCriticalSection(&media->state_mu);
    if (media->closing || media->fatal_status) { LeaveCriticalSection(&media->state_mu); return MEDIA_ESTATE; }
    media->pending_bitrate_bps = bitrate_bps;
    ++media->stats.control_bitrate_updates;
    LeaveCriticalSection(&media->state_mu);
    return MEDIA_OK;
}

int media_request_idr(Media *media) {
    if (!media) return MEDIA_EINVAL;
    EnterCriticalSection(&media->state_mu);
    if (media->closing || media->fatal_status) { LeaveCriticalSection(&media->state_mu); return MEDIA_ESTATE; }
    media->idr_requested = 1;
    ++media->stats.control_idr_requests;
    LeaveCriticalSection(&media->state_mu);
    return MEDIA_OK;
}

int media_get_format(Media *media, MediaFormat *out) {
    if (!media || !out) return MEDIA_EINVAL;
    EnterCriticalSection(&media->state_mu); *out = media->format; LeaveCriticalSection(&media->state_mu);
    return MEDIA_OK;
}

int media_get_stats(Media *media, MediaStats *out) {
    if (!media || !out) return MEDIA_EINVAL;
    EnterCriticalSection(&media->state_mu); *out = media->stats; LeaveCriticalSection(&media->state_mu);
    return MEDIA_OK;
}

int media_last_error(Media *media, char *buffer, size_t capacity) {
    if (!media || !buffer || capacity == 0) return MEDIA_EINVAL;
    EnterCriticalSection(&media->state_mu);
    snprintf(buffer, capacity, "%s", media->last_error);
    LeaveCriticalSection(&media->state_mu);
    return MEDIA_OK;
}

void media_note_au_copy(Media *media, size_t bytes) {
    if (!media) return;
    EnterCriticalSection(&media->state_mu);
    ++media->stats.encoded_au_copy_count;
    media->stats.encoded_au_copy_bytes += bytes;
    LeaveCriticalSection(&media->state_mu);
}

void media_request_stop(Media *media) {
    if (!media) return;
    atomic_store(&media->abort_requested, 1);
}

void media_close(Media *media) {
    if (!media) return;
    atomic_store(&media->abort_requested, 1);
    EnterCriticalSection(&media->io_mu);
    EnterCriticalSection(&media->state_mu);
    media->closing = 1;
    LeaveCriticalSection(&media->state_mu);
    media_release_libav(media);
    LeaveCriticalSection(&media->io_mu);
    DeleteCriticalSection(&media->io_mu);
    DeleteCriticalSection(&media->state_mu);
    free(media);
}
