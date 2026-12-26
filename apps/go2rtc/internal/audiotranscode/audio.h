/*
 * In-process AAC->Opus live-audio ABI (PLAN_NATIVE_PLAYBACK.md 第一步/1b).
 *
 * Shape deliberately mirrors internal/nvenc/media.h's ABI conventions
 * (opaque handle, MediaOpenOptions-style options struct, a single pull
 * function, audio_last_error()/audio_close()) even though this pipeline is
 * simpler (CPU-only libavcodec/libswresample, no NVENC/NVDEC/CUDA, no
 * bitrate/IDR control plane -- Opus's target bitrate is fixed at open time,
 * there is no equivalent of a keyframe request for audio). Consistency with
 * the sibling ABI matters more here than trimming a few fields: the same Go
 * caller shape (media_cgo.go's mediaAUSource-style adapter) works for both.
 *
 * Written against FFmpeg release/8.1's modern AVChannelLayout-based API (the
 * pinned source in deploy/go2rtc-ffmpeg/build-ffmpeg-runtime.sh). Compiled AND linked
 * successfully, 2026-09-26, as a standalone C program against a real
 * `--enable-decoder=aac --enable-encoder=opus --enable-swresample` static
 * FFmpeg 8.1 prefix built on `.88` (zig cc -target x86_64-windows-gnu,
 * PE32+ output) -- see this repo's delivery report for that day's exact
 * commands. That proves the API usage compiles and links clean (zero
 * warnings) against the real headers/libs, NOT that it correctly opens a
 * real RTSP/AAC source: `.88` has no camera to test against and no `wine`
 * to execute the PE32+ binary at all, and the Go cgo binding (audio_cgo.go)
 * that actually wires this into a built go2rtc.exe has not been attempted
 * (this environment has no cgo C toolchain, same pre-existing gap
 * internal/nvenc/media.c's own FORK.md section documents for that file).
 * Treat the open/decode/resample/encode LOGIC here as reviewed but
 * behaviorally unverified until a real camera stream proves it.
 */
#ifndef PEACH_AUDIOTRANSCODE_AUDIO_H
#define PEACH_AUDIOTRANSCODE_AUDIO_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct AudioTranscode AudioTranscode;

typedef enum AudioStatus {
    /* audio_next_packet() ABI: >0 is one Opus packet's byte length; zero is
     * recoverable "no packet yet, call again" (e.g. still buffering enough
     * resampled samples for one Opus frame). Negative is terminal. */
    AUDIO_OK = 0,
    AUDIO_AGAIN = 0,
    AUDIO_EOF = -1,
    AUDIO_EINVAL = -2,
    AUDIO_EOPEN = -3,
    AUDIO_EDECODE = -4,
    AUDIO_ERESAMPLE = -5,
    AUDIO_EENCODE = -6,
    AUDIO_EIO = -7
} AudioStatus;

/* Values are copied during audio_open(); its pointers may then be freed by
 * the caller. */
typedef struct AudioOpenOptions {
    /* go2rtc's own RTSP re-stream, e.g. "rtsp://127.0.0.1:8554/cam158" --
     * NOT the camera's own RTSP URL, for the identical reason
     * internal/nvenc/media.h's MediaOpenOptions.source_url states: the
     * camera is pulled exactly once, by go2rtc itself. */
    const char *source_url;
    /* Opus encoder target bitrate. The native "opus" encoder additionally
     * requires strict_std_compliance = FF_COMPLIANCE_EXPERIMENTAL to open
     * at all (set unconditionally in audio_open(), not exposed here --
     * there is no non-experimental mode to fall back to) and only accepts
     * a 48kHz output sample rate, which is why this pipeline resamples the
     * camera's real 16kHz mono audio up via libswresample rather than
     * asking the encoder for 16kHz directly. */
    int bitrate_bps;
    /* Milliseconds audio_open() will wait for avformat_open_input()/
     * avformat_find_stream_info() before giving up, via an
     * AVIOInterruptCallback -- RTSP against a camera that is not actually
     * there must not hang this call forever. 0 means "use a built-in
     * default" (audio.c picks 5000ms). */
    int open_timeout_ms;
} AudioOpenOptions;

/* NULL is returned on any open/configuration failure -- callers use stderr
 * for open failures, same as internal/nvenc/media.h's media_open_with_
 * options(), because audio_last_error() needs a live handle. */
AudioTranscode *audio_open(const AudioOpenOptions *options);

/* Pull one encoded Opus packet. On AUDIO_OK (0)/positive: *out is valid
 * only until the next call on the same handle -- copy before an
 * asynchronous write, same rule as MediaAccessUnit's own doc comment.
 * AUDIO_AGAIN (0 with out->size == 0) is recoverable and means "call again,
 * no packet is ready yet"; every other negative value is terminal for this
 * handle. */
typedef struct AudioPacket {
    const unsigned char *data;
    size_t size;
} AudioPacket;

int audio_next_packet(AudioTranscode *at, AudioPacket *out);

int audio_last_error(AudioTranscode *at, char *buffer, size_t capacity);

/* Interrupts any blocked av_read_frame() or connect wait immediately so
 * audio_close() does not hang waiting for audio_next_packet(). Safe to call
 * concurrently while the handle is still live (before audio_close() frees it). */
void audio_request_stop(AudioTranscode *at);

/* audio_close() must be called only after all callers have stopped
 * invoking the handle. A handle is invalid after close returns. */
void audio_close(AudioTranscode *at);

#ifdef __cplusplus
}
#endif
#endif /* PEACH_AUDIOTRANSCODE_AUDIO_H */
