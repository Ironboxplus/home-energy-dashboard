# go2rtc-ffmpeg — the FFmpeg runtime go2rtc's fork links against

This directory is the **build/deploy-side** recipe for the FFmpeg Windows
dev prefix that `apps/go2rtc`'s fork links dynamically (`PLAN_GO2RTC.md`
hard constraint 8: "FFmpeg 以 DLL 动态链接、进程内调用"). It is what makes
`internal/nvenc` (in-process RTSP → NVDEC → optional `scale_cuda` →
NVENC, feeding the `nvenc:` stream scheme) and `internal/audiotranscode`
(in-process AAC decode → swresample → Opus encode, feeding the
`audiotranscode:` stream scheme, PLAN_NATIVE_PLAYBACK.md 第一步/1b) possible
without a subprocess `ffmpeg.exe` anywhere in the loop — hard constraint 7
("禁止子进程 ffmpeg 编码，永久禁用") depends on this prefix existing.

**History**: this recipe and directory (`build-ffmpeg-runtime.sh`,
`zig-cc-wrapper.sh`, `tests/verify-ffmpeg-runtime.sh`) were originally built
for `camd`, a standalone WHEP/NVENC service (PLAN_CAMERA.md §8 阶段A). camd
has since been retired and deleted from the repo (`git rm -r apps/camd`,
2026-09-26 cleanup — see git history and JOURNAL.md); its functionality was
folded into this go2rtc fork (`internal/nvenc`, `internal/webrtc/whep.go`,
`pkg/control`, `internal/audiotranscode`). This directory used to be
`deploy/camd/` and was moved here (`git mv`) as part of that same cleanup.
Nothing on the production hosts runs camd any more — `go2rtc.exe` is the
only consumer of the prefix this script produces.

## What this produces

`build-ffmpeg-runtime.sh` cross-compiles (on `.88`, via Zig — see the
script's own header comment for why Zig and not `.88`'s system mingw) a
`--disable-everything` FFmpeg build carrying exactly what go2rtc's in-process
producers need and nothing else:

- `h264_nvenc`/`hevc_nvenc` (encode), `h264_nvdec`/`hevc_nvdec` (decode) —
  `internal/nvenc`.
- The `rtsp` demuxer and `rtp`/`udp`/`tcp`/`http` protocols — both producers
  pull from go2rtc's own loopback RTSP re-stream, never the camera directly.
- `scale_cuda`/`hwupload_cuda`/`hwdownload` (GPU-resident scaling) —
  `internal/nvenc`'s optional resize path.
- `aac` decode + `opus` encode + `swresample` (audio resample) —
  `internal/audiotranscode`'s AAC→Opus live-sound path
  (PLAN_NATIVE_PLAYBACK.md 第一步/1b; WebRTC cannot carry AAC, and FFmpeg's
  native Opus encoder only accepts 48kHz so the camera's real 16kHz mono
  audio has to be resampled up first).

It produces **two parallel prefixes**, not one, from the same pinned FFmpeg
source (`Ironboxplus/peachobj-ffmpeg-runtime`, see the script for the exact
commit pin):

| Prefix | Form | Status |
|---|---|---|
| `prefix-zig` (shared/DLL: `bin/*.dll` + import libs) | dynamic | **current** — this is what go2rtc's WP-A build links against (see below) |
| `prefix-zig-static` (`.a` archives only) | static | kept for the build path it was originally verified against; go2rtc's *current* build links the shared prefix instead (WP-A superseded an earlier static-linking plan — see `PLAN_ENCODER_REBUILD.MD` §1 hard constraint 8, "取代旧约束 5（静态链接），不得回退"). Confirm against that file's status table before relying on this prefix for anything new. |

