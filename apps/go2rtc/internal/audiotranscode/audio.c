//go:build cgo && audiotranscode

/*
 * See audio.h for the ABI contract and exactly what "verified" means here
 * (compiled+linked standalone against a real FFmpeg 8.1 static prefix on
 * `.88`, 2026-09-26; NOT run against a real camera, and not yet wired
 * through audio_cgo.go into an actual go2rtc.exe build).
 */
#include "audio.h"

#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/audio_fifo.h>
#include <libavutil/channel_layout.h>
#include <libavutil/opt.h>
#include <libavutil/time.h>
#include <libswresample/swresample.h>

#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

#define AUDIO_DEFAULT_OPEN_TIMEOUT_MS 5000
#define AUDIO_ERRBUF_SIZE 256

struct AudioTranscode {
    AVFormatContext *fmt_ctx;
    AVCodecContext *dec_ctx;
    AVCodecContext *enc_ctx;
    SwrContext *swr_ctx;
    AVAudioFifo *fifo; /* resampled (48kHz mono, encoder sample format) samples awaiting an Opus frame */

    int audio_stream_index;
    int64_t open_deadline_monotonic_ns; /* used only during avformat_open_input/find_stream_info */
    _Atomic int abort_requested;        /* set lock-free by audio_request_stop() to interrupt av_read_frame() */

    AVPacket *dec_pkt;
    AVFrame *dec_frame;
    AVFrame *enc_frame;
    AVPacket *enc_pkt;
    uint8_t **resample_buf;
    int resample_buf_samples;

    int decoder_eof;  /* av_read_frame hit real EOF or a fatal read error */
    int encoder_flushing; /* decoder is done; draining the FIFO + encoder */
    int enc_eof_sent;     /* ensures avcodec_send_frame(enc_ctx, NULL) is sent at most once */

    char last_error[AUDIO_ERRBUF_SIZE];
};

static void audio_set_error(AudioTranscode *at, const char *what, int averr) {
    char avbuf[AV_ERROR_MAX_STRING_SIZE] = {0};
    if (averr != 0) {
        av_strerror(averr, avbuf, sizeof(avbuf));
        snprintf(at->last_error, sizeof(at->last_error), "%s: %s", what, avbuf);
    } else {
        snprintf(at->last_error, sizeof(at->last_error), "%s", what);
    }
}

/* av_gettime_relative() (libavutil/time.h), not POSIX clock_gettime(): this
 * is compiled for a mingw32/Windows target (deploy/go2rtc-ffmpeg/build-ffmpeg-
 * runtime.sh cross-compiles with zig cc -target x86_64-windows-gnu), which
 * has no CLOCK_MONOTONIC -- confirmed the hard way, this exact line failed
 * to compile ("use of undeclared identifier 'CLOCK_MONOTONIC'") against a
 * real cross-compile of this file on .88, 2026-09-26, before this fix.
 * av_gettime_relative() is FFmpeg's own portable monotonic clock (backed by
 * QueryPerformanceCounter on Windows), already linked in via libavutil. */
static int64_t audio_monotonic_ns(void) {
    return av_gettime_relative() * 1000LL;
}

/* Bounds only the initial avformat_open_input()/avformat_find_stream_info()
 * pair (open_deadline_monotonic_ns is cleared once audio_open() returns) --
 * a camera that vanishes mid-stream is expected to surface as a normal
 * av_read_frame() error in audio_next_packet(), not as a hang this callback
 * needs to catch too. */
static int audio_interrupt_cb(void *opaque) {
    AudioTranscode *at = (AudioTranscode *)opaque;
    if (atomic_load(&at->abort_requested)) {
        return 1;
    }
    if (at->open_deadline_monotonic_ns == 0) {
        return 0;
    }
    return audio_monotonic_ns() > at->open_deadline_monotonic_ns;
}

