#!/bin/bash
# Real verification of the go2rtc fork's FFmpeg Windows dev prefix
# (originally developed as the "camd variant" for the now-retired camd
# service, see git history; now PLAN_ENCODER_REBUILD.MD "WP-A 构建配方")
# -- not a mock, this actually scans the installed DLLs' strings tables and
# does a real cross-link against them. Runnable two ways:
#   1. Right after build-ffmpeg-runtime.sh finishes (its own last step
#      calls this script), catching a build that "succeeded" but is
#      quietly missing a symbol.
#   2. Standalone, against any already-fetched prefix + wrapper (e.g.
#      after a future `fetch-ffmpeg-runtime`-style pinned-hash download),
#      to re-confirm the artifact actually has what PLAN_CAMERA.md §2.10's
#      symbol-scan table says the old decode-only prefix was missing --
#      the exact regression this whole recipe exists to fix.
#
# Usage: verify-ffmpeg-runtime.sh <prefix-dir> <zig-cc-wrapper-path>
set -euo pipefail

PREFIX="${1:?usage: verify-ffmpeg-runtime.sh <prefix-dir> <zig-cc-wrapper-path>}"
WRAPPER="${2:?usage: verify-ffmpeg-runtime.sh <prefix-dir> <zig-cc-wrapper-path>}"

fail=0

echo "=== symbol scan: real grep(1) on the installed DLLs' bytes, not a guess ==="
# NOTE: this went through two broken drafts before landing here, kept as
# a record so nobody reintroduces either bug:
#   1. `strings dll | grep -q sym` under `set -o pipefail`: grep -q exits
#      the instant it finds a match, strings (still writing the rest of
#      the DLL's string table) gets SIGPIPE, and pipefail then reports
#      the pipeline as FAILED even though grep matched -- every symbol
#      came back false-negative "MISSING" on a prefix hand-verified
#      present line by line.
#   2. Capturing `out="$(strings "$dll")"` into a shell variable first
#      (to dodge #1) worked for avcodec-62.dll/avformat-62.dll but still
#      produced intermittent false-negative MISSING specifically for
#      avfilter-11.dll (which embeds a large NVIDIA PTX text blob via
#      vf_scale_cuda.ptx.c) -- reproducible only inside the full script,
#      not in an isolated copy of the same function, root cause not
#      pinned down. Not worth chasing further: grepping the binary
#      directly (below) sidesteps `strings`, command substitution, and
#      pipefail all at once, and is simpler besides.
# `grep -a` treats the DLL as text; the boundary assertion approximates
# "whole identifier" without needing strings' line-splitting at all, so
# there is no more exact/substr distinction to track per symbol.
check_sym() {
    local dll="$1" sym="$2"
    if grep -a -q -E "(^|[^A-Za-z0-9_])${sym}([^A-Za-z0-9_]|\$)" "$dll"; then
        echo "OK      $(basename "$dll"): $sym"
    else
        echo "MISSING $(basename "$dll"): $sym"
        fail=1
    fi
}
check_sym "$PREFIX/bin/avcodec-62.dll"  h264_nvenc
check_sym "$PREFIX/bin/avcodec-62.dll"  hevc_nvenc
check_sym "$PREFIX/bin/avcodec-62.dll"  h264_nvdec
check_sym "$PREFIX/bin/avcodec-62.dll"  hevc_nvdec
check_sym "$PREFIX/bin/avformat-62.dll" rtsp
check_sym "$PREFIX/bin/avfilter-11.dll" scale_cuda
check_sym "$PREFIX/bin/avfilter-11.dll" hwupload_cuda
check_sym "$PREFIX/bin/avfilter-11.dll" hwdownload

# 2026-09-26 (PLAN_NATIVE_PLAYBACK.md 第一步/1b): AAC decode + Opus encode +
# swresample, for internal/audiotranscode's in-process AAC->Opus live-audio
# path (build-ffmpeg-runtime.sh's own new comment explains why each flag is
# needed). "aac"/"opus" are the codecs' own registration-name strings, same
# convention as every check above.
check_sym "$PREFIX/bin/avcodec-62.dll" aac
check_sym "$PREFIX/bin/avcodec-62.dll" opus
if ! compgen -G "$PREFIX/bin/swresample-*.dll" > /dev/null; then
    echo "MISSING swresample DLL (--enable-swresample did not produce one)"
    fail=1
else
    echo "OK      $(basename "$PREFIX"/bin/swresample-*.dll) present"
fi

if [ "$fail" -ne 0 ]; then
    echo "=== FAILED: prefix is missing symbols go2rtc needs -- do not ship it ==="
    exit 1
fi

echo "=== link-time smoke test: a real cross-link against the real API go2rtc calls ==="
TMPDIR="$(mktemp -d)"
trap 'rm -f "$TMPDIR"/smoke.*' EXIT
cat > "$TMPDIR/smoke.c" << 'EOF'
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavfilter/avfilter.h>
#include <libswresample/swresample.h>
#include <stdio.h>
int main(void) {
    const AVCodec *enc_h264 = avcodec_find_encoder_by_name("h264_nvenc");
    const AVCodec *enc_hevc = avcodec_find_encoder_by_name("hevc_nvenc");
    const AVOutputFormat *rtsp_muxer = av_guess_format("rtsp", NULL, NULL);
    const AVFilter *scale_cuda = avfilter_get_by_name("scale_cuda");
    const AVInputFormat *rtsp_demux = av_find_input_format("rtsp");
    /* PLAN_NATIVE_PLAYBACK.md 第一步/1b: the AAC decode + Opus encode +
       swresample path internal/audiotranscode needs. */
    const AVCodec *dec_aac = avcodec_find_decoder_by_name("aac");
    const AVCodec *enc_opus = avcodec_find_encoder_by_name("opus");
    SwrContext *swr = swr_alloc();
    printf("h264_nvenc=%p hevc_nvenc=%p scale_cuda=%p rtsp_demux=%p rtsp_muxer=%p aac=%p opus=%p swr=%p\n",
           (void*)enc_h264, (void*)enc_hevc, (void*)scale_cuda, (void*)rtsp_demux, (void*)rtsp_muxer,
           (void*)dec_aac, (void*)enc_opus, (void*)swr);
    if (swr) swr_free(&swr);
    return 0;
}
EOF
"$WRAPPER" cc -I"$PREFIX/include" -L"$PREFIX/bin" "$TMPDIR/smoke.c" -o "$TMPDIR/smoke.exe" \
    -lavformat -lavfilter -lavcodec -lavutil -lswresample
file "$TMPDIR/smoke.exe" | grep -q "PE32+ executable" \
    && echo "OK      real PE32+ executable produced, real symbols resolved at link time" \
    || { echo "FAILED: smoke.exe is not the PE32+ binary expected"; exit 1; }

echo "=== all checks passed ==="