Both are verified the same way (`tests/verify-ffmpeg-runtime.sh` for the
shared prefix: a real `grep -a` symbol scan of the installed DLLs plus a
real link-time smoke test; an `nm` symbol scan for the static archives,
done inline by `build-ffmpeg-runtime.sh` itself) — "make succeeded" alone is
never treated as sufficient evidence. See the two scripts' own header
comments for the full gotcha list (pkg-config binary naming on `.88`, the
two GNU-ld-only linker flags LLD's MinGW driver rejects, `compat/windows/
makedef` losing its executable bit, `--disable-network` silently also
killing rtsp/rtp/tcp/udp).

## Building

Not on `.11` — it has no build toolchain and shouldn't get one just for
this (same rationale as `apps/go2rtc` itself, see `deploy/camera-go2rtc/
README.md`). On `.88`:

```bash
# Needs curl/git/pkg-config/x86_64-w64-mingw32-{gcc,ar,nm,dlltool} + nasm;
# Zig is downloaded by the script itself into $GO2RTC_FFMPEG_BUILD_DIR/toolchain.
GO2RTC_FFMPEG_BUILD_DIR=~/go2rtc-ffmpeg-build ./build-ffmpeg-runtime.sh
```

(`CAMD_FFMPEG_BUILD_DIR` is still accepted as a fallback for the same
variable, for anyone with an existing script/notes still using the old
name — but `GO2RTC_FFMPEG_BUILD_DIR` is the current one.)

Output lands in `$GO2RTC_FFMPEG_BUILD_DIR/prefix-zig/` (headers +
`.lib` import libs in `bin/` + `.dll.a` in `lib/` + the DLLs themselves in
`bin/`), packaged as `go2rtc-ffmpeg-runtime-windows-x64.tar.gz` at the
top of `$GO2RTC_FFMPEG_BUILD_DIR`. The script's own last step runs
`tests/verify-ffmpeg-runtime.sh` and exits non-zero rather than shipping a
prefix that built but is quietly missing a symbol.

## How go2rtc is built against it

Owned by `PLAN_ENCODER_REBUILD.MD` §"WP-A 构建配方" — that file is the one
source of truth for the exact `CGO_CFLAGS`/`CGO_LDFLAGS`/build-tag
invocation; this file does not repeat it and will drift if it tries. In
short: `CGO_ENABLED=1 -tags nvenc` (add `-tags audiotranscode` for live
sound), `CC`/`CXX` pointed at `zig-cc-wrapper.sh`, `CGO_CFLAGS=-I$P/include`,
`CGO_LDFLAGS=-L$P/bin ...` where `$P` is `prefix-zig` above — **`-L` must
point at `bin/`, not `lib/`** (the import libraries LLD's `paths_first`
policy actually recognizes live in `bin/`; `lib/` only has `.dll.a`, which
it does not).

What ships alongside the built `go2rtc.exe` (the DLL manifest, which DLLs
are actually in the load closure vs. present-but-unused, and the two
failure modes when a DLL is missing vs. when the NVIDIA runtime is missing)
is `deploy/camera-go2rtc/README.md`'s job ("What ships alongside the
`.exe`" section) — that file is the single authority for the deploy-time
manifest; this one owns the build recipe.

## Layout

```
deploy/go2rtc-ffmpeg/                FFmpeg prefix build recipe (this directory)
├── build-ffmpeg-runtime.sh          Builds both prefixes (shared + static), verifies, packages
├── zig-cc-wrapper.sh                Strips two GNU-ld-only flags LLD's MinGW driver rejects
└── tests/
    └── verify-ffmpeg-runtime.sh     Real symbol scan + real link-time smoke test (shared prefix)

apps/go2rtc/internal/nvenc/          Consumer: in-process NVDEC/scale_cuda/NVENC (media.c/media.h/media_cgo.go)
apps/go2rtc/internal/audiotranscode/ Consumer: in-process AAC decode / Opus encode (audio.c/audio.h/audio_cgo.go)
```

The packaged `.tar.gz` artifacts never go into this repo (same convention
as `vendor/ffmpeg-peach-runtime`) — they are build products, transferred by
hand to `.11` alongside `go2rtc.exe`. Record each artifact's SHA-256 here
before shipping it.