static void audio_free_all(AudioTranscode *at) {
    if (!at) return;
    if (at->resample_buf) {
        av_freep(&at->resample_buf[0]);
        av_freep(&at->resample_buf);
    }
    if (at->dec_pkt) av_packet_free(&at->dec_pkt);
    if (at->dec_frame) av_frame_free(&at->dec_frame);
    if (at->enc_frame) av_frame_free(&at->enc_frame);
    if (at->enc_pkt) av_packet_free(&at->enc_pkt);
    if (at->fifo) av_audio_fifo_free(at->fifo);
    if (at->swr_ctx) swr_free(&at->swr_ctx);
    if (at->enc_ctx) avcodec_free_context(&at->enc_ctx);
    if (at->dec_ctx) avcodec_free_context(&at->dec_ctx);
    if (at->fmt_ctx) avformat_close_input(&at->fmt_ctx);
    free(at);
}

AudioTranscode *audio_open(const AudioOpenOptions *options) {
    if (!options || !options->source_url || options->source_url[0] == '\0') {
        return NULL;
    }
    avformat_network_init();

    AudioTranscode *at = (AudioTranscode *)calloc(1, sizeof(AudioTranscode));
    if (!at) return NULL;
    atomic_init(&at->abort_requested, 0);
    at->audio_stream_index = -1;

    int timeout_ms = options->open_timeout_ms > 0 ? options->open_timeout_ms : AUDIO_DEFAULT_OPEN_TIMEOUT_MS;
    at->open_deadline_monotonic_ns = audio_monotonic_ns() + (int64_t)timeout_ms * 1000000LL;

    at->fmt_ctx = avformat_alloc_context();
    if (!at->fmt_ctx) { audio_free_all(at); return NULL; }
    at->fmt_ctx->interrupt_callback.callback = audio_interrupt_cb;
    at->fmt_ctx->interrupt_callback.opaque = at;

    AVDictionary *open_opts = NULL;
    /* TCP, not UDP: matches internal/nvenc's own loopback-RTSP assumption
     * that this is a reliable local connection, not a real network path
     * where UDP's lower latency would matter. */
    av_dict_set(&open_opts, "rtsp_transport", "tcp", 0);
    av_dict_set(&open_opts, "allowed_media_types", "audio", 0);
    av_dict_set(&open_opts, "analyzeduration", "500000", 0);
    av_dict_set(&open_opts, "probesize", "65536", 0);
    av_dict_set(&open_opts, "timeout", "8000000", 0); /* microseconds -- rtsp.c's own "timeout" AVOption */

    int ret = avformat_open_input(&at->fmt_ctx, options->source_url, NULL, &open_opts);
    av_dict_free(&open_opts);
    if (ret < 0) {
        audio_set_error(at, "avformat_open_input", ret);
        at->open_deadline_monotonic_ns = 0;
        audio_free_all(at);
        return NULL;
    }

    at->fmt_ctx->max_analyze_duration = 500000;
    at->fmt_ctx->probesize = 65536;
    ret = avformat_find_stream_info(at->fmt_ctx, NULL);
    at->open_deadline_monotonic_ns = 0; /* only the open phase is time-bounded */
    if (ret < 0) {
        audio_set_error(at, "avformat_find_stream_info", ret);
        audio_free_all(at);
        return NULL;
    }

    const AVCodec *decoder = NULL;
    ret = av_find_best_stream(at->fmt_ctx, AVMEDIA_TYPE_AUDIO, -1, -1, &decoder, 0);
    if (ret < 0 || !decoder) {
        audio_set_error(at, "no AAC audio stream found", ret);
        audio_free_all(at);
        return NULL;
    }
    at->audio_stream_index = ret;

    at->dec_ctx = avcodec_alloc_context3(decoder);
    if (!at->dec_ctx) { audio_free_all(at); return NULL; }
    ret = avcodec_parameters_to_context(at->dec_ctx, at->fmt_ctx->streams[at->audio_stream_index]->codecpar);
    if (ret < 0) {
        audio_set_error(at, "avcodec_parameters_to_context", ret);
        audio_free_all(at);
        return NULL;
    }
    ret = avcodec_open2(at->dec_ctx, decoder, NULL);
    if (ret < 0) {
        audio_set_error(at, "avcodec_open2 (aac decoder)", ret);
        audio_free_all(at);
        return NULL;
    }

    const AVCodec *encoder = avcodec_find_encoder_by_name("opus");
    if (!encoder) {
        audio_set_error(at, "native \"opus\" encoder not built into this FFmpeg runtime", 0);
        audio_free_all(at);
        return NULL;
    }
    at->enc_ctx = avcodec_alloc_context3(encoder);
    if (!at->enc_ctx) { audio_free_all(at); return NULL; }
    at->enc_ctx->sample_rate = 48000; /* native opus encoder's only supported rate */
    av_channel_layout_default(&at->enc_ctx->ch_layout, 1); /* mono */
    /* FFmpeg's native "opus" encoder only ever supports AV_SAMPLE_FMT_FLT
     * (confirmed against its real source, opusenc.c's ff_opus_encoder's
     * .sample_fmts table) -- hardcoded rather than read from the
     * now-deprecated AVCodec.sample_fmts field (querying the replacement,
     * avcodec_get_supported_config(), varies by FFmpeg version and is not
     * worth the extra complexity for an encoder with exactly one supported
     * format). */
    at->enc_ctx->sample_fmt = AV_SAMPLE_FMT_FLT;
    at->enc_ctx->bit_rate = options->bitrate_bps > 0 ? options->bitrate_bps : 32000;
    at->enc_ctx->time_base = (AVRational){1, 48000};
    /* Required for the native encoder to open at all -- see audio.h's
     * AudioOpenOptions.bitrate_bps doc comment. */
    at->enc_ctx->strict_std_compliance = FF_COMPLIANCE_EXPERIMENTAL;
    /* One 20 ms frame per packet. The native encoder's default opus_delay
     * (360 ms) lets it pack many frames into one packet: measured on .11
     * (2026-09-26 shadow run) as 27 packets in 7.8 s, i.e. ~290 ms of sound
     * held back per packet -- latency live audio cannot afford. */
    ret = av_opt_set(at->enc_ctx->priv_data, "opus_delay", "20", 0);
    if (ret < 0) {
        audio_set_error(at, "av_opt_set opus_delay", ret);
        audio_free_all(at);
        return NULL;
    }
    ret = avcodec_open2(at->enc_ctx, encoder, NULL);
    if (ret < 0) {
        audio_set_error(at, "avcodec_open2 (opus encoder)", ret);
        audio_free_all(at);
        return NULL;
    }
    /* Feed the encoder 2.5 ms (120-sample) frames, not the 20 ms it
     * advertises. In the pinned FFmpeg (8.1.2) the encoder's psychoacoustic
     * model counts every frame it is handed as one 2.5 ms step
     * (opus/enc_psy.c: ++buffered_steps per call) while a 20 ms packet uses
     * up 8 steps, yet it sets frame_size to 960 whenever opus_delay >= 20 ms.
     * Fed 960-sample frames it emits one packet per 8 frames, its queue fills
     * and it drops sound ("Buffer queue overflow, dropping", thousands of
     * times a minute on .11 and reproduced on .88 against a file). The
     * encoder reads frame_size again on every call (celt_frame_setup_input's
     * subframesize), so setting it to one step after open makes both sides
     * agree: 8 frames in, one 20 ms packet out. */
    at->enc_ctx->frame_size = 120;

    ret = swr_alloc_set_opts2(&at->swr_ctx,
        &at->enc_ctx->ch_layout, at->enc_ctx->sample_fmt, at->enc_ctx->sample_rate,
        &at->dec_ctx->ch_layout, at->dec_ctx->sample_fmt, at->dec_ctx->sample_rate,
        0, NULL);
    if (ret < 0 || !at->swr_ctx) {
        audio_set_error(at, "swr_alloc_set_opts2", ret);
        audio_free_all(at);
        return NULL;
    }
    ret = swr_init(at->swr_ctx);
    if (ret < 0) {
        audio_set_error(at, "swr_init", ret);
        audio_free_all(at);
        return NULL;
    }

    at->fifo = av_audio_fifo_alloc(at->enc_ctx->sample_fmt, at->enc_ctx->ch_layout.nb_channels, at->enc_ctx->frame_size * 4);
    at->dec_pkt = av_packet_alloc();
    at->dec_frame = av_frame_alloc();
    at->enc_frame = av_frame_alloc();
    at->enc_pkt = av_packet_alloc();
    if (!at->fifo || !at->dec_pkt || !at->dec_frame || !at->enc_frame || !at->enc_pkt) {
        audio_set_error(at, "allocation failure", 0);
        audio_free_all(at);
        return NULL;
    }

    return at;
}

