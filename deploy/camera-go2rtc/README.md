# camera-go2rtc — cam158 LAN passthrough (PLAN_CAM_DELIVERY.md stage 3)

Deploys the **fork** in `apps/go2rtc/` (see its `FORK.md`) as the LAN
live-preview path for camera `.158`. Recording stays entirely on Agent DVR
(`PLAN_CAMERA.md` §4) — go2rtc never touches the recording path and holds
its own, separate RTSP session to the camera.

`references/go2rtc` (`c245815e75e2a5fd60b4290f12bfc04e55a984d3`) is the fork's
read-only baseline, not what gets deployed. The "go2rtc stays pristine, no
fork" language that used to be here, and in `go2rtc.yaml`'s own comments,
was overtaken on 2026-09-09 and is wrong: production has run a fork build
since then, and the three quality tiers are `nvenc:` sources that exist only
in the fork.

## Build (not on `.11`)

`.11` has no Go toolchain and shouldn't get one just for this. Build on
`.88`, which already has `golang-1.24-go` (used for the opera-media-agent
mingw cross-build too) -- but as of the 2026-09-26 `datasession` upgrade
(PLAN_GO2RTC_DATA.md §1), `apps/go2rtc/go.mod` requires **Go ≥1.26**, which
`golang-1.24-go` cannot build at all. `.88` already has a go1.26.0 toolchain
cached from `GOTOOLCHAIN=auto` (`~/go/pkg/mod/golang.org/
toolchain@v0.0.1-go1.26.0.linux-amd64/`, verified present 2026-09-26) -- the
recipe below (PLAN_ENCODER_REBUILD.MD) invokes that path directly rather than
`golang-1.24-go`.

The current recipe is **cgo + dynamically linked FFmpeg**, and it lives in
`PLAN_ENCODER_REBUILD.MD` §"WP-A 构建配方" — that file owns it, this one does
not repeat it. Two things about it that decide whether the deploy works:

- `CGO_ENABLED=1` and `-tags nvenc`. The old `CGO_ENABLED=0` upstream recipe
  that used to be printed here still produces a `go2rtc.exe` that starts and
  serves — with **no `nvenc:` support at all**, so all three quality tiers
  fail to open and every viewer is left with passthrough only. It fails at
  the worst possible place: not at build time, not at startup, but the first
  time someone picks a quality.
- `-L` must point at the DLL prefix's `bin/`, not `lib/`.

Transfer the `.exe` to `.11` and verify SHA-256 before use.

## What ships alongside the `.exe` (DLL manifest)

