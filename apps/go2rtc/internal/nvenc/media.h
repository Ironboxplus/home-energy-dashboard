/*
 * go2rtc's in-process media producer ABI (PLAN_CAMERA.md SS6.2.2, 档1
 * 外网自适应转码) -- ported verbatim from the now-retired camd service's
 * `apps/camd/internal/media` (see git history; camd itself is gone,
 * `git rm -r apps/camd`), which in turn ported its shape from agriculture's
 * embed/orangepi/webrtc/ffstreamer/media.h
 * (its MEDIA_AGAIN=0 / >0-is-AU-byte-length pull convention, its
 * state_mu/io_mu locking split, its control-plane set/request functions) --
 * that ABI is already validated in a real production Go/cgo caller
 * (backend/pion-cloud), so camd reused its shape rather than inventing a
 * new one, and this port kept it. Three things are deliberately different
 * from the agriculture source:
 *
 *   1. The producer pulls RTSP (go2rtc's own loopback re-stream of the
 *      camera, PLAN_CAMERA.md SS3), not a V4L2 device -- MediaOpenOptions
 *      below has source_url, not device/video_size.
 *   2. The codec is NVENC (H264_NVENC/HEVC_NVENC), not RKMPP -- decode is
 *      NVDEC, scaling (when requested) is scale_cuda, all GPU-resident.
 *      PLAN_CAMERA.md SS2.7/SS2.10 already proved stock (non-forked)
 *      libavcodec supports runtime bitrate changes and scale_cuda needs
 *      only --enable-cuda-llvm at FFmpeg build time (see
 *      deploy/go2rtc-ffmpeg/build-ffmpeg-runtime.sh) -- no NVENC SDK, no
 *      FFmpeg fork.
 *   3. The whole MediaDecodedFrameLease / DRM PRIME / DMA-BUF surface is
 *      cut. That machinery exists in the source ABI to feed a native RKNN
 *      inference consumer sharing the decoded frame zero-copy; this
 *      producer's only consumer of decoded pixels is its own encoder (fed
 *      directly, never exposed across this ABI), and PLAN_CAMERA.md SS5.2's
 *      own scope discipline ("不做人脸／身份识别") means no inference
 *      consumer is coming later either -- any real detection work happens
 *      on the Agent DVR side, independently. Cutting this is what brings
 *      the original ~360-line header down to the estimate in SS6.2.2
 *      ("估 300~400 行，标准 libav 转码循环").
 */
#ifndef PEACH_CAMD_MEDIA_H
#define PEACH_CAMD_MEDIA_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct Media Media;

typedef enum MediaCodec {
    MEDIA_CODEC_H264_NVENC = 1,
    MEDIA_CODEC_HEVC_NVENC = 2
} MediaCodec;

typedef enum MediaStatus {
    /* media_next_au() ABI: >0 is one AU byte length; zero is recoverable
     * no-AU. Do not assign a positive value to MEDIA_AGAIN: a one-byte AU
     * is valid and must remain unambiguous to existing pull callers.
     * Identical convention to the ffstreamer ABI this is ported from. */
    MEDIA_OK = 0,
    MEDIA_AGAIN = 0,
    MEDIA_EOF = -1,
    MEDIA_EINVAL = -2,
    MEDIA_ESTATE = -3,
    MEDIA_EOPEN = -4,
    MEDIA_EDECODE = -5,
    MEDIA_EENCODE = -6,
    MEDIA_EIO = -7,
    MEDIA_ENOMEM = -8,
    MEDIA_EUNSUPPORTED = -9,
    MEDIA_EFULL = -10 /* media_send_packet(): drain with media_next_au(), then resend */
} MediaStatus;

enum MediaAuFlags {
    MEDIA_AU_KEYFRAME = 1u << 0
};

/* Values are copied during media_open_with_options(); its pointers may
 * then be freed by the caller. */
typedef struct MediaOpenOptions {
    /* go2rtc's own RTSP re-stream, e.g. "rtsp://127.0.0.1:8554/cam158" --
     * NOT the camera's own RTSP URL. The camera is pulled exactly once,
     * by go2rtc (PLAN_CAMERA.md SS3/SS9.3's "摄像头只被拉一次" guarantee);
     * this producer (originally camd, now go2rtc's own internal/nvenc) is a
     * second consumer of go2rtc's loopback output, the same way Agent DVR
     * is go2rtc's sibling consumer for recording. Never widen this to
     * pulling the camera's own RTSP session directly. */
    const char *source_url;
    int start_bitrate_bps;
    int fps;
    int gop;
    MediaCodec codec;
    /* "VBR" | "CBR"; defaults to VBR. Locked in at avcodec_open2 -- see
     * media_set_bitrate()'s doc comment for why this cannot change later
     * (PLAN_CAMERA.md SS2.6 SUPPORT_DYN_RCMODE_CHANGE=0, SS6.2.3①). */
    const char *rate_control;
    /* scale_cuda target; 0 means "no scale, encode at decoded size".
     * Setting only one of the pair is an error (media_open_with_options()
     * returns NULL). */
    int out_width;
    int out_height;
    /* Playback multiplier for a recording read N times faster than real
     * time: 0/1 (off), 2, 4 or 10. fps stays the OUTPUT rate; frames are
     * kept on that grid (speedgrid.h) and output pts = source pts / N. */
    int speed;
    /* Packet mode: leave source_url NULL and pass the HEVC hvcC record here;
     * feed packets with media_send_packet(). Frames earlier than
     * drop_before_pts (1/90000) are decoded but not encoded, so a start
     * between keyframes is exact. */
    const uint8_t *extradata;
    int extradata_size;
    int64_t drop_before_pts;
} MediaOpenOptions;