/* audio_feed_fifo_from_frame resamples one decoded AAC frame (dec_frame,
 * dec_ctx->sample_rate/format/layout) into the encoder's format/rate and
 * appends it to the FIFO. */
static int audio_feed_fifo_from_frame(AudioTranscode *at) {
    int max_out_samples = swr_get_out_samples(at->swr_ctx, at->dec_frame->nb_samples);
    if (max_out_samples < 0) return max_out_samples;

    if (!at->resample_buf || max_out_samples > at->resample_buf_samples) {
        if (at->resample_buf) {
            av_freep(&at->resample_buf[0]);
            av_freep(&at->resample_buf);
        }
        int ret = av_samples_alloc_array_and_samples(&at->resample_buf, NULL,
            at->enc_ctx->ch_layout.nb_channels, max_out_samples, at->enc_ctx->sample_fmt, 0);
        if (ret < 0) return ret;
        at->resample_buf_samples = max_out_samples;
    }

    int converted = swr_convert(at->swr_ctx, at->resample_buf, max_out_samples,
        (const uint8_t **)at->dec_frame->extended_data, at->dec_frame->nb_samples);
    if (converted < 0) return converted;
    if (converted == 0) return 0;

    return av_audio_fifo_write(at->fifo, (void **)at->resample_buf, converted);
}