The fork links FFmpeg dynamically (`PLAN_GO2RTC.md` hard constraint 8), so
the `.exe` alone is not a deployable artifact. These DLLs are **not** a stock
FFmpeg build and a stock one is not a substitute: they come from
`deploy/go2rtc-ffmpeg/build-ffmpeg-runtime.sh` — a `--disable-everything`
cross-build carrying exactly `h264_nvenc`/`hevc_nvenc`, `h264_nvdec`/
`hevc_nvdec`, the `rtsp` demuxer and `scale_cuda`/`hwupload_cuda`/
`hwdownload`, which is the set the decode-only prefix it replaced was missing
(`PLAN_CAMERA.md` §2.10). That script and `deploy/go2rtc-ffmpeg/README.md` own
the recipe and the artifact's SHA-256; this file does not repeat them.
This recipe (and the `deploy/camd/` directory it originally lived in) was
built for the now-retired camd service first, which used to deploy the same
`bin/*.dll` to `D:\tools\camd\` next to `camd.exe`; camd is gone (see git
history), so `D:\tools\camera-go2rtc\` next to `go2rtc.exe` is the only
deploy target left. Its import table, read off the real built binary
rather than assumed:

```
avcodec-62.dll  avformat-62.dll  avutil-60.dll  avfilter-11.dll
```

That is not the full set. `avfilter-11.dll` imports **`swscale-9.dll`**, which
the `.exe` itself never names, so a manifest derived only from the `.exe`'s
imports is short by one and the process dies at load with no useful message.
The closure, verified with `objdump -p` on each DLL in turn, is exactly five:

| DLL | Pulled in by |
|---|---|
| `avutil-60.dll` | everything (and `bcrypt.dll`, a system DLL) |
| `avcodec-62.dll` | the `.exe` |
| `avformat-62.dll` | the `.exe` (and `WS2_32.dll`) |
| `avfilter-11.dll` | the `.exe` |
| `swscale-9.dll` | **`avfilter-11.dll`**, never the `.exe` |

`swresample-6.dll` and `avdevice-62.dll` are in the build prefix and are
**not** required — nothing in the closure imports them. They are currently
present in `D:\tools\camera-go2rtc\` and are harmless, just unused.

`PLAN_ENCODER_REBUILD.MD` §2's note that swscale "does not appear in the
import table, which is expected, not a defect" is about the **`.exe`'s** table
and is correct as far as it goes; it is not a statement that the DLL can be
left out of the deploy. Both things are true at once.

### The two failure modes, and how to tell them apart

- **Missing FFmpeg DLL → the process does not start at all.** Windows fails
  the load before any go2rtc code runs, so there is no log line, no
  `go2rtc.err.log` entry, nothing on `:1984`. An `.exe` that "silently does
  nothing" is this, essentially always. Check with `objdump -p go2rtc.exe`
  against the five above.
- **Missing NVIDIA runtime → the process starts fine and the tiers fail.**
  `nvcuda.dll` / `nvEncodeAPI64.dll` are loaded by FFmpeg at runtime, not
  through the import table, so they cannot cause the first failure mode.
  Symptom: `:1984` answers, `/api/streams` lists all five streams, and the
  producer for a `nvenc:` tier fails when a consumer first attaches. These
  ship with the NVIDIA driver, not with this deploy.

The distinction matters because the first is a packaging mistake in this
directory and the second is not — treating "no process" as a GPU problem
sends the search to the wrong machine entirely.

## Layout on `.11`

```
D:\tools\camera-go2rtc\
├── go2rtc.exe
├── go2rtc.yaml       copied from go2rtc.yaml.example, no real password in it
├── avcodec-62.dll    ┐
├── avformat-62.dll   │ the five above; the .exe will not start without them
├── avutil-60.dll     │
├── avfilter-11.dll   │
└── swscale-9.dll     ┘
```

`go2rtc.yaml.example` in this directory is the template. Copy it, do not
edit the placeholder `${CAM158_PASS}` into a literal value — go2rtc expands
environment variables in the config at load time
(`references/go2rtc/pkg/creds/creds.go:52`, verified in source, not
assumed). The camera username is `admin` (matches the 5-character length
independently observed in Agent DVR's own stored credential for this
camera, 2026-09-08).

**The source is `onvif://admin:${CAM158_PASS}@192.168.4.158`, not a
hardcoded `rtsp://` URL (2026-09-08 decision).** `references/go2rtc`'s own
`internal/onvif/onvif.go:36-59` re-runs a real ONVIF `GetCapabilities` ->
`GetStreamUri` sequence every time this stream's producer is created, so
the RTSP path always matches whatever the camera currently reports instead
of a value frozen at config-write time. See the dated comment block at the
top of `go2rtc.yaml.example` for the full source citation and for the real,
ONVIF-confirmed RTSP URI kept there as a fallback/reference (currently
`rtsp://192.168.4.158:554/Streaming/Channels/101?transportmode=unicast&profile=Profile_1`
— this **supersedes** the earlier 2026-09-06 guess of
`/h264/ch1/main/av_stream` recorded in this repo's history; that guess was
never disproven, it's just not proven to be the ONVIF-negotiated canonical
path the way this one is, and testing it further wasn't worth another
authentication attempt against the camera).

## Running it (manual, for this stage's testing — not yet installed as a service)

```powershell
$env:CAM158_PASS = "<supplied out of band, never written to a file>"
Start-Process -FilePath 'D:\tools\camera-go2rtc\go2rtc.exe' `
  -ArgumentList @('-config', 'D:\tools\camera-go2rtc\go2rtc.yaml') `
  -WorkingDirectory 'D:\tools\camera-go2rtc' -WindowStyle Hidden
```

### The credential, and why it's never in a command line

