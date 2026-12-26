#!/bin/bash
# Thin wrapper around `zig cc/c++ -target x86_64-windows-gnu` for the go2rtc
# fork's FFmpeg prefix cross-compile (originally PLAN_CAMERA.md §8 阶段A for
# the now-retired camd service, see git history; now PLAN_ENCODER_REBUILD.MD
# "WP-A 构建配方"): Zig, not .88's mingw, to avoid maintaining two ABIs
# against the Go/cgo side which also uses zig cc -- see
# build-windows-wheel.ps1:82 in agriculture).
#
# Invoked as: zig-cc-wrapper.sh cc|c++ <rest of normal cc/ld args>
# (build-ffmpeg-runtime.sh copies this file and rewrites the ZIG= line
# below to point at the actual downloaded zig binary -- do not hardcode
# a path here that only exists on one machine.)
#
# FFmpeg's own configure (compat/windows section, mingw32 target) bakes in
# two GNU-binutils-ld-specific flags that LLD's MinGW driver (what zig cc
# uses) does not implement ("error: unsupported linker arg: ..."):
#   - LDEXEFLAGS: -Wl,--pic-executable,-e,mainCRTStartup (configure:6181,
#     unconditional whenever debug is disabled -- not gated by any
#     check_ldflags capability probe; only affects configure's own
#     internal test executables here since --disable-programs is set, but
#     it made every test_ld-based feature probe a false negative)
#   - SHFLAGS: -Wl,--disable-auto-image-base (configure:~6167, used for
#     every real shared-library link -- a GNU-ld ASLR base-address
#     collision heuristic, not required for correctness; LLD/the PE
#     loader still relocates via the image's relocation table)
# We cannot patch FFmpeg's configure (references/go2rtc/FFmpeg/Movi
# sources are off-limits); stripping just these two sub-flags here, while
# keeping the meaningful -e,mainCRTStartup entry-point override, is the
# same class of workaround as passing extra flags via --cc=.
set -euo pipefail
ZIG=/home/arc/go2rtc-ffmpeg-build/toolchain/zig-linux-x86_64-0.13.0/zig
mode="$1"; shift
args=()
for a in "$@"; do
    case "$a" in
        -Wl,--pic-executable,-e,_mainCRTStartup) args+=("-Wl,-e,_mainCRTStartup") ;;
        -Wl,--pic-executable,-e,mainCRTStartup)  args+=("-Wl,-e,mainCRTStartup") ;;
        -Wl,--disable-auto-image-base) ;; # drop: no LLD MinGW equivalent, advisory only
        *) args+=("$a") ;;
    esac
done
exec "$ZIG" "$mode" -target x86_64-windows-gnu "${args[@]}"
