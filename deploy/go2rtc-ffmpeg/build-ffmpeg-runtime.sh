#!/bin/bash
# Reproducible build recipe for the go2rtc fork's FFmpeg Windows dev
# prefix (PLAN_ENCODER_REBUILD.MD "WP-A 构建配方"; originally developed as
# PLAN_CAMERA.md §8 阶段A/§6.2.1 for the now-retired camd service -- see
# git history and JOURNAL.md). Run this on a Linux build host
# with Zig installed (this project's convention: .88 -- see
# deploy/camera-go2rtc/README.md: "build on .88, never on .11"). NOT run on .11: .11 has no build
# toolchain and shouldn't get one just for this (same rationale as go2rtc).
#
# What this produces: headers + import libs (.lib in bin/, .dll.a in
# lib/) + DLLs for avcodec/avdevice/avfilter/avformat/avutil/swresample/
# swscale, cross-compiled for x86_64 Windows, with NVENC/NVDEC/scale_cuda/
# rtsp support baked in -- the exact four things
# vendor/ffmpeg-peach-runtime (agriculture's own decode-only prefix,
# fetched via their fetch-ffmpeg-runtime.ps1) is missing, per the real
# symbol scan in PLAN_CAMERA.md §2.10's table. It is a DIFFERENT artifact
# from that prefix, not a modification of it -- do not confuse the two
# (same class of gotcha already documented for
# vendor/peachobj-ffmpeg-runtime vs vendor/ffmpeg-peach-runtime in
# agriculture's own PEACHOBJ.md).
#
# Why Zig and not .88's system mingw-w64-gcc: PLAN_CAMERA.md §8 阶段A is
# explicit that the cross-compiler must be Zig, matching
# build-windows-wheel.ps1:82's `CC="$Zig cc -target x86_64-windows-gnu"`
# for the Go/cgo side -- "避免维护两套 ABI" (avoid maintaining two ABI
# toolchains). A working build was first produced with plain
# `clang --target=x86_64-w64-mingw32` + `.88`'s mingw-w64-gcc runtime
# libs (see git history for that detour); it was discarded in favour of
# this Zig-based recipe once the plan's own rationale was reread, not
# because the mingw build was broken.
#
# Real gotchas hit while developing this recipe, kept here so the next
# person doesn't have to rediscover them:
#
#   1. `x86_64-w64-mingw32-pkg-config` does not exist on .88 (only plain
#      `pkg-config` does). FFmpeg's configure computes its default
#      pkg-config binary name as `${cross_prefix}pkg-config`
#      (configure:4960), which silently becomes a nonexistent binary and
#      makes configure set `pkg_config=false` -- every `--enable-ffnvcodec`
#      etc. pkg-config-based feature check then fails, with NO error
#      naming pkg-config as the cause (it just says the feature's
#      dependency isn't satisfied). Fixed with `--pkg-config=pkg-config`.
#
#   2. FFmpeg's configure (compat/windows section, mingw32 + x86_64
#      target) bakes in two GNU-binutils-ld-specific linker flags that
#      LLD's MinGW driver (what `zig cc` uses to link) does not
#      implement, each failing with "error: unsupported linker arg: ...":
#        - LDEXEFLAGS: `-Wl,--pic-executable,-e,mainCRTStartup`
#          (configure:6181, unconditional whenever debug is disabled --
#          not gated by any check_ldflags capability probe). This only
#          affects configure's OWN internal test executables here
#          (--disable-programs means we never build ffmpeg.exe/ffprobe.exe
#          for real), but it turns every test_ld-based feature probe
#          configure runs into a false negative until fixed.
#        - SHFLAGS: `-Wl,--disable-auto-image-base` (configure:~6167,
#          used for every REAL shared-library link, not just test
#          probes) -- a GNU-ld advisory heuristic for avoiding DLL base-
#          address collisions; dropping it is safe, the PE loader still
#          relocates via the image's relocation table regardless.
#      Cannot patch FFmpeg's own configure (references/go2rtc/FFmpeg/
#      Movi sources are off-limits, and this is a clone of the same
#      upstream `Ironboxplus/peachobj-ffmpeg-runtime` fork agriculture's
#      submodule points at, not something local to this repo either).
#      Fixed with zig-cc-wrapper.sh (this directory), which strips just
#      those two sub-flags before delegating to the real `zig cc`/`zig c++`
#      -- the same class of workaround as passing extra flags via --cc=,
#      not a patch to FFmpeg's source.
#
#   3. `compat/windows/makedef` (a shell script FFmpeg's own Makefiles
#      invoke to generate each library's .def file) loses its executable
#      bit on a fresh git clone in this environment. `chmod +x` it before
#      `make`, or the first DLL link fails with "Permission denied".
#
#   4. Passing `--disable-network` (intended only to keep the general
#      "disable everything, opt in explicitly" posture) also silently
#      kills rtp/tcp/udp protocols AND the rtsp demuxer (rtsp_demuxer
#      needs http_protocol + rtpdec, http_protocol needs tcp_protocol,
#      tcp/udp_protocol both need network -- configure:3933-4058).
#      `--disable-everything` + `--disable-autodetect` is enough on its
#      own; do not additionally pass `--disable-network`.
#
# Verification performed after every successful build (not just "it
# compiled"): a real string-level symbol scan of the installed DLLs for
# h264_nvenc/hevc_nvenc/h264_nvdec/hevc_nvdec/rtsp/scale_cuda/
# hwupload_cuda/hwdownload, AND a real link-time smoke test (compiling
# and linking a tiny .c file that calls avcodec_find_encoder_by_name,
# avfilter_get_by_name, av_find_input_format, av_guess_format against the
# produced prefix with the SAME zig cc that will eventually link go2rtc's
# own internal/nvenc media.c) -- both steps are re-run by this script itself, see the
# bottom. "make succeeded" alone was not treated as sufficient evidence
# in earlier drafts of this recipe; do not regress that.
#
# 2026-09-26 (PLAN_NATIVE_PLAYBACK.md 第一步/1b): added AAC decode + Opus
# encode to both configure invocations below (`--enable-decoder=...,aac`,
# `--enable-parser=...,aac`, `--enable-encoder=...,opus`) plus
# `--enable-swresample`, which was not enabled AT ALL before this (only
# `--enable-swscale`, the pixel/video scaler -- a completely different
# library from swresample, the audio sample-rate/format/channel-layout
# converter this needs). This is for `internal/audiotranscode` (go2rtc
# fork): decode the camera's AAC audio in-process and re-encode it as Opus
# so a WebRTC viewer can get live sound (WebRTC cannot carry AAC). Two
# things this script does NOT do, because they are runtime AVOption/API
# choices in `internal/audiotranscode/media_cgo.go`'s C code, not configure
# flags: (1) FFmpeg's native Opus encoder only accepts 48kHz, so the camera's
# real 16kHz mono audio must be resampled up first (swresample, enabled
# above, does the actual conversion at encode time) -- this script only
# makes swresample and the encoder available, it does not wire them
# together; (2) the native Opus encoder additionally refuses to open at all
# unless the caller sets `strict_std_compliance = FF_COMPLIANCE_EXPERIMENTAL`
# on its AVCodecContext -- again a call `media_cgo.go` makes when it opens
# the encoder, not something expressible in a configure flag.