`D:` (where `go2rtc.exe`/`go2rtc.yaml` live) is **exFAT** — same finding as
`deploy/camera-vlm/README.md`'s "Why the two secrets are on a different
drive" section: `icacls`/`Set-Acl` against a file there report success and
change nothing, so anything dropped on `D:` is `Everyone: Full Control` on
this unattended, SMB-exposed LAN machine. The camera password therefore
lives on `C:` (NTFS, real ACL support) at
`C:\tools\camera-go2rtc\cam158-pass.txt`, ACL'd identically to the
camera-vlm secrets — `GENIUSARC\cyk:(R)`, `BUILTIN\Administrators:(F)`,
`NT AUTHORITY\SYSTEM:(F)`, no `Everyone`/`Users` entry.

`.11`'s `cyk` user account carries a **persistent** `CAM158_PASS_FILE`
environment variable (set once via `setx`, confirmed to survive into a
fresh SSH-spawned process) pointing at that path. This means an
automation-driven invocation of `tests/passthrough.test.ps1 -Mode Full`
never needs to mention the secret at all — not as a literal, not as a
freshly-written temp file, not even as an env-var assignment in the command
line — because the variable is already resident in the remote session by
the time any command runs. `passthrough.test.ps1` reads `CAM158_PASS_FILE`
in-process (see its own header comment) and never re-writes the value to a
new file.

**Why this matters**: any command executed via the SSH MCP tooling used to
drive `.11` remotely has its full command line and stdout/stderr persisted
to `.handfree-output/` on the calling machine, indefinitely. A command line
built by interpolating the raw password (e.g. `ffprobe -i
"rtsp://user:pass@..."`, or a one-off script that first wrote the password
to a scratch file like `D:\tools\camera-go2rtc\.cam158-pass-tmp` before
reading it back into `$env:CAM158_PASS`) leaks the plaintext into that log
the moment the command runs, regardless of whether the run itself succeeds.
This happened once (cleaned up, password not rotated per user decision);
the `CAM158_PASS_FILE` convention above is the fix for the underlying
mechanism, not just a one-time cleanup — **never build a command line, a
config edit, or a scratch file that contains the literal password**; only
ever pass its path.

Whether this becomes a Windows service (mirroring what stage 0 found Agent
DVR already is) is a stage-3-hardening decision, not required to validate
the passthrough itself.

## Tests

- `tests/passthrough.test.ps1` — real process, real netstat, real HTTP API.
  Runs on `.11`.
  - `-Mode BindOnly` (default): no camera credential needed. Asserts go2rtc
    starts, binds only `192.168.4.100` (never `0.0.0.0`, Tailscale, or
    EasyTier addresses), and the `cam158` stream is defined.
  - `-Mode Full`: needs `CAM158_PASS` in the environment and the camera
    reachable. Asserts the `cam158` producer actually reports an H265/HEVC
    media, and that the camera's RTSP session count grows by at most 1
    (go2rtc's own producer, self-loop-guarded) relative to the Agent-DVR-only
    baseline.
- `tests/negative-overlay-reach.sh` — must run from a **different host** on
  the `10.10.10.x` EasyTier overlay (not from `.11` itself). Asserts the
  three go2rtc ports are unreachable at `192.168.4.100` from that vantage
  point. This is the SDP-`srflx`/overlay-leak concern's network-layer half;
  it is not itself the SDP assertion.

Not yet covered by an automated test in this directory (needs a real
Chromium session, not currently exclusively available — see stage report):
`getStats()` `framesDecoded > 0`, `mimeType == video/H265`, and the answer
SDP containing no `typ srflx` candidate.

## What's been run for real (2026-09-07)

- `BindOnly`: **passed** — `{"mode":"BindOnly","healthy":true,"streamDefined":true}`.
- `negative-overlay-reach.sh`: **passed** from a real 10.10.10.x host — all
  three ports returned `000` (no connection), not a config assertion.
- Manual run with no `CAM158_PASS` set: go2rtc came up, camera producer
  predictably failed to authenticate, and `netstat` confirmed **zero**
  change to the RTSP session count on `.158` (still exactly Agent DVR's one
  session) — i.e. even in a failure mode, go2rtc did not touch or disturb
  Agent DVR's recording connection.
- `Full` mode: **not yet run** — needs `CAM158_PASS` supplied out of band.

## What's been run for real (2026-09-08, item ④a — dashboard live preview)

- `BindOnly` re-verified after a day's gap: still passes, unchanged.
- `tests/ws-signaling-shape.test.ps1` (new): a real `ClientWebSocket` from
  `.11` itself opens `ws://192.168.4.100:1984/api/ws?src=cam158` — the exact
  URL `apps/dashboard/src/features/camera/go2rtc-preview-session.ts` uses —
  and sends a `{"type":"webrtc/offer","value":"..."}` message. go2rtc
  answered with a real `{"type":"error",...}` envelope (expected: the SDP
  sent has no real ICE/media negotiation, this script has no
  RTCPeerConnection to produce one), proving the wire protocol shape is
  correct against the real server, not just against a source read of
  `references/go2rtc/www/video-rtc.js`.
- The dashboard's own `Go2rtcPreviewSession` (a real browser
  `RTCPeerConnection` + `WebSocket`) was exercised against
  `page.routeWebSocket()` in Playwright, not against this real address —
  a real connection attempt to `192.168.4.100` from the dev machine does
  not fail fast, it hangs at the TCP level past 15s with no open/close/error
  event at all, so neither a real e2e test nor a manual retry from that
  vantage point can observe a fast failure the way `negative-overlay-reach.sh`'s
  own port-level check does. See `apps/dashboard/tests/e2e/camera-live-preview.spec.ts`.
