# go2rtc fork

This is a maintained fork of [AlexxIT/go2rtc](https://github.com/AlexxIT/go2rtc), not a
vendored copy. It is expected to diverge; `camd` (a standalone WHEP/NVENC service) was
folded into it rather than kept as a second process — see "Why a fork" below. camd
itself has since been retired (deleted from the repo, `git rm -r apps/camd`); every
`apps/camd/...` path in this document is provenance for where a piece of code or a
design decision was ported from, not a path that still exists — see git history for
the original source.

## Base

| | |
|---|---|
| Upstream | `https://github.com/AlexxIT/go2rtc.git` |
| Base commit | `c245815` ("Merge pull request #2349 from seydx/camera.ui") |
| Relative to releases | `origin/master`, 1 commit ahead of `v1.9.14` |
| Exported | 2026-09-09, via `git archive HEAD` (tree only, no upstream history) |

A read-only checkout of that same commit is kept at `references/go2rtc` (gitignored),
which is what to diff against when you need to know "did we change this, or is it
upstream's?":

```sh
diff -ru references/go2rtc/pkg/webrtc apps/go2rtc/pkg/webrtc
```

To pull upstream changes later: fetch in `references/go2rtc`, diff the two upstream
trees for the files we have touched, and apply by hand. The changed surface is small
and deep (MediaEngine, interceptors, the WebRTC consumer), so a blind merge is not
appropriate.

## Module path

The module is still `github.com/AlexxIT/go2rtc`. Renaming it would rewrite an import
line in ~400 files for no functional gain, and every rename conflicts with every future
upstream diff. It is not a claim of authorship; provenance is this file.

## Why a fork

The upstream architecture cannot express what this project needs, for reasons that are
structural rather than missing-feature:

- **Video handling is `exec ffmpeg` against fixed template strings**
  (`internal/ffmpeg/ffmpeg.go`), whose output is re-ingested over loopback RTSP
  (`-f rtsp {output}`). There is no feedback path into the encoder, and the templates
  hardcode profile/level (`-profile:v high`, and `pkg/h265/mpeg4.go`'s literal
  `profile-id=1`) regardless of what the viewer's offer said or what the camera
  actually sends.
- **No congestion control.** Nothing registers pion's `interceptor/pkg/cc` +
  `gcc.NewSendSideBWE`, so nothing ever computes a bandwidth estimate (fixed here —
  see below). Note this was *not* a negotiation gap: `transport-cc` and its header
  extension were already being offered, via `RegisterDefaultInterceptors`. See §3's
  caveat — the obvious diagnosis here is the wrong one.
- **No RTCP ingest on the send path** (fixed here — see below).

pion already provides every one of these pieces; upstream simply does not wire them up.
`apps/camd` already wires them correctly and is the reference for how each should look.

## Changes from upstream

### 1. pion bumped to the set `webrtc v4.2.20` pins

Upstream sat on `webrtc v4.2.3` / `interceptor v0.1.43`; `camd` was already on newer.
Converging them is a prerequisite for folding `camd` in. Note `pion/rtp v2.0.0` exists
but is a parallel line — `webrtc/v4` pins `rtp v1.10.5`, and that is what we use.
`turn` moved v4 → v5, which is safe here because go2rtc never imports it directly
(it arrives via `ice/v4`).

### 2. RTCP readers on outbound senders — `pkg/webrtc/conn.go`

**The bug.** pion binds each `RTPSender`'s RTCP path as a *pull-based*
`interceptor.RTCPReader` (`rtpsender.go`, `Send` → `BindRTCPReader`) and never pumps it
itself; the only readers are `RTPSender.Read`/`ReadRTCP`, which the application must
call. go2rtc called neither. Every RTCP packet a viewer sent therefore sat unread in the
SRTP buffer — including the feedback go2rtc advertises in every answer it writes
(`videoRTCPFeedback` lists `nack`, `nack pli`, `ccm fir`).

So `RegisterDefaultInterceptors`' NACK responder — which buffers outbound packets and
retransmits them on request — never saw a single NACK. **Retransmission was advertised
to every viewer and did not exist.**

**Measured, 2026-09-09**, real camera, real remote viewer, H.265 passthrough tier:

```
 t  bytesRecv  framesRecv  framesDecoded  pli  nack   video
 2     245968           0              0    0     8   0x0 rs=0
 3     506610           0              0    4    26   0x0 rs=0
 4     559688           0              0    9    41   0x0 rs=0
 5     604119           0              0   14    50   0x0 rs=0
 6     607474           0              0   19    59   0x0 rs=0
 7    1243305          29             21   19    61   2560x1440 rs=4
```

Bytes climb while `framesReceived` stays 0 — packets arrive but never assemble into a
frame, i.e. loss, not a picky decoder. The viewer asks for repair 78 times and is
answered zero times; the picture only returns at `t=7`, when the camera's next natural
IDR happens to arrive intact. On a lossier link it does not return at all. Reproduced
in 1 of 4 cold browser launches on a *good* link.

This also explains two things previously attributed to the browser: "Chrome works,
Brave doesn't" is a race on whether the first keyframe loses a packet, not a codec
capability difference; and "the 720p H.264 tier is always fine" is because a capped
1.5 Mbps 720p keyframe is small enough that the initial burst rarely loses anything.

**The fix.** Drain the RTCP stream of every sender (`startRTCPReaders`, started once at
`PeerConnectionStateConnected`). That alone restores retransmission, because the
responder is already registered and go2rtc's outbound packets already traverse the
interceptor chain (`Track.Bind` stores `context.WriteStream()`, pion's
`interceptorToTrackLocalWriter`), so its send-side buffer was always being filled.

Keyframe requests need one more hop, since nothing in `pkg/webrtc` can reach an encoder:
PLI/FIR are counted and surfaced via the optional `Conn.OnPLI` hook. Callers wiring it
**must** rate-limit — see `apps/camd/internal/control/idr.go`, which already solved this
(global interval plus a per-viewer early budget, added after a real incident where the
initial keyframe consumed the gate and the viewer's own recovery PLI was then dropped).

`Conn.Feedback()` (originally `Conn.FeedbackCounts()`, since extended by §3 below
to also carry TWCC/REMB counts and the GCC target bitrate) exposes the PLI and
NACK counters here; both were structurally always zero before this change, so a
non-zero reading is itself proof the RTCP path is live.

### 3. Send-side bandwidth estimation (GCC / transport-cc)

Files: `pkg/webrtc/api.go`, `pkg/webrtc/conn.go`, `pkg/webrtc/bwe_test.go`,
`internal/webrtc/webrtc.go`, `internal/webrtc/server.go`.

**What.** go2rtc had no congestion signal at all: nothing registered pion's
`interceptor/pkg/cc` + `gcc.NewSendSideBWE`, so the transport-wide feedback viewers
were already sending had no consumer. (`transport-cc` is absent from the explicit
`videoRTCPFeedback` table, which reads like the cause but is not one — see the
caveat at the end of this section.) This wires up the same stack `apps/camd` already runs
(`internal/whep/server.go`'s `newEgressAPI`): register the `cc` factory, then
`ConfigureTWCCHeaderExtensionSender`, then (unchanged) `RegisterDefaultInterceptors`.

`(*webrtc.API)` is now a thin wrapper around pion's `*webrtc.API` rather than a
type alias for it. The wrapper exists for one reason: pion's `cc` factory hands
back each new `BandwidthEstimator` through a registry-wide callback that carries
only an opaque id, with no way to tell which `PeerConnection` it belongs to. The
only fix is to serialize creation and capture the callback in between
(`API.createMu`) — `camd` solved the identical problem the identical way
(`internal/whep/server.go`'s `createMu` + `estimatorCapture`). `NewServerConn`
creates the `PeerConnection` and its `Conn` in one call so the captured estimator
can be attached to the `Conn` directly, instead of traveling through a side
channel. `NewPeerConnection` still exists on the wrapper (same signature as
pion's) so every existing call site in `pkg/{hass,nest,roborock,ring,tuya}` and
`internal/webrtc/{kinesis,milestone,openipc}.go` needed zero changes.

**Why the default pacer is `none`, not camd's `leaky_bucket`.** This is the one
place P2 deliberately does *not* copy camd, for reasons specific to this fork,
not taste:

1. camd's source rate is the thing being controlled (the in-process encoder's
   `SetBitrate` follows the estimate), so pacing has a source to smooth. go2rtc's
   passthrough tier forwards whatever bitrate the camera's own encoder chose —
   there is no throttle here to turn. Once the estimate drops below the camera's
   actual rate, a leaky bucket only ever fills.
2. `LeakyBucketPacer`'s queue has no upper bound and no drop policy
   (`leaky_bucket_pacer.go`'s `Write` is a bare `PushBack`); a source that stays
   above `target × 1.5` grows the queue and the latency behind it without limit.
3. `LeakyBucketPacer`'s pooled buffers are fixed at 1460 bytes. `Write` silently
   truncates any larger payload via `copy(*buf, payload)` but records the
   *original* length in `size`, so dequeuing does `(*next.payload)[:next.size]`
   against a 1460-byte buffer — an out-of-bounds panic waiting for a payload over
   MTU. go2rtc's video path repacketizes at 1200 bytes (`pkg/webrtc/consumer.go`),
   so nothing hits this today, but it is not a pacer this fork will default to.

`gcc.NewNoOpPacer()` (pion's own no-op implementation) is the default; set
`webrtc.bwe.pacer: leaky_bucket` to opt into camd's pacer once P3 makes the
source rate controllable and pacing has something to smooth.

**Visibility, not control.** `Conn.Feedback().TargetBitrate` is the live GCC
estimate in bits per second, surfaced through `Conn.MarshalJSON` (so every
webrtc connection in `/api/streams` carries
`"feedback":{"pli":..,"nack":..,"twcc":..,"remb":..,"target_bitrate":..}`).
Nothing consumes this number yet — a passthrough stream has no encoder to steer,
so there is no actuator until P3 lands. This is deliberately a measurement, not
a control loop.

**A caveat worth knowing before reading too much into SDP content:** the
`transport-cc` rtcp-fb line and its header extension can appear in a go2rtc
answer *even with `webrtc.bwe.disable: true`*. `NewServerAPI` still calls
`webrtc.RegisterDefaultInterceptors` unconditionally (as upstream always did),
and that pulls in pion's `ConfigureTWCCSenderWithOptions` for *receive*-side TWCC
report generation — which registers the very same header extension and mutates
every registered codec's `RTCPFeedback` to include `transport-cc`, independent of
whether our own `cc`/`gcc` interceptor is registered at all. Confirmed by probing
a from-scratch `MediaEngine` whose codec table never mentioned `transport-cc`:
the answer still carried both the rtcp-fb line and the extmap, from
`RegisterDefaultInterceptors` alone. So SDP content cannot be used to tell
whether send-side estimation is active; `Conn.Feedback().TargetBitrate` (or
`Conn.bwe == nil`) is the only reliable signal, and is what `bwe_test.go`'s
`TestBWEDisableRestoresUpstream` actually checks.

### 4. `KeyframeRequester` / `BitrateSetter` optional interfaces + `pkg/nvenc` (WP3a)

Files: `pkg/core/core.go`, `pkg/nvenc/source.go`, `pkg/nvenc/producer.go`,
`pkg/nvenc/producer_test.go`, `internal/nvenc/nvenc.go`, `internal/nvenc/stub.go`,
`internal/nvenc/stub_test.go`.

**What.** PLAN_GO2RTC.md WP3 was split into WP3a (no cgo, this section) and WP3b (cgo,
built on `.88`). WP3a is the cgo-free half: a `core.Producer` (`pkg/nvenc.Producer`) that
turns a pulled `AUSource` of encoded H.265 access units into the same AVCC +
`core.PayloadTypeRAW` shape `pkg/mpegts.Producer` already emits for its own embedded
H.264/H.265 streams — `pkg/mpegts/producer.go` is this package's template point for
point, down to reusing `annexb.EncodeToAVCC` for the Annex-B → AVCC conversion
(`pkg/mpegts/demuxer.go`'s `PES.GetPacket` does the identical call). `AUSource` is the
seam: WP3b's `internal/nvenc/media_cgo.go` (not yet built) adapts
`apps/camd/internal/media.Media` — the real NVENC/NVDEC pipeline — into it; this
package's own tests instead feed a fake `AUSource` real H.265 Annex-B bytes (a genuine
5-frame `libx265` sample under `pkg/nvenc/testdata/`), which is why the RTP-shape logic
already has full TDD coverage (100% of statements) on a machine with neither a cgo
toolchain nor a GPU.

`pkg/core/core.go` gains two OPTIONAL capability interfaces, `KeyframeRequester`
(`RequestIDR() error`) and `BitrateSetter` (`SetBitrate(bps int) error`) — method names
copied verbatim from `apps/camd/internal/media.Media`, not fresh coinages, so WP3b's
adapter needs no translation layer. Deliberately NOT added to `core.Producer` itself
(dozens of unrelated implementations would need a no-op method for no benefit); callers
reach them via type assertion, the same pattern `core.Info` already establishes.
`pkg/nvenc.Producer` implements both by forwarding to its `AUSource`, which is the whole
reason WP3a adds these now rather than waiting for WP4's control loop to need them.

**A bug found, not fixed, while building the round-trip test.** `pkg/h265.RTPDepay` does
not handle RFC 7798 aggregation packets (NAL type 48): its non-FU branch treats the
whole aggregated payload as one opaque NAL unit. `pkg/h265.RTPPay`'s own `Payloader`
defaults to `SkipAggregation: false`, so any access unit with 2+ small NAL units that
fit together under one packet — e.g. a typical H.265 keyframe's VPS+SPS+PPS — corrupts
on a `RTPPay` → `RTPDepay` round trip. Reproduced directly against this package's own
fixture: an IDR access unit round-tripped as NAL types `[48 39 20]` instead of the real
`[32 33 34 39 20]` — the parameter sets fused into one bogus type-48 blob, no error
anywhere. `pkg/nvenc/producer_test.go`'s round-trip test works around this by driving
`&h265.Payloader{SkipAggregation: true}` directly (the exact same exported type `RTPPay`
itself calls `Payload()` on) instead of going through the `RTPPay` convenience wrapper —
this is `pkg/h265/rtp.go`, shared upstream-adjacent code well outside WP3a's declared
file list, so it was reported rather than fixed in place.

**Scope of that bug, corrected on review (2026-09-10).** The code gap is real —
`rtp.go:95-98`'s `else` branch length-prefixes *any* non-FU payload, type 48 included,
with no aggregation case. But the `RTPPay` → `RTPDepay` pairing that exhibits it does
not occur in go2rtc: the two are opposite leaves of a pipeline, never chained. `RTPPay`
appears only on egress (`pkg/rtsp/consumer.go:156`, the WebRTC consumer); `RTPDepay`
only on ingress and on the mp4/mpegts consumers (`pkg/mp4/consumer.go:113`,
`pkg/mpegts/consumer.go:81`, `pkg/magic/keyframe.go:78`). No handler chain in one
process feeds one into the other — that pairing exists only on the test bench. So:

- The genuine exposure is **ingress**: a camera that itself emits aggregation packets
  would be mis-depayloaded. That is independent of `RTPPay` and of nvenc.
- **`pkg/nvenc`'s own path is unaffected.** It emits AVCC
  (`Version = h264.RTPPacketVersionAVC`), so the WebRTC consumer routes it through
  `RepairAVCC` → `RTPPay` and never touches `RTPDepay`.
- One real topology would hit it: go2rtc publishing to its own RTSP server while a
  second stream pulls `rtsp://127.0.0.1:8554/...` back in (an upstream-documented
  restream pattern). Not this deployment's topology, but worth remembering.

Still tracked under WP5 (PLAN_GO2RTC.md §4), but gated on evidence: capture real camera
RTP on `.11` and check whether type 48 actually appears on the wire. If it does, fixing
`RTPDepay` is required; if it does not, this is a known upstream defect pinned by a
regression test, not a delivery blocker.

### 5. Control-loop wiring: `pkg/control` + `internal/nvenc/loop.go` (WP4)

Files: `pkg/control/{bitrate,idr,target}.go` + tests, `internal/streams/stream.go`,
`internal/nvenc/loop.go` + `loop_test.go`, `internal/webrtc/webrtc.go`.

**What.** PLAN_GO2RTC.md WP4 is the control loop that turns the two pieces already in
place — every viewer's own GCC estimate (§3 above, `Conn.Feedback().TargetBitrate`) and
the encoder hooks WP3a added (`core.BitrateSetter`/`KeyframeRequester`) — into actual
`SetBitrate`/`RequestIDR` calls, with the deadband and rate-limiting `apps/camd` already
solved. `pkg/control` is a verbatim-logic port of `apps/camd/internal/control`
(`bitrate.go`'s >15%-and->=3s deadband, `idr.go`'s global 1s gate plus a **per-viewer
early budget of 3** — not a boolean; see that file's own doc comment for the 2026-09-08
incident this is required to keep pinned — and `target.go`, renamed from camd's
`viewers.go`, taking `min` not average across viewers). It has zero dependencies and is
fully unit-tested on its own (100% coverage), exactly like `pkg/nvenc` before it.

The wiring that actually reaches a live `*webrtc.Conn` and a live producer cannot live in
`pkg/control` (`pkg/` may not import `internal/`, and consumers hang off
`internal/streams.Stream`), so it lives in `internal/nvenc/loop.go` instead — that
package already owns the producer's lifecycle (WP3a/WP3b). `Loop.Tick` applies one
bitrate decision from a slice of estimates; `CollectEstimates` is the thin glue that
reads them off a real `*streams.Stream` (via the new `Stream.Consumers()` accessor —
`internal/streams/stream.go`'s only change, previously a private field with no
accessor); `Loop.OnPLI`/`ForgetViewer` wrap the `IDRLimiter`. `internal/streams/
stream_test.go` gained three tests for the new accessor, including one proving it
returns a defensive copy (the control loop's own ticker goroutine reads this
concurrently with `AddConsumer`/`RemoveConsumer` mutating the live slice from HTTP
handler goroutines — an aliased slice would be a real race, not a style nit).

**The registry — a design decision the plan's file table does not spell out.**
`internal/webrtc/webrtc.go` serves every stream type (RTSP relays, exec, WHIP producers
viewed over WebRTC, not just nvenc-encoded ones) and has no way to know which streams
even have an encoder behind them — but WP3b, which actually constructs the encoder
Producer and would naturally construct a `Loop` alongside it, is explicitly out of this
work package's scope (`internal/nvenc/nvenc.go` is WP3b's file). Resolved with a small
`map[*streams.Stream]*Loop` registry in `loop.go`: `Register`/`Unregister` are what WP3b
is expected to call once it builds a `Loop`; `HandlePLI`/`HandleDisconnect` are what
`webrtc.go`'s generic wiring calls unconditionally, looking the association up so it
never has to import `Loop` itself. Every stream today has nothing registered (nothing
calls `Register` until WP3b lands), so both functions are silent no-ops in production —
the same "wiring exists, nothing calls it yet" shape WP3a left `nvenc.go`/`stub.go` in.

**A real gap, reported rather than papered over: WHEP viewers are NOT wired.**
PLAN_GO2RTC.md WP4's file table lists `internal/webrtc/webrtc.go` as the only file to
wire `conn.OnPLI` into, and that is exactly what this submission does — `asyncHandler`
(WS) and `ExchangeSDP` (JSON/form/raw-SDP), both defined in that file. But WP1's own
polished production path, `internal/webrtc/whep.go`'s `whepCreate`, does **not** call
`ExchangeSDP` (see that function's own doc comment: it duplicates the negotiation steps
rather than sharing them, because `pkg/webrtc.Conn` already does most of what camd's bare
`*pion.PeerConnection` needed WHEP's own server.go to do) — so a viewer that connects
over true WHEP today gets `conn.OnPLI == nil`, meaning its PLIs are counted
(`Conn.Feedback().PLI`) but never reach the encoder.

**Fixed on review, 2026-09-10, and the severity above understates it: WHEP is not one
production path among several — it is the only one this project uses.** `server.go`
routes *every* `Content-Type: application/sdp` POST to `whepCreate` (its
`mediaType == MimeSDP` branch), and the dashboard's WHEP client posts exactly that for
both tiers (`apps/dashboard/src/features/camera/live-whep-session.ts` -- then still
`camd-whep-session.ts`, renamed since; see its `negotiate()` method -- used from
`camera-live-preview.tsx` at rung 0 *and* rung 1). So before this fix the entire control
loop below was unreachable in production, while every test covering it passed — because
those tests drive `asyncHandler`/`ExchangeSDP`, the two paths nothing actually calls.
That combination (green tests, dead feature) is the reason this is called out at length
rather than logged as a one-line follow-up.

`whepCreate` now makes the same two calls `asyncHandler`/`ExchangeSDP` do:
`nvenc.HandlePLI` on the `stream.AddConsumer` success path, `nvenc.HandleDisconnect` in
its `conn.Listen` Closed branch.

`internal/webrtc/whep_pli_test.go` pins it end to end — a real WHIP producer, a real
WHEP viewer over real HTTP, a real PeerConnection pair, and a real
`rtcp.PictureLossIndication` written by the viewer, asserting it reaches the encoder
target. Verified to fail with the wiring removed and pass with it in place, stable at
`-count=3`.

The companion disconnect test deliberately claims less: it asserts only that the Closed
branch runs (the consumer is dropped), because skipping `HandleDisconnect` leaks an
`IDRLimiter` map entry and a leaked map entry has **no** behavioural signature from
outside — a later viewer gets its own fresh entry either way. `control.IDRLimiter`
exposes no size accessor, and adding production API so a test could look inside would be
the wrong trade. An earlier draft of that test appeared to prove more by asking a *new*
viewer id for a keyframe; that assertion passes whether or not `Forget` ever ran, so it
proved nothing and stayed green with the wiring removed. Recorded because the failure
mode is easy to reintroduce.

**One small addition beyond the literal file-table wording.** The table says
"`AddConsumer` 后接 `conn.OnPLI`"; this submission also wires disconnect cleanup
(`nvenc.HandleDisconnect`) into the same `conn.Listen` `PeerConnectionStateClosed`
branch, in both `asyncHandler` and `ExchangeSDP`. Omitting it would have left
`IDRLimiter`'s per-viewer budget map growing without bound in exactly the way
`control.IDRLimiter.Forget`'s own doc comment warns against, the first time WP3b actually
registers a `Loop` — a latent bug introduced by this submission's own wiring, not a
pre-existing one, so it seemed wrong to leave out for the sake of matching the table
line-for-line.

**Tests.** `pkg/control`: 100% coverage (`go tool cover -func`), including a
`TestBitrateController_AppliesOnLargeDecrease` camd's own suite lacked (every one of its
tests only ever moved the target *up*, leaving `ShouldApply`'s abs-value branch
untested) and a `TestIDRLimiter_ConcurrentAllowAndForget_NoRaceAndConsistentState` —
the disconnect-cleanup test PLAN_GO2RTC.md WP4 asked this port to add beyond camd's own
(camd's single-threaded `TestIDRLimiter_ForgetReleasesViewerState` already existed and is
kept verbatim; the new test drives many goroutines calling `Allow`/`Forget` on
independent viewers concurrently, the actual shape `internal/nvenc/loop.go`'s real
callers use). `internal/nvenc`: 100% coverage, black-box (`Tick`/`OnPLI`/`ForgetViewer`
with a fake `Target` and an injected clock — no sleeping, per PLAN_GO2RTC.md WP4's own
requirement), white-box (`collectEstimates`'s filter logic with fake consumers), and
grey-box (`Run`'s real-ticker start/stop lifecycle, the registry functions). `-count=5`
stable on both packages; `-race` not run (this machine has no MinGW-ABI C toolchain, see
§5.2/WP0 — unchanged from every earlier work package).

### 6. The real encoder behind the seam — `internal/nvenc` (WP3b)

`internal/nvenc/media_cgo.go` (`//go:build cgo && nvenc`) adapts camd's in-process
NVDEC→scale_cuda→NVENC pipeline to §4's `pkg/nvenc.AUSource`. `main.go` finally
registers the module (`{"nvenc", nvenc.Init}`) — before this, `nvenc.Init` had never
been called in a built binary.

**`media.c`/`media.h` are a physical copy of `apps/camd/internal/media/`, not an
import, and that is forced rather than chosen.** Go's `internal/` rule is enforced on
the *import path*, not the module boundary, so
`github.com/rnarket/homeassitant/camd/internal/media` is unimportable from
`github.com/AlexxIT/go2rtc` no matter what `replace`/`require` say. Since this fork's
whole premise is that camd gets folded in, go2rtc owning the code is the intended end
state. At the time this was written, the interim was the risk: camd was still the
process running in production, so a fix landing in one copy and not the other would
have been silent. `internal/nvenc/media_drift_test.go` existed to fail if the two ever
differed. **Update, 2026-09-26 cleanup**: the fold-in has completed and camd has been
retired and deleted from the repo (`git rm -r apps/camd`, see git history) — the drift
test was deleted in the same cleanup, per this section's own instruction, since there is
now only one copy and nothing left to drift from.

`media.c` carries one deliberate difference from camd's original: a
`//go:build cgo && nvenc` constraint. Without it the **default** build on any machine
with a C compiler (`CGO_ENABLED=1`, no `-tags nvenc`) fails outright with *"C source
files not allowed when not using cgo"*, because `internal/webrtc` imports
`internal/nvenc` unconditionally and nothing in the package does `import "C"` in that
configuration. This was missed for a while because the two configurations anyone
actually built — Windows with `CGO_ENABLED=0` (Go ignores `.c` files entirely) and
`-tags nvenc` (the `.c` is legal) — both work. The broken one was the one nobody built.

**Runtime is unverified.** The static Windows binary links (55.5 MB, zero `av*.dll`
imports, all NVENC/NVDEC/scale_cuda/rtsp symbols present, NVIDIA driver DLLs correctly
runtime-loaded only), but `.88` cross-compiles and cannot execute it, and native Linux
is blocked by `media.c`'s unconditional Win32 `CRITICAL_SECTION`. Encoder open, AU flow,
IDR-on-demand and bitrate changes have not run anywhere. `internal/nvenc/DEPLOY_SMOKE_TEST.md`
is the checklist that closes this, on `.11`.

### 7. Encoder observability — `pkg/nvenc.Producer.MarshalJSON`

`/api/streams` now carries a `stats` object per nvenc producer:
`control_idr_requests`, `control_bitrate_updates`, `requested_bitrate_bps`,
`access_units`, `bytes`. Field names mirror the cgo `Stats` 1:1 for the same reason §4
copied `RequestIDR`/`SetBitrate` verbatim — a rename between layers is somewhere a
mistake can hide.

This exists because the deploy smoke test would otherwise have to infer success from
"the viewer's picture came back after a forced PLI", and **that inference has a
documented false-positive mode in this very file**: §2's measured table shows the
picture returning at `t=7` because the camera emitted its own scheduled IDR while every
PLI was being dropped unread. An indirect signal with a known false positive is not
adequate as sole proof of a control path.

### 8. Upstream concurrency fixes (WP5-A)

Three bugs, all in code byte-identical to upstream before the fix:

- **`Conn.GetTrack`/`AddTrack` raced on `Receivers`/`Senders`** — an unsynchronized
  scan-then-maybe-append called concurrently by pion's `OnTrack` goroutine and an HTTP
  request goroutine. Not merely a detector finding: two concurrent callers could each
  miss the other's pending entry and create a **duplicate track**. Fixed with
  `Conn.tracksMu` held across the whole scan-and-append, plus snapshot-under-lock at the
  two `Senders` read sites. Ordering is one-directional (`tracksMu` → `Node.mu`).
- **`pkg/core.Node.childs`/`parent` were lock-protected on writes only.**
  `AppendChild`/`RemoveChild` took `Node.mu`; every reader (`Receiver.Input`'s fan-out,
  `Senders()`, `MarshalJSON`, `Close`'s read of `parent`) bypassed it. This could publish
  a `Sender` through the locked append *before* `NewSender` finished writing its own
  fields — including its own mutex — and was traced to a real 10-minute hang under
  `-race`.
- **`GetCompleteAnswer` never cleared its `OnICECandidate` handler.** The handler stays
  live on the `*pion.PeerConnection` forever, so *any* later gathering pass replays the
  stale closure — and `whepPatch`'s ICE-restart path calls `SetLocalDescription` again on
  that same pc. The replayed closure blocks forever sending on a `done` channel nobody
  reads, **while `whepPatch` holds the session lock**, wedging every other handler for
  that session. **Any WHEP viewer that changes networks would hang that session
  permanently, and every viewer's initial answer goes through this function.** One-line
  fix (`c.pc.OnICECandidate(nil)` after `<-done`). This shipped latent in §5's own ICE
  restart feature and survived its acceptance, because it only manifests under `-race`
  and `-race` did not run clean at the time.

`internal/webrtc`'s tests are now loopback-only (`Filters{Loopback: true, IPs: [...]}`),
which took the suite from indeterminate/timeout to ~9s. Two tests legitimately cannot
run under that restriction — the srflx test (loopback has no NAT to reflect through, so
RFC 8445 §5.1.3 eliminates the redundant candidate) and both TURN relay tests (the test
TURN server deliberately binds non-loopback) — and each opts out narrowly via
`withUnrestrictedServerCandidates` rather than the restriction being weakened globally.

### 9. `datasession` (absorbs `apps/opera-media-agent`) — PLAN_GO2RTC_DATA.md §1

`apps/opera-media-agent` was a second Go binary (~2200 lines) that long-polled `.88`
over HTTPS to serve camera recording playback (tier 1), camera timeline thumbnails, and
an opera demo, each over its own bespoke session protocol on top of a raw WebRTC
DataChannel. That whole binary is retired outright, not kept as a fallback: go2rtc
already owns the one PeerConnection a browser needs for WHEP; a data session is just a
second *kind* of thing that same PeerConnection can serve, not a second server, a second
credential, or a second long-poll relationship with `.88`.

What moved, and why it moved here rather than staying a sibling process:

- **`pkg/opra`** — the wire protocol (`protocol.go`, bumped to v2: adds `HELLO`/`IMAGE`,
  a `key`/`width`/`entries` vocabulary a *multi-file* catalog needs, since v1 only ever
  served the one file a whole process was launched against), the token-bucket pacer
  (`pacer.go`, ported verbatim — `PlaybackRateHeadroom=2.0` is measured, not reasoned;
  see the file's own doc comment, and do not "simplify" it back to 1.0), the
  `Catalog`/`MediaFile` abstraction (`catalog.go`) that decouples the session state
  machine from any particular filesystem or HTTP source, and the session state machine
  itself (`session.go` — `MaxInFlight`, `ChunkBytes`, `HighWater`/`LowWater`, the
  writable gate, generation isolation, CANCEL semantics: all preserved verbatim from
  `internal/rtc/session.go`; what changed is that OPEN now switches which file is
  "current" against the *same* session, instead of a session ever having only one file).
  `DataChannel` is an interface (`Send`/`SendText`/`BufferedAmount`/
  `SetBufferedAmountLowThreshold`/`OnBufferedAmountLow`), not a concrete pion type, so
  this whole package stays pion-independent and unit-testable — proven by
  `session_loopback_test.go`, which drives two *real* pion PeerConnections through
  HELLO → OPEN → many READs reassembled with a verified sha256 → a second OPEN whose old
  generation's frames are silently dropped → IMAGE, entirely in-process.
- **`pkg/scopedfs`** — generalized from `internal/provider/localfs.go`'s
  `resolveUnderRoot`/`Handle`: a `Root` validated once (symlinks resolved, must be a
  directory) whose `Open`/`Resolve` re-run the *entire* safety chain (absolute path,
  drive letter, `..`, post-symlink containment, regular-file check) on every call, not
  just at construction — a data session's roots stay alive far longer than the
  single-video-per-process lifetime the original code was validated once for.
- **`pkg/imagescale`** — `ScaleToWidth` (CatmullRom, never upscales) and JPEG q85
  re-encoding, ported from `internal/thumbnail/poller.go` unchanged in behaviour.
- **`internal/webrtc/resource.go`** — the *additive*, not rewritten, generalization of
  the WHEP resource layer: `whepSession` gained one new field, `closeFn func() error`
  (whepCreate sets it to `conn.Close`, byte-for-byte the same as before for every
  existing media viewer — `ice_test.go`'s `item.conn.Feedback()` reads still work
  unchanged because `conn` itself was never removed, only `closeFn` added alongside it),
  and `whepCloseSession`'s one call site changed from `item.conn.Close()` to
  `item.closeFn()`. Everything else in `whep.go` — `whepSessions`/`whepByClient`/
  `whepRegister`/`whepServeResource`/`whepPatch`/`whepDelete`/`whepHandlePeerState`/
  `whepExpireFailed`/`validateWhepResourceFence` — is untouched. `resource.go` exports
  four new functions for `internal/datasession` to build a *data* resource on top of
  that same machinery: `NewDataPeerConnection` (a bare `*pion.PeerConnection` off the
  same `serverAPI`/`pionConf` a media viewer's `Conn` is built on), `RequestICEOptions`
  (exports `ice_request.go`'s parser), `AnswerWithCandidates` (a *bounded*, 3s-default
  sibling of `pkg/webrtc.Conn.GetCompleteAnswer` — copies its exact candidate-splicing
  rule against a bare PeerConnection instead of a `Conn`, but never blocks forever the
  way the original does, since a data session always has PATCH trickle available
  afterward through the very resource this registers), and `RegisterResource` (mints the
  id/ETag/generation bookkeeping, wires `pc.OnConnectionStateChange` into
  `whepHandlePeerState`, and returns the id so a caller with its own reason to close a
  resource — an idle timeout, say — can do so via the new `CloseResource(id)` rather than
  reaching for `pc.Close()` directly and hoping the state-change callback notices).
  Deliberately **not** done: the plan's own §1.2 sketch describes renaming `whepSession`
  itself to a generic `resource` type. That rename was skipped because it is
  unnecessary — the one-field-plus-one-callsite addition above gets every behavioural
  property the rename was chasing (a data session is a first-class WHEP-shaped resource,
  PATCH/DELETE/ETag/generation-fencing/Failed-retention all reused verbatim) while
  keeping the diff reviewable and `whep_test.go`/`whep_pli_test.go`/`ice_test.go`
  passing completely unmodified.
- **`internal/datasession`** — the new module: `scope.go` validates what `.88` posts
  (entry count, key shape, declared kind, configured source, coarse path safety — the
  *real* safety boundary is still `scopedfs.Root.Resolve`, re-run independently at
  OPEN/IMAGE time, never trusted from this one-time check alone) with every rejection
  message static, never interpolating a caller-supplied key or path; `catalog.go` is the
  `pkg/opra.Catalog` implementation per session (derives `PaceSpec` from a scope entry's
  own `durationMs` and the real file's size — never from the entry's duration alone —
  and a process-wide, byte-budgeted LRU cache of *scaled* images, deliberately keyed on
  `source:path:width` alone with **no** mtime/fingerprint component: unlike the plan's
  original cache-key sketch, a real freshness check would require opening the very file
  the cache exists to avoid re-opening, and a thumbnail/poster's filename is
  immutable-by-construction in this deployment anyway); `http_image.go` proxies
  Jellyfin's anonymous image endpoint, refusing at construction time any configured
  source whose host is not loopback; `datasession.go` wires it all into
  `POST api/datasession` (offer + scope in one JSON body, `max_sessions` gate checked
  *before* any PeerConnection work happens, a 10-minute no-control-message idle timeout
  per session) and `api/datasession/{id}` (dispatched through `webrtc.ServeResource`,
  the exact same `whepServeResource` a WHEP viewer's `api/webrtc/{id}` goes through). No
  `datasession:` block in `go2rtc.yaml` → `Init` registers no routes at all —
  `.11` keeps running exactly as before until the deploy rollout
  (`deploy/camera-go2rtc/README.md`) adds the block.
- **Deleted**: `apps/opera-media-agent/` in its entirety, plus its now-orphaned
  `deploy/camera-media-agent/` and `deploy/opera-media-agent/` deploy trees.

Hard constraints preserved from the rest of this fork: still no subprocess ffmpeg (image
decode/scale is pure Go, `image/jpeg`+`golang.org/x/image/draw`, no shell-out); no new
credential ever reaches go2rtc (`.88` builds the scope and posts opaque keys plus
on-disk-relative paths, never a filename the browser sees, never `fileDB.db3`, never a
Jellyfin API key).

### 10. On-demand playback — `internal/ondemand`, `pkg/opra` (PLAN_ONDEMAND_PLAYBACK.md)

Recordings (and opera) are played by the data session's PLAY/CREDIT/STOP, not by
files: `internal/ondemand` reads Agent DVR `.mkv` files (`internal/ondemand/mkv`:
tracks, Cue/header-scan index, forward packets) from the requested time, in order,
and writes one continuous fMP4 stream, never further ahead than the viewer's
credit. `copy` passes HEVC+AAC through; `h264` feeds packets to
`internal/nvenc`'s packet mode (`media_send_packet`, NVDEC -> scale_cuda -> NVENC,
`#speed` grid) and passes AAC through at 1x. Timestamps are re-stamped to a steady
15 fps / 1024-sample clock, re-anchored when a raw time is more than 2 s off.
At most 3 `h264` streams run at once; a fourth gets `ERROR busy`. Protocol and
tests: the plan §2, §3. Opera `.mp4` (H.264 + AAC) is read by `internal/ondemand/mp4r` (sample tables, keyframe seek) and always passes through as `copy`. The old whole-file remux, its disk cache, the OPEN/READ
pacing session and the probe commands are gone.

### 11. Live audio: in-process AAC→Opus — 第一步/1b (PLAN_NATIVE_PLAYBACK.md)

`deploy/go2rtc-ffmpeg/build-ffmpeg-runtime.sh` (then still `deploy/camd/build-ffmpeg-runtime.sh`, moved since — see git history) gained `--enable-decoder=aac
--enable-parser=aac --enable-encoder=opus --enable-swresample` on both the
shared and static configure invocations (swresample was not enabled *at
all* before this — only swscale was). The native Opus encoder requires
`strict_std_compliance = FF_COMPLIANCE_EXPERIMENTAL` and only accepts
48kHz, hence swresample (16kHz mono → 48kHz mono) rather than a bitstream
trick. `internal/audiotranscode` (new package, sibling to `internal/nvenc`,
same split) is the in-process source: `stub.go` (`!cgo || !audiotranscode`,
every build until the runtime above is deployed) registers the
`audiotranscode` stream scheme with a clear "rebuild with the new FFmpeg
runtime" error; `media_cgo.go` (`cgo && audiotranscode`) is the real
libavformat(rtsp demux)→avcodec(aac decode)→swresample→avcodec(opus
encode) pipeline, structured like `internal/nvenc/media_cgo.go`'s port of
`apps/camd/internal/media` but pulling `rtsp://127.0.0.1:8554/cam158`
directly rather than adapting an existing `*Media`. Configure
`cam158_audio:` as its own go2rtc.yaml stream
(`audiotranscode:rtsp://127.0.0.1:8554/cam158`) and list it as a second
source on each nvenc tier (`streams: cam158_tier0: [nvenc:..., cam158_audio]`)
— go2rtc's existing multi-source stream merging does the rest; no change to
`internal/streams` was needed or made.

**The FFmpeg runtime rebuild WAS run on `.88`, 2026-09-26, and passed.**
Reusing the already-fetched inputs from the prior WP3b build
(`~/camd-ffmpeg-build/{src,nv-headers-prefix,toolchain}` — same pinned
`fc219f5` source, no network/GitHub access needed) into a fresh scratch dir
(`~/camd-ffmpeg-build-native-playback-1b/`, never touching `/srv`), both the
shared prefix (183s) and the static prefix (195s) built clean with the new
flags; `deploy/go2rtc-ffmpeg/tests/verify-ffmpeg-runtime.sh` (then still `deploy/camd/tests/verify-ffmpeg-runtime.sh`, moved since) (extended with `aac`/
`opus`/`swresample` checks) passed on the shared prefix, including a
real link-time smoke test calling `avcodec_find_decoder_by_name("aac")`/
`avcodec_find_encoder_by_name("opus")`/`swr_alloc()`; the static prefix's
archives were independently `nm`-scanned for the same three symbol classes
(676/61/393 matching symbols respectively). Beyond that, `audio.c`/`audio.h`
themselves were uploaded and compiled+linked standalone (zero warnings)
against the new static prefix into a real PE32+ executable — see audio.h's
own doc comment for exactly what that does and does not prove.

**Not built as part of go2rtc itself, in this environment.** This machine
has no cgo C toolchain (FORK.md §5.2/WP0, unchanged), so `audio_cgo.go`
(the Go/cgo binding that actually wires `audio.c` into a `core.Producer`)
has never been compiled at all, even though the C code it wraps now has —
only `stub.go`'s non-cgo path is covered by `go vet`/`go test`
(`internal/audiotranscode/stub_test.go`, mirroring `internal/nvenc/
stub_test.go`'s pattern exactly). Building go2rtc itself with `-tags
audiotranscode` against the new static prefix (`CGO_ENABLED=1`,
`CGO_CFLAGS=-I.../prefix-zig-static/include`, `CGO_LDFLAGS=-L.../lib -lavformat
-lws2_32 -lavfilter -lswscale -lavcodec -lole32 -lswresample -lavutil -lm
-luser32 -lbcrypt` — that exact library list is `pkg-config --libs --static`
against the new prefix's `.pc` files, confirmed working for the standalone
smoke test above) is the remaining step, and running the result against a
real camera's AAC audio after that.

**Opus channels: declared /2, carried mono (fixed 2026-10-10).** `pkg/audiotranscode`'s producer used to declare its codec as `OPUS/48000/1`. `core.Codec.Match` compares channel counts exactly (unless the remote's is 0), and every browser offers `opus/48000/2` (RFC 7587 signals Opus as /2 whatever it carries), so the producer never matched a WebRTC consumer: the answer's audio m-line came back `a=inactive`, the browser got no audio track, and go2rtc stopped the producer about a second after it started (trace log: `check cons=0 prod=1 media=audio, recvonly, OPUS/48000/1`, no `match`, then `stop producer url=audiotranscode:...`; the `handle error=EOF` after it is the RTSP TEARDOWN that stop causes). An RTSP consumer asks for ANY codec and matched, which is why reading the audio stream alone always worked. The codec is now declared `Channels: 2`; the payload is unchanged (the encoder is still 48 kHz mono). `TestOpenMatchesAWebRTCConsumersOpus` runs the producer media against a consumer's `OPUS/48000/2` through `Media.MatchMedia`. Silent from the first `audiotranscode` build, so the encoded recording tier (10-07) and any live rung that pairs nvenc video with `audiotranscode` into WebRTC were affected.

**Second cause, found behind the first: RTP version 0.** With the channel count fixed the answer carried a live audio line and go2rtc sent audio (521 packets in 12 s), but the browser's audio transceiver stayed `muted` with no `inbound-rtp`. The producer built `rtp.Packet{Header: rtp.Header{Timestamp: ...}}`, so `Version` was 0 and the marshalled first byte was `0x00`; `pkg/webrtc.Track.WriteRTP` copies the header and only sets SSRC, payload type and sequence number, and Chrome discards packets whose version is not 2. Video never showed it because the H.264 path repacketises (`h264.RTPPay` builds its own version-2 headers); Opus is passed through untouched, so it needs `Version: 2` from the producer (pcm, aac, wyze PCMU and the other audio producers set it). `TestStartEmitsVersion2RTPThatAWebRTCSenderCanSend` marshals the producer's packets. Other `rtp.Header{` literals without `Version` exist (nvenc, mp4, flussonic, homekit, image, mjpeg, wyze video, dvrip video...); all carry video or non-WebRTC payloads that a repacketiser rebuilds, so none was changed.

### 14. `internal/streams`: unlocked access to the streams map (fixed 2026-10-10)

`apiStreams` deleted from the package-level `streams` map (`delete(streams, src)`, the DELETE branch) without `streamsMu`, while `New`, `Patch` and `Delete()` write under it. A DELETE next to a PUT -- exactly what the dashboard sends on every speed switch (close the old session's streams, create the new one) -- aborted the whole process with `fatal error: concurrent map writes` (seen in the real-browser run, `api.go:101`); live streams die with it until the supervisor restarts go2rtc. Fixed by using the locked `Delete(src)`. The same file had three more unlocked uses, all reachable from HTTP: `GET /api/streams` encoded the live map (`api.ResponseJSON(w, streams)`), `GET /api/streams?src=` re-read `streams[src]`, and `/api/streams.dot` read and iterated it. They now go through `Get` or `snapshotStreams()` (a `maps.Clone` under `streamsMu`). `Stream.MarshalJSON` read `s.consumers` without `s.mu` while `RemoveConsumer` shifts that slice in place; it now clones it under the lock. `TestStreamsAPIIsSafeUnderConcurrentPutDeleteAndList` (8 workers x 150 rounds of PUT, list, get, dot, DELETE through the handlers) reports 7 data races on the old code and none now; run it with `CGO_ENABLED=1 go test -race ./internal/streams`. Not touched: `handlers`, `redirects`, `consumerHandlers` and `insecure` are filled during module `Init` and only read afterwards; `preloads` is already under `preloadsMu`. `TestRecursion` fails with `-count>1` (shared global state), unrelated and not changed.

### 15. Go 1.26.0 corrupts memory on Windows (internal/toolchainguard)

Files: `go.mod` (`toolchain go1.26.8`), `internal/toolchainguard/{guard.go,guard_test.go,udp_readfrom_windows_test.go}`.

- The audio3 crash (`0xc0000005` in `rtp.marshalPayloadAndPaddingTo`, payload pointer `0x10215fb860`) was not the Opus change. Go 1.26.0 on Windows passes the address of a stack variable (`rsan`, the sockaddr length) to the overlapped `WSARecvFrom` behind every UDP `ReadFrom`. The kernel writes 16 (IPv4) or 28 (IPv6) there when a datagram arrives; if the GC has shrunk the parked goroutine's stack meanwhile, the 4-byte write lands in memory that now holds something else. Every crash seen had a valid pointer whose high 32 bits became `0x10` or `0x1c`: a data pointer in a heap packet, or a code pointer in a `defer` wrapper. A pure-Go client built with 1.26.0 (no cgo, no go2rtc code) crashed the same way. 1.25.4 keeps the length in a heap operation struct, 1.26.5 and later in a heap `wsaRsa`; 1.26.1 to 1.26.4 were not inspected.
- `TestUDPReadFromDoesNotWriteIntoFreedStacks` parks 48 real UDP `ReadFrom` goroutines on big stacks, lets the GC shrink them, spawns goroutines with canary stacks and heap blocks, then delivers real datagrams: 3 of 3 runs on go1.26.0 report 35-39 changed canary regions, 15 of 15 on 1.25.4, 1.26.5 and 1.26.8 report none.
- `TestBuildToolchainIsNotAffected` fails a Windows test run made with go1.26.0 to go1.26.4. `go.mod` now says `toolchain go1.26.8`; build with `GOTOOLCHAIN=local` and a 1.26.8 `GOROOT` where the toolchain cannot be downloaded (`.88`: `~/go1.26.8`).

## Changed files, relative to upstream `c245815`

Regenerate with `diff -r --strip-trailing-cr -q references/go2rtc apps/go2rtc` (ignore
`.git`, `.claude`, and `bash.exe.stackdump` — the last is git-bash crash debris that
exists independently in both trees with unrelated mtimes, not a real diff). Accurate
2026-09-11. This list previously undercounted: it missed `internal/exec/exec.go` and
`internal/ffmpeg/ffmpeg.go` (hard-constraint-7's subprocess-ffmpeg panic gate, landed
2026-09-10, never folded back into this list until now) even before today's test fixes.

**Modified** (29): `go.mod`, `go.sum`, `main.go`, `internal/hass/api.go`,
`internal/webtorrent/init.go` (both pion-bump API churn only),
`internal/exec/exec.go`, `internal/ffmpeg/ffmpeg.go` (hard constraint 7 — the
subprocess-`ffmpeg` spawn gate; not part of any §-numbered change above, see PLAN docs),
`internal/streams/{producer.go,stream.go}`,
`internal/webrtc/{server.go,webrtc.go}`, `pkg/core/{core.go,node.go,track.go}`,
`pkg/webrtc/{api.go,conn.go,consumer.go,producer.go,server.go}`,
`pkg/ivideon/ivideon.go`, `pkg/tuya/cloud_api.go` (Go 1.24 printf-vet fix, `fmt.Errorf`
→ `errors.New` on an untrusted string — see "Building" below) — and, **test-file-only**
(fixing upstream test/fixture drift the "Building" section below covers file-by-file):
`internal/ffmpeg/ffmpeg_test.go`, `internal/streams/stream_test.go`, `pkg/aac/aac_test.go`,
`pkg/core/core_test.go`, `pkg/creds/secrets_test.go`, `pkg/hap/camera/accessory_test.go`,
`pkg/hap/hds/hds_test.go`, `pkg/hap/tlv8/tlv8_test.go`.

**Added**: `FORK.md`, `internal/nvenc/` (whole package),
`internal/exec/{ffmpeg_forbidden_test.go,ffmpeg_forbidden_config_test.go}`,
`internal/webrtc/{whep.go,whep_sdp.go,ice_request.go,whep_test.go,whep_pli_test.go,
ice_test.go,resource.go,resource_test.go}`, `pkg/control/` and `pkg/nvenc/` (whole
packages), `pkg/webrtc/{bwe_test.go,tracks_race_test.go}`, and (§9,
PLAN_GO2RTC_DATA.md) `internal/datasession/`, `pkg/opra/`, `pkg/scopedfs/`,
`pkg/imagescale/` (all whole packages).

§9 also modified `internal/webrtc/whep.go` (the additive `closeFn` field described
above) and `main.go` (registers `{"datasession", datasession.Init}` after
`{"webrtc", webrtc.Init}`) and `go.mod`/`go.sum` (adds `golang.org/x/image`, pinned
at **v0.36.0** -- the newest release whose own go.mod still says `go 1.24.0`).

Do not "just update" it. v0.37.0+ requires Go 1.25 and v0.46.0 requires 1.26, and
`go mod tidy` then raises this module's `go` directive to match. That directive is
not cosmetic: it selects the GODEBUG defaults every upstream package in this fork
runs with. Measured 2026-09-26: HEAD with ONLY `go 1.24.0` -> `go 1.26.0` changed
fails `pkg/rtsp`'s `TestMissedControl` 3/3 (passes 3/3 at 1.24) -- the RTSP client
is what pulls the camera on `.11`. Moving the directive is its own decision, taken
against upstream's go.mod, not a side effect of an image-scaling dependency. (The
toolchain building this is still 1.26.x; that is independent of the directive.)

## Planned, not yet done

| Step | Content |
|---|---|
| P1 | Done, all three exchange styles — `asyncHandler`, `ExchangeSDP`, and (2026-09-10) WHEP's `whepCreate`. See §5. |
| P3a | Done — see §4 above: `AUSource` seam, `pkg/nvenc.Producer`, `KeyframeRequester`/`BitrateSetter` |
| P3b | Done — see §6. Links and passes vet; **runtime unverified until `.11`**. |
| P4 | Done — see §7. |
| P5 | Done 2026-09-10 — see §5. |
| P6 | Done — `TestBitrateController_AppliesOnLargeDecrease` backported to `apps/camd/internal/control/bitrate_test.go`, verified red without camd's abs-value fix. |
| P7 | `pkg/core.Media.Codecs`: `pkg/webrtc/conn.go`'s `OnTrack` write races `MatchMedia`'s read (`pkg/core/media.go`). Last known race; in progress. |
| P8 | WP5 part B — N concurrent real viewers over WebRTC. Unblocked now that the loopback fix makes multi-viewer ICE deterministic. |
| P9 | Done — see §9. `go test ./...` green for every package this work touched (`pkg/opra`, `pkg/scopedfs`, `pkg/imagescale`, `internal/datasession`, `internal/webrtc`); `-race` could not run in this dev environment at all (no C compiler — `cgo: C compiler "gcc" not found`, a pre-existing, environment-wide gap, not specific to this work) — substituted with `-count=30`-class repeated runs of the pion-loopback tests to catch scheduling-order flakiness instead. Real-transport (an actual compiled `go2rtc` process, not an in-process fake) end-to-end verification is PLAN_GO2RTC_DATA.md §2.6's job, not this file's. |

## Building

The repo's Go SDK lives at `/e/sdk/go`. If `go.exe` is missing from it (this happened
once mid-session on 2026-09-09), a full toolchain is also cached under
`$GOPATH/pkg/mod/golang.org/toolchain@*/bin/go.exe`.

```sh
go build -o go2rtc.exe .
```

### `go vet` findings confirmed upstream (2026-09-11) — do not touch

`go vet ./...` reports four findings outside anything this fork changes. All four were
checked directly against `references/go2rtc` (not inferred from prior byte-identity) and
are verbatim upstream:

- `pkg/webrtc/api.go:429-432` — `videoRTCPFeedback`'s `webrtc.RTCPFeedback{"nack",
  "pli"}`-style unkeyed struct literals. Identical to upstream `api.go:267-271`; this
  fork's own commits near this code (§2/§3 above) only added comments above the block,
  which is why the line numbers moved but the content didn't.
- `pkg/webrtc/conn.go:496` — `panic(core.Caller())` followed by an unreachable
  `return nil, nil`. Identical to upstream `conn.go:210-212`.
- `pkg/mqtt/message.go:22` — `WriteByte(b byte)` not matching the stdlib
  `io.ByteWriter` signature (`WriteByte(byte) error`). Identical to upstream.

None of these are in the default vet subset `go test` runs (stdmethods/composites/
unreachable aren't in it), so they've never blocked `go test ./...` and are unrelated to
the printf-check breakage below. Left exactly as upstream has them.

### Upstream's own test suite was not green at this base commit — fixed 2026-09-11, test-only

At `c245815`, independent of anything this fork changed, the following failed:
`pkg/core` (`undefined: StripUserinfo`), `pkg/hap/camera`, `pkg/hap/hds` (likewise
undefined symbols), `pkg/ivideon`/`pkg/tuya` (Go 1.24's new `printf` vet check catching
`fmt.Errorf(nonConstant)` — this fork was first vendored against an older Go, so this
one didn't exist yet either), `internal/ffmpeg` (`TestParseArgsFile`/
`TestParseArgsDevice`/`TestParseArgsIpCam`/`TestParseArgsHwVaapi`), `pkg/aac`
(`TestConfigToCodec`/`TestADTS`), and `internal/streams` (`TestRecursion`/
`TestTempate`). An eighth surfaced only once `pkg/hap/camera`'s own compile error above
was fixed — a package that fails to build hides every test in it, and it turns out
`pkg/hap/tlv8` (`TestVideoCodecParams`) had never actually been run this whole time:
`pkg/hap/camera`'s own tests import nothing from `pkg/hap/tlv8` at build time, but
whoever last ran this suite evidently stopped at the first compile error and never
noticed a sibling package was also red.

**All eight are fixed now, in tests only.** This generalizes the check this section
already used for `pkg/core`/`StripUserinfo` (diff the package with `*_test.go` filtered
out; it must show either nothing or only changes already listed under "Changed files"
above) to every package in this list:

```sh
# pkg/hap, pkg/aac: fully byte-identical outside *_test.go
diff -r --strip-trailing-cr -q references/go2rtc/pkg/hap apps/go2rtc/pkg/hap | grep -v _test.go   # no output
diff -r --strip-trailing-cr -q references/go2rtc/pkg/aac apps/go2rtc/pkg/aac | grep -v _test.go   # no output

# internal/ffmpeg: only ffmpeg.go differs outside *_test.go -- the pre-existing
# hard-constraint-7 RedirectFunc change (already listed under "Changed files"), not a
# parseArgs/template edit
diff -r --strip-trailing-cr -q references/go2rtc/internal/ffmpeg apps/go2rtc/internal/ffmpeg | grep -v _test.go
# -> only .../ffmpeg.go differs (expected)

# internal/streams: only producer.go/stream.go differ outside *_test.go, both already
# listed under "Changed files" (Consumers()/Producers(), WP3b/WP4)
diff -r --strip-trailing-cr -q references/go2rtc/internal/streams apps/go2rtc/internal/streams | grep -v _test.go
# -> only producer.go, stream.go differ (expected)

# pkg/core: same check as always -- core.go's diff is exactly the two new interfaces
diff --strip-trailing-cr -u references/go2rtc/pkg/core/core.go apps/go2rtc/pkg/core/core.go  # +KeyframeRequester/+BitrateSetter only
grep -rn "func StripUserinfo" references/go2rtc/pkg/core/                            # no match
```

Per file, what changed and why this is a test fix rather than a test bent to hide a bug:

- **`pkg/core/core_test.go`** — deleted `TestStripUserinfo`. `StripUserinfo` doesn't
  exist anywhere in this tree (see the `grep` above); the equivalent behavior lives in
  `pkg/creds.SecretString` now, covered below with *more* cases than the deleted test
  had, not fewer.
- **`pkg/creds/secrets_test.go`** — `TestString` asserted `"rtsp://***:***@..."` for a
  URL with a registered secret in its userinfo; the real behavior is `"rtsp://***@..."`,
  because `SecretString`'s `userinfoRegexp` pass collapses the whole userinfo before the
  secrets replacer ever runs (still fully credential-safe — a stronger mask, not a
  leak). Fixed the assertion to the real shape, and added two cases the original test
  didn't have: a non-URL string, to prove the secrets-replacer path independently (the
  regexp doesn't apply there), and the false-positive case carried over from the deleted
  `core_test.go` (a `@` after the path, not part of `://...@`, must not be masked) — so
  deleting that test didn't lose coverage.
- **`pkg/hap/camera/accessory_test.go`** — `SetupEndpoints` was renamed/split into
  `SetupEndpointsRequest`/`SetupEndpointsResponse` upstream; picked `Response` because
  that's what the real decode path (`pkg/hap/camera/stream.go:132`) actually uses. Also
  gave 6 sub-tests (`AqaraG3/114+116`, `Homebridge/114`, `Scrypted/114+115+116`) the
  `noequal: true` escape hatch the test's own `testTLV8` struct already had for exactly
  this situation: `tlv8.go`'s repeated-tag divider byte is `0xFF` now, these captured
  real-device fixtures used `0x00` (both valid — the package's own comment says the
  divider "can have a value of 0x00 or 0xFF or even 0x05"), so a re-encode isn't
  byte-identical to the original capture even though decode is unaffected and is still
  asserted for all of them.
- **`pkg/hap/hds/hds_test.go`** — `Client(...)` renamed to `NewConn(...)` upstream, same
  signature; updated the two call sites.
- **`pkg/hap/tlv8/tlv8_test.go`** — `TestVideoCodecParams` asserted
  `Marshal(Unmarshal(src)) == src` byte-for-byte; same divider-byte issue as above.
  Changed to decode the re-encoded bytes into a second struct and compare structs, the
  behaviorally meaningful invariant that doesn't depend on which divider byte the
  encoder happens to pick.
- **`pkg/ivideon/ivideon.go`, `pkg/tuya/cloud_api.go`** — not test changes, and there is
  no test file in either package to bend: three call sites passed an external,
  untrusted string (an error message from a camera/cloud JSON response) straight to
  `fmt.Errorf`, which Go 1.24's `printf` check now flags because that string could
  itself contain a `%` and get misparsed as a format verb. Changed to `errors.New(...)`
  — message unchanged in the normal case, strictly safer in the `%`-containing edge
  case. Vet-only fix; no behavior any test observes changed.
- **`pkg/aac/aac_test.go`** — `TestConfigToCodec`/`TestADTS` asserted `uint16(1)`/
  `uint16(2)` for `codec.Channels`; `core.Codec.Channels` (`pkg/core/codec.go:16`,
  untouched by this fork) is `uint8`. Both production functions (`ConfigToCodec`,
  `ADTSToCodec`) already assign a `byte` there, matching the field — the test's static
  type was stale, the value was always right. Changed `uint16(...)` to `uint8(...)`.
- **`internal/streams/stream_test.go`** — `TestRecursion`/`TestTempate` turned out to be
  a test-setup defect, not a missing feature. `TestRecursion`'s placeholder source
  `"does_not_matter"` has no `scheme:` prefix at all, so `HasProducer` rejects it before
  handler registration even enters the picture (no handler registration fixes a source
  with no colon in it); registered a throwaway `"fake"` scheme and prefixed the
  placeholder (`"fake:does_not_matter"`) — the test's actual "recursion" check never
  touches this handler, since `Patch`'s self-link short-circuit resolves it by existing
  stream name before `HasProducer` is ever consulted. `TestTempate` registered `"rtsp"`
  but its first `New(...)` call used source scheme `"ffmpeg"`, which nothing had
  registered — added the missing `HandleFunc("ffmpeg", ...)`, the same bypass idiom the
  test already used for `"rtsp"` one line above.
- **`internal/ffmpeg/ffmpeg_test.go`** — two unrelated root causes:
  1. `TestParseArgsFile`/`TestParseArgsIpCam`'s H265 cases expected `-level:v 5.1`; the
     `h265` template (`ffmpeg.go:124`, untouched since the vendor import — `c4e31bf`'s
     own commit message notes it "未触碰 parseArgs") emits `-x265-params
     level=5.1:high-tier=0` instead, because ffmpeg's `-level:v` doesn't reliably apply
     to `libx265` (a known ffmpeg/libx265 quirk) and `-x265-params` is the reliable way
     to set it. Fixture was stale; updated the expected strings.
  2. `TestParseArgsDevice` (3 cases) and `TestParseArgsHwVaapi`'s DEVICE case hardcoded
     Windows dshow output (`-f dshow`, `-i "video=NAME"`).
     `internal/ffmpeg/device/device_{windows,unix,bsd,darwin}.go` are genuinely
     different, correct, build-tag-selected per-OS device backends — v4l2 on Linux uses
     a bare device path with no `video=` prefix and (per `device_unix.go`'s
     `queryToInput`) drops a simultaneous audio device entirely, since v4l2 has no
     dshow-style combined video+audio input. These fixtures were Windows-only and never
     made `runtime.GOOS`-aware. Added a `deviceInput(windows, unix string) string`
     helper and gave each affected case both expected strings, so the suite is now
     validated on whichever platform actually runs it instead of always failing on
     non-Windows.

`pkg/webrtc`, `pkg/h264`, `pkg/h265`, `pkg/nvenc`, `pkg/control`, `internal/nvenc` and
`internal/webrtc` pass, and are the packages this fork touches or adds.

Note the export must be done with `git archive -c core.autocrlf=false`; without it every
file lands with CRLF and `diff` against upstream reports the entire tree as changed,
which destroys exactly the check above.

One environment caveat, seen on this machine on 2026-09-09: `go.exe` disappeared from
`/e/sdk/go/bin` mid-session, and a freshly built `annexb.test.exe` failed to launch with
`Access is denied` minutes after the same test had passed. Both smell like antivirus
quarantining newly produced executables rather than anything in the code.

### 12. N-times playback

Now part of §10: `speed` 4/10 is a PLAY field; the `speedgrid` selection in
`internal/nvenc` (`speedgrid.h`, mirrored by `speedgrid.go`) is what it runs.
`ffmpeg:...#speed=N` and the `-readrate` exec whitelist were removed.

### 13. GPU utilisation stream (internal/gpustat)

Files: `internal/gpustat/{event.go,hub.go,gpustat.go,nvml_windows.go,nvml_other.go}`, module `gpu` in `main.go`.

- `GET /api/gpu/stream` is Server-Sent Events: one `data: {"gpu":N,"enc":N,"dec":N,"at":"<iso>"}` per second (percent of device 0; `at` is UTC). `GET /api/gpu` answers `{"supported":true,"subscribers":N}`.
- NVML is called through `nvml.dll` with `x/sys/windows` LazyDLL, no cgo, so the build tags are unchanged. Where `nvml.dll` does not load (any non-Windows build, a machine without the driver) nothing is registered and both paths answer 404; one info line `[gpustat] GPU utilisation unavailable` is logged.
- One shared sampler: it starts when the first subscriber connects and stops when the last one leaves, so an idle go2rtc never touches the driver. A slow subscriber keeps only the newest sample.