/* audio_try_encode_one_frame pulls exactly one encoder-frame-size chunk out
 * of the FIFO (if enough is buffered, or if flush is requested and
 * anything at all remains) and sends it to the Opus encoder. Returns 1 if a
 * frame was sent, 0 if there was not enough buffered yet, <0 on error. */
static int audio_try_encode_one_frame(AudioTranscode *at, int flush) {
    int available = av_audio_fifo_size(at->fifo);
    int frame_size = at->enc_ctx->frame_size;
    if (available <= 0) {
        return flush ? -2 /* nothing left, tell caller to send a NULL flush frame instead */ : 0;
    }
    if (available < frame_size && !flush) {
        return 0;
    }

    int take = available < frame_size ? available : frame_size;
    av_frame_unref(at->enc_frame);
    at->enc_frame->format = at->enc_ctx->sample_fmt;
    at->enc_frame->sample_rate = at->enc_ctx->sample_rate;
    av_channel_layout_copy(&at->enc_frame->ch_layout, &at->enc_ctx->ch_layout);
    at->enc_frame->nb_samples = take;
    int ret = av_frame_get_buffer(at->enc_frame, 0);
    if (ret < 0) return ret;

    ret = av_audio_fifo_read(at->fifo, (void **)at->enc_frame->data, take);
    if (ret < 0) return ret;

    ret = avcodec_send_frame(at->enc_ctx, at->enc_frame);
    if (ret < 0) return ret;
    return 1;
}