set -euo pipefail

WORKDIR="${GO2RTC_FFMPEG_BUILD_DIR:-${CAMD_FFMPEG_BUILD_DIR:-$HOME/go2rtc-ffmpeg-build}}"
ZIG_VERSION="0.13.0"          # matches build-windows-wheel.ps1's pinned zig-windows-x86_64-0.13.0
NV_HEADERS_TAG="n12.2.72.0"   # PLAN_CAMERA.md §6.2.1 -- <= .11's driver NVENCAPI cap of 12.2 (§2.6)
FFMPEG_SRC_COMMIT="fc219f5"   # documented pin: "PeachObj FFmpeg release/8.1 full source tree
                               # (short history, with NVDEC/CUDA patches)" -- verify with
                               # `git log -1 --format=%s` after checkout matches this description;
                               # the repo's default branch HEAD moves past this pin over time.
FFMPEG_SRC_REPO="https://github.com/Ironboxplus/peachobj-ffmpeg-runtime.git"

mkdir -p "$WORKDIR"
cd "$WORKDIR"

# --- 1. Zig (the cross C/C++ compiler+linker for the whole build) -----
ZIG_DIR="$WORKDIR/toolchain/zig-linux-x86_64-$ZIG_VERSION"
if [ ! -x "$ZIG_DIR/zig" ]; then
    mkdir -p "$WORKDIR/toolchain"
    curl -sL -o "$WORKDIR/toolchain/zig.tar.xz" \
        "https://ziglang.org/download/$ZIG_VERSION/zig-linux-x86_64-$ZIG_VERSION.tar.xz"
    tar xf "$WORKDIR/toolchain/zig.tar.xz" -C "$WORKDIR/toolchain"
fi
"$ZIG_DIR/zig" version