- **Still not run**: a real browser physically on the camera's LAN segment,
  and `Full` mode (both still gated on `CAM158_PASS`).

## datasession 升级（2026-09-26, PLAN_GO2RTC_DATA.md §1/§3）

This is an **upgrade to the same binary already deployed** (`Go2rtcCameraRuntime`,
above) — it adds a second thing this one process serves, `internal/datasession`
(camera recording playback tier 1, camera timeline thumbnails, opera video/poster/
trickplay), replacing `apps/opera-media-agent`'s long-polling binary. It does not
touch anything this file already documents above: `cam158`'s streams, the ONVIF
source, the frp proxy, or the existing `.env`/`go2rtc.yaml` entries stay exactly as
they are — `datasession:` is a purely additive top-level YAML block.

### 1. Build

Same host (`.88`), same "not on `.11`" rule as the top of this file. Toolchain and
flags are `PLAN_ENCODER_REBUILD.MD`'s "WP-A 构建配方" — that file owns the exact
command (this section does not repeat it), but note its 2026-09-26 update: this
build now needs **Go ≥1.26**, not the `golang-1.24-go` this file's own §"Build"
section above still correctly says `.88` has for the base toolchain. Read that
file's own toolchain note before running the build — do not substitute
`/usr/lib/go-1.24/bin/go` back in.

Verify the artifact actually contains the new code before shipping it:

```sh
go version -m /tmp/go2rtc-dll.exe | grep -i "AlexxIT/go2rtc/internal/datasession"
```

A miss here means the build picked up a stale `apps/go2rtc` checkout on `.88`, not
that `datasession` is somehow optional — there is no build tag gating it, only the
YAML block below decides whether it registers routes.

### 2. Ship it to `.11` and add the config block