/* One complete Annex-B access unit. H.264 AUs are byte-stream H.264 and
 * are suitable for a WebRTC H.264 packetizer; H.265 AUs use the same
 * Annex-B rule. data is valid only until the next media_next_au() call on
 * the same producer, or media_close(). The caller must copy an AU before
 * an asynchronous write (e.g. handing it to a WHEP track writer on
 * another goroutine) and call media_note_au_copy() for that explicit
 * boundary copy -- same rule as the ffstreamer ABI this is ported from. */
typedef struct MediaAccessUnit {
    const unsigned char *data;
    size_t size;
    int64_t pts_us;
    uint32_t duration_us;
    uint32_t flags;
} MediaAccessUnit;

/* Metadata observed from the actual libav stream/encoder. */
typedef struct MediaFormat {
    uint32_t source_width;
    uint32_t source_height;
    uint32_t encoded_width;
    uint32_t encoded_height;
    uint64_t generation;
    MediaCodec codec;
    char decoder_name[24];  /* "h264_nvdec" | "hevc_nvdec" */
    char encoder_name[24];  /* "h264_nvenc" | "hevc_nvenc" */
} MediaFormat;

/* All values are observed/counted by this producer. A zero copy counter
 * means only that no caller reported such a copy; it never proves a
 * zero-copy path -- same caveat as the source ABI. */
typedef struct MediaStats {
    uint64_t input_packets;
    uint64_t input_packet_bytes;
    uint64_t decoded_frames;
    uint64_t encoded_access_units;
    uint64_t encoded_access_unit_bytes;
    uint64_t dropped_packets;
    uint64_t control_bitrate_updates;
    uint64_t control_idr_requests;
    uint64_t encoded_au_copy_count;
    uint64_t encoded_au_copy_bytes;
    uint64_t last_input_pts_us;
    uint64_t last_au_pts_us;
    uint64_t packet_full; /* media_send_packet() answers MEDIA_EFULL */
} MediaStats;

/* NULL is returned on any open/configuration failure; media_last_error()
 * needs a live Media, so use stderr for open failures (same as the
 * ffstreamer ABI). Opens the RTSP source, decodes on NVDEC, but does NOT
 * open the encoder yet -- the encoder's pixel format/geometry can only be
 * known once the first decoded frame (or scale_cuda output) actually
 * arrives, exactly as media_open_encoder() does in the ported source. */
Media *media_open_with_options(const MediaOpenOptions *options);

/* Pull one encoded AU. MEDIA_AGAIN is recoverable; all other negative
 * results are terminal for this producer instance. The producer
 * serializes next/close; controls and query functions are safe to call
 * from a separate goroutine while a pull is in flight. */
int media_next_au(Media *media, MediaAccessUnit *out);

/* Runtime bitrate change -> avctx->bit_rate/rc_max_rate/rc_buffer_size on
 * the next encoded frame. Always legal to call; queued if the encoder
 * hasn't opened yet. Does NOT change rate_control mode ("VBR"/"CBR")
 * itself -- that is fixed at open time and PLAN_CAMERA.md SS2.6 is
 * explicit that NVENC's rc_mode cannot change after avcodec_open2
 * (SUPPORT_DYN_RCMODE_CHANGE=0). Callers implementing the bitrate control
 * loop (SS6.2.3②) must apply their own hysteresis/deadband before
 * calling this -- media_set_bitrate() itself does not rate-limit,
 * exactly like the ffstreamer ABI's media_set_bitrate(). */
int media_set_bitrate(Media *media, int bitrate_bps);

/* frame->pict_type = AV_PICTURE_TYPE_I on the next encoded frame. Always
 * legal to call; queued if the encoder hasn't opened yet. Callers
 * implementing PLI-driven IDR requests (SS6.2.3④) must rate-limit calls
 * themselves -- this function does not. */
int media_request_idr(Media *media);

/* Packet mode only. pts is in 1/90000. MEDIA_EFULL means the decoder holds
 * output: call media_next_au() until it returns MEDIA_AGAIN, then resend the
 * same packet. After media_send_eof() keep calling media_next_au() until
 * MEDIA_EOF. */
int media_send_packet(Media *media, const uint8_t *data, size_t size, int64_t pts, int keyframe);
int media_send_eof(Media *media);

int media_get_format(Media *media, MediaFormat *out);
int media_get_stats(Media *media, MediaStats *out);
int media_last_error(Media *media, char *buffer, size_t capacity);
void media_note_au_copy(Media *media, size_t bytes);

/* Interrupts any blocked av_read_frame() or connect wait immediately so
 * media_close() does not hang waiting for io_mu. Safe to call without
 * holding io_mu (atomic write only); must only be called while the Media
 * handle is still valid (before media_close() frees it). */
void media_request_stop(Media *media);

/* media_close() must be called only after all callers have stopped
 * invoking the handle. It waits for an in-flight media_next_au() and
 * releases all libav resources. A handle is invalid after close
 * returns. */
void media_close(Media *media);

#ifdef __cplusplus
}
#endif
#endif /* PEACH_CAMD_MEDIA_H */
