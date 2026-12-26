# nvenc deploy-time smoke test (`.11`)

WP3b (PLAN_GO2RTC.md) built and statically linked this package's cgo path on
`.88`, but `.88` is a Linux box cross-compiling *for* Windows -- it cannot
execute the artifact, and it has no NVIDIA GPU/driver even if it could. Every
check below is therefore **unverified until run on `.11`**. This file is the
list of what to run there and what a pass/fail looks like for each step, so
verification doesn't depend on remembering the plan by heart under deploy
pressure.

## 0. Before you start

- `.11` needs `nvEncodeAPI64.dll`, `nvcuda.dll`, `nvcuvid.dll` resolvable at
  runtime (an NVIDIA driver install) -- these are loaded at runtime, not
  linked in, by design (PLAN_GO2RTC.md's 静态链接配方 note, confirmed again
  on this build: `strings` on the `.88`-built exe lists all three by name but
  zero `av*.dll`/`sw*.dll`).
- Deploy the exact artifact built and evidenced in the WP3b report (or a
  rebuild via the identical recipe) -- not a dev build with a different tag
  set. `-tags nvenc` is required; without it `stub.go`'s handler runs instead
  and every step below will fail at step 2 with "not implemented yet" (or
  whatever stub.go's current placeholder error text is) rather than the
  failure modes described here.

## 1. Config

Add an `nvenc:` source to `.11`'s `go2rtc.yaml`, e.g.:

```yaml
nvenc:
  floor_bps: 500000
  ceiling_bps: 12000000
  loop_interval_ms: 1000

log:
  # references/go2rtc's own internal/app/log.go: `modules["level"]` defaults
  # to "info" (log.go:110), and GetLogger(module) only checks for a
  # per-module override in this same map (log.go:19), so without this line
  # step 2's pass signal below -- logged at Debug() -- never reaches the log
  # at all, on a fully successful open exactly as much as on a failed one.
  # This must be in place BEFORE the restart in step 2, not added after a
  # confusing "the line never appeared" result.
  nvenc: debug

streams:
  cam1_nvenc: "nvenc:rtsp://127.0.0.1:8554/cam1#bitrate=4000000#fps=25#gop=50#codec=h265#rc=VBR"
```

(`nvenc:` top-level block is optional -- Init() defaults to the values shown
above if omitted. `#bitrate=` is the one required URL parameter; see
`url.go`'s `parseNvencURL` doc comment for the full key list. The `log:`
block is NOT optional for this checklist to be able to observe step 2 at
all, though go2rtc runs fine without it.)

The source RTSP URL should point at whatever `.11` already uses to reach the
camera today (i.e. the same URL formerly fed to the now-retired `camd`, or to
go2rtc's own existing rtsp producer for that camera).

## 2. Encoder session opens

Restart go2rtc. Check its log for:

```
[nvenc] opened encoder source=... codec=... bitrate=...
```

(`nvenc.go`'s `nvencHandle`, logged once `pkgnvenc.Open(src)` succeeds --
i.e. after `Media.Open`/`media_open_with_options` returned `MEDIA_OK` *and*
the producer's own probe found a valid SPS, so this line alone already
confirms more than just "the C call didn't error.")

**Fail modes to distinguish, since they look similar from outside:**
- Log line never appears + process log shows an error before it → `Open`
  failed (bad RTSP URL, no NVENC-capable GPU visible, driver not installed,
  wrong `#codec=`/`#rc=` combination for this GPU's capability set). Check
  stderr too -- `media_cgo.go`'s doc comment on `Open`'s error path notes
  open failures have no live `Media` to call `media_last_error` on, so any
  extra diagnostic only exists on the C side's own stderr output, not in the
  Go-level error string.
- Log line appears, then the stream immediately looks dead to viewers →
  probe succeeded (an SPS came through) but the encode loop itself is
  failing continuously. Check `GET /api/streams?src=cam1_nvenc` (see step 3)
  for whether byte counters move at all.

## 3. AUs actually flow

`GET http://<.11>:1984/api/streams?src=cam1_nvenc` (adjust host/port to
`.11`'s actual API bind). Confirm:
- A producer entry exists with `"format": "nvenc"`.
- Polling this endpoint twice, a few seconds apart, shows growing byte/packet
  counters once at least one consumer is attached (this producer, like every
  other lazy go2rtc producer, may not pull frames with zero consumers --
  attach a viewer first, see step 4, then poll).

This confirms access units are reaching `core.Connection`'s own accounting,
i.e. `mediaAUSource.NextAU` is being called and returning real data --
without needing a live viewer to eyeball video.

## 4. End-to-end viewer (WHEP)

Open the dashboard's live-preview tile pointed at this stream (or hit the
WHEP endpoint directly: `POST /api/webrtc?src=cam1_nvenc` with
`Content-Type: application/sdp`, matching what
`camera-live-preview.tsx`/`live-whep-session.ts` already do against go2rtc
(formerly against the now-retired camd) -- WHEP is the only production
consumer path per WP4's own finding, this file inherits that fact rather
than re-deriving it).

**Pass:** video renders, matches the source camera's live picture.

If it renders garbled or never produces a first frame: this is most likely
an SPS/level or codec mismatch between what `nvencHandle` told the encoder
to produce (`#codec=`/`OutWidth`/`OutHeight`) and what the browser's decoder
accepts -- not a WP3b wiring bug per se, but worth ruling out before
assuming the pipeline itself is broken.

## 5. `RequestIDR` produces a real IDR

**Direct check first, now that one exists** (this used to be the gap this
file's earlier revision flagged -- closed in the same round as this
checklist, see `pkg/nvenc/source.go`'s `Stats.ControlIDRRequests` doc comment for
the full reasoning): `GET /api/streams?src=cam1_nvenc` and read
`.stats.control_idr_requests`. It comes straight from `media.c`'s
`stats.control_idr_requests` counter (`media.c:833`), incremented *inside
the C layer at the point the request is queued* -- so a value that
increases after you force a PLI is direct proof the chain (viewer PLI →
`Conn.OnPLI` → `IDRLimiter` → `KeyframeRequester` → this encoder) is
actually connected, not indirect inference.

**Procedure:**
1. Note the current `.stats.control_idr_requests` value.
2. With a viewer attached (step 4), force a real PLI -- Chrome DevTools
   Network throttling to induce packet loss for a few seconds, or simply
   close and reopen the viewer tile (a fresh WHEP session's decoder
   commonly PLIs if its first packets aren't a keyframe).
3. **Pass:** `.stats.control_idr_requests` increased by at least 1.

**Corroborating (not primary) check:** video should also visibly
recover/resync shortly after. Do NOT treat picture recovery alone as pass
evidence -- `FORK.md` §2's measured table records the exact false-positive
this project has already been burned by once: a viewer's picture recovering
at `t=7` because the *camera* emitted its own scheduled IDR, while every PLI
was in fact being silently dropped unread the whole time. The counter is
what tells those two cases apart; the picture recovering does not.

If `.stats.control_idr_requests` does NOT increase but the picture still recovers:
that is exactly the FORK.md §2 false-positive pattern re-occurring here --
treat it as `Conn.OnPLI` not reaching this encoder (check the WHEP wiring
WP4's report already covers) even though it looks fine to a viewer.

## 6. `SetBitrate` moves the actual output rate

**Direct check:** `GET /api/streams?src=cam1_nvenc`, read
`.stats.control_bitrate_updates` (from `media.c`'s `control_bitrate_updates`,
`media.c:823`) and `.stats.requested_bitrate_bps` (the actual bps value
most recently handed to `SetBitrate` -- tracked on the Go side in
`mediaAUSource`, since the C ABI only counts calls, it has no getter for
the last value; see that field's doc comment in `source.go`). Poll this
alongside whatever `.11` reports as the GCC/REMB estimate for the same
viewer (`Feedback().TargetBitrate` if that is surfaced anywhere client-side
today) -- having both numbers side by side is what turns "why didn't it
downgrade" into one HTTP GET instead of a debugging session.

**Procedure:**
1. Note the current `.stats.control_bitrate_updates` and `.stats.requested_bitrate_bps`.
2. With a viewer attached, throttle its downlink bandwidth (Chrome DevTools
   "Slow 3G"-style profile, or an actual network-level cap if testing over
   `.11`'s real WAN path) enough to move the GCC estimate down by more than
   15% for more than 3 seconds -- `pkg/control.BitrateController`'s own
   dead-band (PLAN_GO2RTC.md WP4), below which it intentionally does *not*
   react, so a smaller/shorter throttle will look like a false negative.
3. **Pass:** `.stats.control_bitrate_updates` increases, and the new
   `.stats.requested_bitrate_bps` is lower than before, within roughly one
   `loop_interval_ms` tick (default 1000ms) of the dead-band condition being
   met.

**Corroborating (not primary) check:** `chrome://webrtc-internals` (or
equivalent) inbound-rtp `bytesReceived` rate for this stream should also
visibly drop after `requested_bitrate_bps` drops, and rise again within the
same order of magnitude after removing the throttle. Note
`requested_bitrate_bps` is the *requested* value, not confirmed-applied --
`media_set_bitrate`'s own contract only guarantees it lands on the next
encoded frame (media.h), so expect at most one frame of lag between this
counter changing and the client-observed rate actually following.

## 7. What this smoke test does NOT cover

- Multi-viewer bitrate arbitration (`CollectEstimates` taking the min across
  viewers, not the average) -- needs ≥2 concurrent viewers with genuinely
  different bandwidth caps to observe; worth doing once but not blocking for
  a first deploy.
- Producer reconnect (`streams.Producer.reconnect()`, e.g. after a brief
  RTSP drop from the camera side) correctly rebinding the lazily-discovered
  `Loop` to the new producer instance instead of leaving stale calls aimed
  at a dead encoder (`loop.go`'s `lazyLookup` staleness re-verification) --
  this has a real unit test (`TestLazyLookup_...Reconnect...` in
  `loop_test.go`) but no `.11` end-to-end equivalent in this checklist yet.
  If you want to exercise it: restart the upstream RTSP source (or briefly
  block it at the network level) while a viewer is attached, and repeat
  steps 5/6 afterward to confirm control still reaches the *new* encoder
  instance.