1. Copy the new `go2rtc.exe` (and, if this build also touched them, the DLLs from
   this file's own "What ships alongside the `.exe`" section) to `.11`, **next to**
   the running one — do not overwrite `D:\tools\camera-go2rtc\go2rtc.exe` in place
   yet:
   ```powershell
   Copy-Item go2rtc.exe D:\tools\camera-go2rtc\go2rtc.exe.new
   ```
2. Edit `D:\tools\camera-go2rtc\go2rtc.yaml` (the real, deployed file — not
   `go2rtc.yaml.example`) and append the `datasession:` block from
   `go2rtc.yaml.example`'s own copy of it, with `.11`'s real paths (already the
   ones in the example: `D:\cctv\AgentDVR\Media\WebServerRoot\Media\video\ICGTZ`,
   `D:\tools\camera-vlm\thumbnails`, `D:\opera`, `http://127.0.0.1:8096`). If
   Jellyfin (`deploy/opera-jellyfin/`) has not been installed yet, still add the
   block with the `opera`/`jellyfin` entries in it — `internal/datasession.Init`
   validates `roots`/`http_images` at startup and refuses to register ANY route
   if one entry is bad (see `FORK.md` §9), so an `opera: 'D:\opera'` root that
   does not exist yet **will** stop the whole module from registering, not just
   the opera part. If Jellyfin genuinely is not installed yet, comment out the
   `opera`/`jellyfin` lines for now and add them back once
   `deploy/opera-jellyfin/` has actually run — camera recordings/thumbnails
   datasession routes do not need Jellyfin to work.
3. Stop the task, swap the exe, start it again:
   ```powershell
   Stop-ScheduledTask -TaskName Go2rtcCameraRuntime
   Rename-Item D:\tools\camera-go2rtc\go2rtc.exe ("go2rtc.exe.prev-" + (Get-Date -Format yyyyMMdd))
   Rename-Item D:\tools\camera-go2rtc\go2rtc.exe.new go2rtc.exe
   Start-ScheduledTask -TaskName Go2rtcCameraRuntime
   ```
   `.11`'s old exe is kept as `go2rtc.exe.prev-<date>`, not deleted — that is the
   rollback artifact in step 4.

### 3. Verify

All from `.88` or the dashboard (never assume `.11` reachability without
checking):

- `GET http://192.168.4.100:1984/api/streams` → 200, and `cam158`/`cam158_1080`/
  `cam158_720`/`cam158_480` are all still listed (proves the swap did not break
  the existing, unrelated live-preview config).
- A real live-preview viewer still connects and shows video (the existing camera
  page, `.88` → frp → this same address, unchanged path).
- `POST http://192.168.4.100:1984/api/datasession` with an **empty body** (no
  `offer`, no `scope`) → `400` — proves the new route is registered and rejecting
  malformed input, not 404 (module never registered) and not 500 (registered but
  broken). A 404 here means the `datasession:` block either has a YAML syntax
  error or an invalid root/http_images entry (check the go2rtc log — `Init`
  logs `[datasession] invalid root/http image source, module disabled` with the
  specific offending name, never the path itself).
- (Once `.88`'s own `/api/v1/camera/data/signal` route is pointed at this host —
  a separate, dashboard-side step, not part of this file) a real camera timeline
  day opens and shows thumbnails/plays a recording.

### 4. Rollback

```powershell
Stop-ScheduledTask -TaskName Go2rtcCameraRuntime
Remove-Item D:\tools\camera-go2rtc\go2rtc.exe
Rename-Item D:\tools\camera-go2rtc\go2rtc.exe.prev-<date> go2rtc.exe
```
Then either delete the `datasession:` block from `go2rtc.yaml` or leave it in —
harmless either way once the OLD exe (which does not know that key at all) is
back, since a plain YAML mapping key an old binary's config struct does not
declare is silently ignored by `pkg/yaml`'s `Unmarshal`, not an error. Restart
the task. The dashboard side of this rollback (pointing `/api/v1/camera/data/
signal` back at nothing, i.e. leaving the old long-poll routes as the only
path) is `.88`'s own concern, not this file's.

### 5. Retiring `CameraPlaybackMediaAgent` on `.11` (LAST step only — PLAN_GO2RTC_DATA.md §3.2 step 5)

**Do this only after steps 1–4 above are verified AND the dashboard has been
running on the new `datasession` routes in production for long enough that
nobody would want to fall back to the old agent.** `deploy/camera-media-agent/`
(the deploy docs for this exact task) and `deploy/opera-media-agent/` (the
shared install/uninstall manager both agents used, `manage-opera-media-agent.ps1`)
were deleted from this repo as part of this same change (PLAN_GO2RTC_DATA.md §1.5)
— **the manager script that used to do this cleanly no longer exists**, so the
procedure below is a standalone replacement using only native Windows Task
Scheduler cmdlets, scoped by the task's own exact name so it can never touch
anything else on `.11` — in particular, it must never touch PeachObj's own
processes/tasks/ports (`PeachObjBackendRuntime`, the PeachObj frpc, or anything
under `runtime\`/`peachobj-*` — see `ENV.md` §5.6's "当前异常" row for why that
process is already fragile and must not be disturbed by an unrelated change).

Snapshot before touching anything, so a diff afterward proves nothing else moved:

```powershell
Get-ScheduledTask | Select-Object TaskName, State | Sort-Object TaskName | Export-Csv before-tasks.csv
Get-Process | Where-Object { $_.Path } | Select-Object Id, ProcessName, Path | Export-Csv before-procs.csv
```

Stop, then disable (do **not** delete the task — that is the rollback path):

```powershell
Stop-ScheduledTask -TaskName CameraPlaybackMediaAgent
Start-Sleep -Seconds 5
# CameraPlaybackMediaAgent's own Scheduled Task runs a stable-launcher
# powershell.exe that supervises camera-media-agent.exe as its own child, inside
# the SAME Task Scheduler job object -- Stop-ScheduledTask asks Task Scheduler to
# end that whole job, which normally takes both out together. Verify it actually
# did, guarded to only ever match a process whose exe path is physically inside
# this agent's own deployment root (never a bare name match, which could hit an
# unrelated same-named process):
Get-CimInstance Win32_Process |
  Where-Object { $_.ExecutablePath -like "D:\tools\camera-media-agent\releases\*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Disable-ScheduledTask -TaskName CameraPlaybackMediaAgent
```

Verify nothing else moved:

```powershell
Get-ScheduledTask | Select-Object TaskName, State | Sort-Object TaskName | Export-Csv after-tasks.csv
Get-Process | Where-Object { $_.Path } | Select-Object Id, ProcessName, Path | Export-Csv after-procs.csv
Compare-Object (Import-Csv before-tasks.csv) (Import-Csv after-tasks.csv) -Property TaskName, State |
  Where-Object { $_.TaskName -ne "CameraPlaybackMediaAgent" }
```
That last line should print nothing. If it prints a PeachObj-owned task, **stop —
do not proceed** — that is PeachObj's own ~26s self-restart cycle (`ENV.md` §5.6.2)
crossing the measurement window, the same false-positive this repo has hit before,
not something this procedure caused; re-run the before/after snapshot pair with a
tighter window (or twice, 30s apart) to confirm before concluding either way.

**Leave on disk, for at least 7 days (PLAN_GO2RTC_DATA.md §3.2 step 5's own stated
window), so rollback needs no reinstall:**
- `D:\tools\camera-media-agent\` in its entirety — every release, `current.json`/
  `previous.json` pointers, `managed-agent.json`, and `private\agent.env` (the
  agent secret — do not rotate or delete it on `.11`; nothing on the dashboard
  side reads it any more, `CAMERA_PLAYBACK_AGENT_SECRET_FILE` and the routes
  that authenticated against it were already deleted from `apps/dashboard` in
  this same change (PLAN_GO2RTC_DATA.md §2.2) — leaving the secret in place on
  `.11` costs nothing and means a rollback that also restores those deleted
  dashboard files does not additionally need a new credential minted and
  distributed).
- The Scheduled Task definition itself (disabled, not deleted) — `schtasks /Query
  /TN CameraPlaybackMediaAgent` should still show it, `State: Disabled`.

**Rollback** (re-enable and start; no file needs restoring since nothing was
deleted):
```powershell
Enable-ScheduledTask -TaskName CameraPlaybackMediaAgent
Start-ScheduledTask -TaskName CameraPlaybackMediaAgent
```
Only after this has stayed disabled for the full window with no rollback need,
and a human has explicitly decided the deployment root itself may go, is
`Remove-Item -Recurse D:\tools\camera-media-agent` and
`Unregister-ScheduledTask -TaskName CameraPlaybackMediaAgent` appropriate — not
part of this procedure, a separate, later, explicitly-confirmed cleanup.

### 6. frp: `opera-jellyfin` proxy/visitor (PLAN_GO2RTC_DATA.md §3.1)

There is no `deploy/camera-frpc/` directory in this repo (the two existing
frpc configs -- `.11`'s camera frpc at `D:\tools\camera-frpc\frpc.toml` and
`.88`'s at `/home/arc/services/homeassistant-frp/frpc.toml` -- are edited in
place on each host, not templated from this repo; see `ENV.md` §5.4/§5.6 for
how they're currently laid out and which one is which). This section is that
missing directory's content, per PLAN_GO2RTC_DATA.md §3.1's own instruction to
write it here instead.

This is a **third** STCP tunnel alongside the two `camera-*` ones already on
`.11`'s camera frpc (`camera-go2rtc`, `camera-agentdvr`) -- same client, one
more `[[proxies]]` block, not a second frpc process. Jellyfin (installed by
`deploy/opera-jellyfin/install-jellyfin.ps1`) binds `127.0.0.1:8096` only; this
tunnel is the only way `.88` ever reaches it, exactly the same STCP-with-a-
secret-key shape `camera-go2rtc`/`camera-agentdvr` already use -- no port is
ever published to the internet, and the secret key is the entire access
control (`ENV.md` §5.4).

**On `.11`**, add to the existing `D:\tools\camera-frpc\frpc.toml` (do not
create a second frpc config or a second scheduled task -- one process, one
more proxy block):

```toml
[[proxies]]
name = "opera-jellyfin"
type = "stcp"
# A NEW secret, independent of camera-go2rtc's/camera-agentdvr's own --
# Jellyfin's API key (bootstrap-jellyfin.ps1's dashboard-api-key.txt) is a
# completely separate credential from this one; this key only controls who
# can open the STCP tunnel at all, same division of concerns the two
# existing camera proxies already have.
secretKey = "{{ .Envs.OPERA_JELLYFIN_FRP_SECRET }}"
localIP = "127.0.0.1"
localPort = 8096
```

**On `.88`**, add to `/home/arc/services/homeassistant-frp/frpc.toml`:

```toml
[[visitors]]
name = "opera-jellyfin-visitor"
type = "stcp"
serverName = "opera-jellyfin"
secretKey = "{{ .Envs.OPERA_JELLYFIN_FRP_SECRET }}"
# Same bridge network gateway camera-go2rtc-visitor/camera-agentdvr-visitor
# already bind (`dashboard_default`'s own gateway address, ENV.md §5.4) --
# reachable from the dashboard's own container, not from the host's other
# interfaces and not from the internet.
bindAddr = "192.168.48.1"
bindPort = 8096
```

`OPERA_JELLYFIN_FRP_SECRET` goes in each host's own private frpc environment
file (`.11`'s `CameraFrpcRuntime` task reads its secrets the same way it
already does for the two existing proxies; `.88`'s comes from whatever
`EnvironmentFile` `homeassistant-frpc.service` already loads its other
`{{ .Envs.* }}` substitutions from) -- **never** put the literal secret in
either `frpc.toml` file itself.

Both frpc configs have no `webServer` admin API section (`ENV.md` §5.4), so
**there is no hot reload** -- adding this block requires restarting the whole
process on each host:
- `.11`: restarting `CameraFrpcRuntime` interrupts the camera's own live/
  playback tunnels for a few seconds too (it is the same process carrying all
  three proxies now) -- do this at a moment nobody is actively watching the
  camera, same caution PLAN_ENCODER_REBUILD.MD already asks for `.11`'s own
  go2rtc swap.
- `.88`: `sudo systemctl restart homeassistant-frpc.service`.

**Verify** (from `.88`, after both restarts): `curl -sS -o /dev/null -w '%{http_code}\n' http://192.168.48.1:8096/health`
should print `200`. A connection refused/timeout there means either frpc did
not pick up the new block (check its own log for a "secretKey mismatch" or
parse error) or Jellyfin itself is not actually listening on `.11` yet
(`install-jellyfin.ps1` not run, or its scheduled task not started).

**Rollback**: remove both new blocks and restart both processes again -- this
tunnel carries no state of its own, so there is nothing else to undo.

## Who restarts go2rtc and frpc (2026-10-22)

`Go2rtcCameraRuntime` and `CameraFrpcRuntime` no longer run the hand-placed
`D:\tools\camera-go2rtc\supervise-go2rtc.ps1` / `D:\tools\camera-frpc\supervise-frpc.ps1` (kept on `.11` as
`*.retired-20261021`, in the repo nowhere). Both start `deploy/host-supervisor/supervise-process.ps1`
(`install-go2rtc-task.ps1` here, `deploy/camera-frpc/install-frpc-task.ps1`), still as Interactive tasks with a
logon trigger. The credential logic that used to be inside the old script (`Resolve-PassFile`,
`Set-CameraCredentialEnv`, with its original comments) now lives in `go2rtc-prestart.ps1`, which the supervisor
dot-sources before every launch. go2rtc's stdout/stderr are kept per launch
(`logs\go2rtc.out-<time>.log`, `logs\go2rtc.err-<time>.log`) instead of being truncated at each start.