# --- 2. The zig-cc-wrapper.sh workaround (gotcha #2 above) -------------
# Kept as a checked-in file alongside this script (deploy/go2rtc-ffmpeg/
# zig-cc-wrapper.sh) rather than generated inline, so it can be read,
# diffed, and reasoned about on its own.
WRAPPER="$WORKDIR/toolchain/zig-cc-wrapper.sh"
cp "$(dirname "$0")/zig-cc-wrapper.sh" "$WRAPPER"
sed -i "s#ZIG=.*#ZIG=$ZIG_DIR/zig#" "$WRAPPER"
chmod +x "$WRAPPER"

# --- 3. FFmpeg source (the submodule's upstream, cloned fresh here so
#        this script never touches agriculture's own checkout) --------
SRC_DIR="$WORKDIR/src"
if [ ! -d "$SRC_DIR/.git" ]; then
    git clone "$FFMPEG_SRC_REPO" "$SRC_DIR"
fi
git -C "$SRC_DIR" fetch --unshallow 2>/dev/null || git -C "$SRC_DIR" fetch --all
git -C "$SRC_DIR" checkout "$FFMPEG_SRC_COMMIT"
# Gotcha #3 above, and wider than it says: the pinned commit's tree has NO
# 100755 entries at all (measured 2026-09-26, `git ls-tree -r fc219f5`),
# so `configure` itself is not executable on a fresh clone either.
chmod +x "$SRC_DIR/configure" "$SRC_DIR/compat/windows/makedef" "$SRC_DIR"/ffbuild/*.sh

# --- 4. nv-codec-headers (ffnvcodec) -----------------------------------
NVHDR_DIR="$WORKDIR/nv-codec-headers"
NVHDR_PREFIX="$WORKDIR/nv-headers-prefix"
if [ ! -d "$NVHDR_DIR/.git" ]; then
    git clone --branch "$NV_HEADERS_TAG" --depth 1 \
        https://github.com/FFmpeg/nv-codec-headers.git "$NVHDR_DIR"
fi
make -C "$NVHDR_DIR" install PREFIX="$NVHDR_PREFIX"

# --- 5. configure + build ----------------------------------------------
OBJDIR="$WORKDIR/objdir"
PREFIX="$WORKDIR/prefix-zig"
mkdir -p "$OBJDIR"
cd "$OBJDIR"
PKG_CONFIG_PATH="$NVHDR_PREFIX/lib/pkgconfig" "$SRC_DIR/configure" \
    --prefix="$PREFIX" \
    --pkg-config=pkg-config \
    --target-os=mingw32 --arch=x86_64 --enable-cross-compile \
    --cross-prefix=x86_64-w64-mingw32- \
    --cc="$WRAPPER cc" \
    --cxx="$WRAPPER c++" \
    --enable-shared --disable-static --disable-programs --disable-doc --disable-debug \
    --disable-autodetect --disable-everything \
    --enable-avcodec --enable-avutil --enable-avformat --enable-avfilter --enable-swscale --enable-swresample \
    --enable-protocol=rtp,udp,tcp,http --enable-demuxer=rtsp \
    --enable-decoder=h264,hevc,aac --enable-parser=h264,hevc,aac \
    --enable-ffnvcodec --enable-cuda --enable-cuvid --enable-nvdec \
    --enable-hwaccel=h264_nvdec,hevc_nvdec \
    --enable-encoder=h264_nvenc,hevc_nvenc,opus --enable-nvenc \
    --enable-cuda-llvm --enable-filter=scale_cuda,scale,hwupload_cuda,hwdownload,format \
    --extra-cflags="-I$NVHDR_PREFIX/include"

make -j"$(nproc)"
make install

# --- 6. Verification (not optional -- see the long comment above) -----
"$(dirname "$0")/tests/verify-ffmpeg-runtime.sh" "$PREFIX" "$WRAPPER"

# --- 7. Package + pin --------------------------------------------------
ARTIFACT="$WORKDIR/go2rtc-ffmpeg-runtime-windows-x64.tar.gz"
tar czf "$ARTIFACT" -C "$PREFIX" bin include lib
echo "=== artifact ==="
sha256sum "$ARTIFACT"
echo "Record this hash in deploy/go2rtc-ffmpeg/README.md before shipping the artifact to .11."

# --- 8. Second, STATIC prefix (parallel artifact, not a replacement) ----
#
# Historical note: this static prefix was originally built for two
# consumers -- the now-retired camd service (which linked the SHARED
# prefix from section 5/7 above) and an earlier go2rtc plan (PLAN_GO2RTC.md
# WP0/WP3) that wanted FFmpeg *embedded* in the binary instead, for a
# reason that is not about size:
#
#   Windows resolves implicitly-linked DLLs at PROCESS START. A go2rtc.exe
#   that links avcodec-62.dll therefore does not "fail that one stream"
#   when a DLL is missing -- it fails to launch at all, taking every other
#   camera, the RTSP server and the API down with it. go2rtc today is a
#   self-contained single file and that property is worth keeping.
#   Static linking removes the failure mode entirely rather than handling
#   it, and means one binary instead of a pure-Go/cgo pair.
#
# That embedded-static plan was itself later superseded: WP-A
# (PLAN_ENCODER_REBUILD.MD "WP-A 构建配方") replaced hard constraint 5
# (static linking) with hard constraint 8 (DLL dynamic linking, "不得回退")
# -- go2rtc's current build links the SHARED prefix from section 5/7, same
# as camd used to. This static-prefix section is kept because deleting a
# working, still-verified build path is a bigger call than this cleanup's
# scope (renaming/removing camd references); confirm against
# PLAN_ENCODER_REBUILD.MD's current status table before relying on it.
#
# Everything below is the same configure line as section 5 with exactly
# one flag pair flipped. Do not "deduplicate" the two by templating the
# argument list -- the flags are the single most-reviewed thing in this
# file (see gotchas #1/#2 at the top).
#
# Measured on .88, 2026-09-09: 131s wall, 35 MB of .a, and linking
# camd's own internal/media (retired, see git history) against it produced
# a 33,036,288-byte PE32+ versus 24,960,000 for the shared build -- i.e.
# embedding FFmpeg costs about +8.1 MB.
OBJDIR_STATIC="$WORKDIR/objdir-static"
PREFIX_STATIC="$WORKDIR/prefix-zig-static"
mkdir -p "$OBJDIR_STATIC"
cd "$OBJDIR_STATIC"
PKG_CONFIG_PATH="$NVHDR_PREFIX/lib/pkgconfig" "$SRC_DIR/configure" \
    --prefix="$PREFIX_STATIC" \
    --pkg-config=pkg-config \
    --target-os=mingw32 --arch=x86_64 --enable-cross-compile \
    --cross-prefix=x86_64-w64-mingw32- \
    --cc="$WRAPPER cc" \
    --cxx="$WRAPPER c++" \
    --disable-shared --enable-static --disable-programs --disable-doc --disable-debug \
    --disable-autodetect --disable-everything \
    --enable-avcodec --enable-avutil --enable-avformat --enable-avfilter --enable-swscale --enable-swresample \
    --enable-protocol=rtp,udp,tcp,http --enable-demuxer=rtsp \
    --enable-decoder=h264,hevc,aac --enable-parser=h264,hevc,aac \
    --enable-ffnvcodec --enable-cuda --enable-cuvid --enable-nvdec \
    --enable-hwaccel=h264_nvdec,hevc_nvdec \
    --enable-encoder=h264_nvenc,hevc_nvenc,opus --enable-nvenc \
    --enable-cuda-llvm --enable-filter=scale_cuda,scale,hwupload_cuda,hwdownload,format \
    --extra-cflags="-I$NVHDR_PREFIX/include"

make -j"$(nproc)"
make install

# --- 9. Static verification --------------------------------------------
#
# tests/verify-ffmpeg-runtime.sh cannot be reused here: it greps the
# installed DLLs' string tables, and a static prefix has no DLLs. The
# equivalent check on archives is nm(1) against the real symbol table,
# which is strictly better evidence than a string match anyway.
#
# One trap, hit while developing this: `nm ... | grep -c "ff_$s"` reports
# 0 for hwupload_cuda even though the filter IS built, because the actual
# symbol is `ff_vf_hwupload_cuda` -- the `vf_` infix. Match the object
# file name too rather than guessing symbol spellings.
echo "=== static symbol scan (nm on the archives, not strings on DLLs) ==="
static_fail=0
for sym in h264_nvenc hevc_nvenc h264_nvdec hevc_nvdec scale_cuda hwupload_cuda rtsp; do
    n=$(nm -A --defined-only "$PREFIX_STATIC"/lib/*.a 2>/dev/null | grep -c "$sym" || true)
    if [ "$n" -eq 0 ]; then
        echo "  MISSING: $sym"
        static_fail=1
    else
        echo "  ok: $sym ($n symbols)"
    fi
done
[ "$static_fail" -eq 0 ] || { echo "static prefix is missing required symbols"; exit 1; }

# --- 10. Package the static prefix -------------------------------------
# No bin/ here: a static prefix installs archives into lib/ and ships no
# DLLs, which is the entire point.
ARTIFACT_STATIC="$WORKDIR/go2rtc-ffmpeg-runtime-windows-x64-static.tar.gz"
tar czf "$ARTIFACT_STATIC" -C "$PREFIX_STATIC" include lib
echo "=== static artifact ==="
sha256sum "$ARTIFACT_STATIC"
echo "Record this hash in deploy/go2rtc-ffmpeg/README.md alongside the shared one."