int audio_next_packet(AudioTranscode *at, AudioPacket *out) {
    if (!at || !out) return AUDIO_EINVAL;
    out->data = NULL;
    out->size = 0;

    for (;;) {
        if (atomic_load(&at->abort_requested)) {
            return AUDIO_EOF;
        }
        /* 1. Anything already encoded and waiting? */
        av_packet_unref(at->enc_pkt);
        int ret = avcodec_receive_packet(at->enc_ctx, at->enc_pkt);
        if (ret == 0) {
            out->data = at->enc_pkt->data;
            out->size = (size_t)at->enc_pkt->size;
            return (int)out->size;
        }
        if (ret != AVERROR(EAGAIN) && ret != AVERROR_EOF) {
            audio_set_error(at, "avcodec_receive_packet (opus)", ret);
            return AUDIO_EENCODE;
        }
        if (ret == AVERROR_EOF) {
            return AUDIO_EOF; /* encoder fully flushed after decoder EOF */
        }

        /* 2. Enough buffered samples for one more Opus frame? */
        int sent = audio_try_encode_one_frame(at, at->encoder_flushing);
        if (sent < 0 && sent != -2) {
            audio_set_error(at, "avcodec_send_frame (opus)", sent);
            return AUDIO_EENCODE;
        }
        if (sent == 1) {
            continue; /* go receive it above */
        }
        if (sent == -2) {
            /* FIFO drained and we are flushing: send the encoder its final
             * NULL frame once so avcodec_receive_packet eventually returns
             * AVERROR_EOF instead of looping forever. */
            if (!at->enc_eof_sent) {
                at->enc_eof_sent = 1;
                ret = avcodec_send_frame(at->enc_ctx, NULL);
                if (ret < 0 && ret != AVERROR_EOF) {
                    audio_set_error(at, "avcodec_send_frame flush (opus)", ret);
                    return AUDIO_EENCODE;
                }
                continue;
            }
            return AUDIO_EOF;
        }

        /* 3. Not enough buffered yet and not flushing: decode more. */
        if (at->decoder_eof) {
            at->encoder_flushing = 1;
            continue;
        }

        av_packet_unref(at->dec_pkt);
        ret = av_read_frame(at->fmt_ctx, at->dec_pkt);
        if (ret < 0) {
            if (atomic_load(&at->abort_requested)) {
                return AUDIO_EOF;
            }
            at->decoder_eof = 1;
            avcodec_send_packet(at->dec_ctx, NULL); /* flush the AAC decoder */
        } else if (at->dec_pkt->stream_index != at->audio_stream_index) {
            av_packet_unref(at->dec_pkt);
            continue; /* video packet on the same RTSP session: ignore */
        } else {
            ret = avcodec_send_packet(at->dec_ctx, at->dec_pkt);
            if (ret < 0 && ret != AVERROR(EAGAIN)) {
                audio_set_error(at, "avcodec_send_packet (aac)", ret);
                return AUDIO_EDECODE;
            }
        }

        for (;;) {
            ret = avcodec_receive_frame(at->dec_ctx, at->dec_frame);
            if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF) break;
            if (ret < 0) {
                audio_set_error(at, "avcodec_receive_frame (aac)", ret);
                return AUDIO_EDECODE;
            }
            ret = audio_feed_fifo_from_frame(at);
            av_frame_unref(at->dec_frame);
            if (ret < 0) {
                audio_set_error(at, "resample", ret);
                return AUDIO_ERESAMPLE;
            }
        }
        /* loop back to step 2 with (possibly) more buffered samples */
    }
}

int audio_last_error(AudioTranscode *at, char *buffer, size_t capacity) {
    if (!at || !buffer || capacity == 0) return AUDIO_EINVAL;
    strncpy(buffer, at->last_error, capacity - 1);
    buffer[capacity - 1] = '\0';
    return 0;
}

void audio_request_stop(AudioTranscode *at) {
    if (!at) return;
    atomic_store(&at->abort_requested, 1);
}

void audio_close(AudioTranscode *at) {
    if (!at) return;
    atomic_store(&at->abort_requested, 1);
    audio_free_all(at);
}
