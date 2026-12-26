[CmdletBinding()]
param(
  [string]$FileDbPath = "D:\cctv\AgentDVR\Media\XML\fileDB.db3",
  [string]$MediaRoot = "D:\cctv\AgentDVR\Media\WebServerRoot\Media\video",
  # 2026-09-08, same day as the -Liveness fix: Get-DailyNarrativeDecision now
  # ALSO requires -QualifyingRecordingCount (cam-delivery/task-#13 commit
  # e9c279c) -- AlertEventCount alone under-reports real activity because
  # Agent DVR's own Alerts feature has a 60s cooldown between tags,
  # independent of whether new motion occurred. This is the live objects.xml
  # (not the installed-defaults copy at `XML\objects.xml` -- see
  # deploy/agent-dvr-config/README.md) that carries the real, current
  # `minrecordtime` for this camera object, read fresh every run rather than
  # hardcoded: if that setting is ever changed on the real camera, a
  # hardcoded threshold would silently stop matching reality.
  [string]$ObjectsXmlPath = "D:\cctv\AgentDVR\Media\XML\objects.xml",
  [string]$FfmpegExe = "D:\uD\ffmpeg.exe",
  # 2026-09-08: switched from spawning llama-mtmd-cli.exe once per event
  # (reloading the ~2.95 GiB model from scratch every time) to one
  # llama-server.exe for the whole batch, called once per event over HTTP.
  # Real timed measurement on this machine: model load 6.1s, then three
  # multimodal chat-completion requests at 2.9s/1.5s/1.2s each -- versus
  # ~7.5s *per event* (load included) the CLI paid every single time. See
  # README.md and the comment above the server lifecycle block below.
  [string]$LlamaServerExe = "D:\tools\camera-vlm\llama.cpp\bin\llama-server.exe",
  [int]$LlamaServerPort = 8734,
  # 300, not 60. The "model load 6.1s" measurement above was taken with the
  # ~2.95 GiB model already in the OS file cache, and 60s was sized from it.
  # A cold load -- which is what a 03:00 scheduled run gets every night, hours
  # after anything last touched those files -- measured 2m09s on .11 to reach
  # "listening" (llama-server.err.log, 2026-09-11). So every nightly run since
  # 2026-09-09 gave up waiting and narrated nothing: 113 events on 09-09, 169
  # on 09-10, all stored as null summaries, and the dashboard showed
  # "这段录像的描述还没有生成" for every single one. The run on 09-08 worked
  # only because the model happened to still be cached.
  [int]$LlamaServerStartupTimeoutSec = 300,
  [string]$ModelPath = "D:\tools\camera-vlm\models\Qwen3VL-4B-Instruct-Q4_K_M.gguf",
  [string]$MmprojPath = "D:\tools\camera-vlm\models\mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf",
  [Parameter(Mandatory = $true)][string]$DashboardBaseUrl,
  [Parameter(Mandatory = $true)][string]$IngestTokenFile,
  [int]$ObjectId = 2,
  # ASIA/SHANGHAI calendar day, YYYY-MM-DD -- NOT a UTC day. This must match
  # the dashboard's own grouping convention (apps/dashboard/src/domain/
  # time.ts's shanghaiDateForInstant), since this value becomes
  # camera_daily_narrative.date verbatim and the dashboard's timeline keys
  # every day heading (今天/昨天/前天/...) off the same calendar. Default:
  # yesterday in that SAME Shanghai frame -- a batch run processes a day only
  # once it is fully over there, so the daily summary is never written before
  # the day it describes has finished.
  #
  # 2026-09-17 fix: this used to be `(Get-Date).ToUniversalTime().AddDays(-1)`
  # -- UTC yesterday -- which is not simply "8 hours off" from the intended
  # meaning, it interacts with install-scheduled-task.ps1's 03:00 LOCAL
  # trigger to land on the WRONG CALENDAR DAY entirely: a run firing at
  # 2026-09-16 03:00 Shanghai time is still 2026-09-15 19:00 in UTC, so
  # subtracting one UTC day from THAT instant produces 2026-09-14, one day
  # further back than "yesterday" means to anyone reading the dashboard.
  # Real measured consequence: the 2026-09-16 03:11 run posted a 09-14 row;
  # 09-16's own "昨天" (09-15) never got one. See lib/shanghai-date.ps1's
  # header for the full writeup and JOURNAL.md 2026-09-12 (续一).
  #
  # This expression must stay entirely self-contained (no dot-sourced
  # function call) -- $PSScriptRoot is not reliably populated yet inside a
  # param() block's own default-value expression on Windows PowerShell 5.1
  # (see -DeploymentManifestPath's comment below for where that was actually
  # found), and a script's param() block must be its first statement, so
  # nothing can be dot-sourced before this default is evaluated. This line is
  # a second copy of lib/shanghai-date.ps1's Get-ShanghaiYesterdayDate -- not
  # a textually identical one, since it must inline both the instant and the
  # timezone lookup that function takes as inputs.
  #
  # Do not treat "keep them in sync by hand" as the only safeguard:
  # tests/shanghai-date.test.ps1 parses THIS FILE, pulls out THIS EXPRESSION
  # with the PowerShell AST, evaluates it against a stubbed clock, and
  # requires it to agree with that function. Editing this line without
  # editing the function (or vice versa) turns that test red.
  [string]$Date = [System.TimeZoneInfo]::ConvertTimeFromUtc((Get-Date).ToUniversalTime(), [System.TimeZoneInfo]::FindSystemTimeZoneById("China Standard Time")).AddDays(-1).ToString("yyyy-MM-dd"),
  [string]$WorkDir = "D:\tools\camera-vlm\workdir",
  # Durable home for the one evidence frame kept per narrated event
  # (PLAN_CAMERA.md §5.6: the sentence must trace back to the frame it
  # describes). Separate from $WorkDir, which extract-keyframes.ps1 writes
  # its scratch output into and this script deletes after every event --
  # only the single frame actually sent to the model survives, copied out
  # before that cleanup runs.
  [string]$ThumbnailDir = "D:\tools\camera-vlm\thumbnails",
  # 2026-09-12: -MaxFramesPerEvent and -FrameScaleWidth are gone with
  # extract-keyframes.ps1. Frames are now sampled across a VISIT rather than
  # taken one per segment, so "how many frames" and "how wide" are properties
  # of the visit-narration model call, not of this orchestration script --
  # they live in narrate_visits.py as MAX_FRAMES_PER_VISIT / FRAME_WIDTH next
  # to the measurement that set them (four 896-wide frames = 1814 prompt
  # tokens, 5104 MiB peak of 6144). Neither was ever passed by the Scheduled
  # Task, which supplies only -DashboardBaseUrl and -IngestTokenFile.
  [string]$ModelVersion = "qwen3-vl-4b-instruct-q4_k_m+mmproj-q8_0",
  # 2026-09-08: Get-DailyNarrativeDecision now requires a live -Liveness
  # precondition (armed/detectorActive/alertsActive), independent of
  # recording counts -- see lib/daily-decision.ps1's header comment for why
  # recording evidence alone can't distinguish "genuinely quiet" from "the
  # detector silently died". These two params are this script's own
  # equivalent of deploy/agent-dvr-config/check-detector-liveness.mjs's
  # AGENT_DVR_BASE_URL / credentials-file inputs, reimplemented in native
  # PowerShell rather than shelling out to that script: it isn't deployed to
  # `.11` (verified: D:\tools\agent-dvr-config does not exist there) and
  # requires node, so calling it would add a cross-directory + cross-runtime
  # dependency this batch script doesn't otherwise have. Deployed the same
  # way -IngestTokenFile is: a file placed on `.11`, never a value inlined
  # in a script or printed anywhere.
  [string]$AgentDvrBaseUrl = "http://10.10.10.11:8090",
  # 2026-09-08: moved off D: (relocated from "D:\tools\camera-vlm\agentdvr-
  # credentials.json") -- D: is exFAT, which has no discretionary-ACL
  # support at all; `icacls`/`Set-Acl` against a file there report success
  # but silently no-op (verified: repeated attempts, zero effect, confirmed
  # via `fsutil fsinfo volumeinfo D:` reporting `文件系统名 : exFAT`), so
  # this credentials file was readable by Everyone on an unattended,
  # SMB-exposed LAN machine and this was NOT fixable in place. C: is NTFS
  # ("支持持久 ACL" per the same fsutil check); this path is real,
  # ACL-restricted to GENIUSARC\cyk (Read, the scheduled task's own S4U
  # principal) + Administrators/SYSTEM (FullControl), no Everyone/Users
  # entry at all -- verified via Get-Acl after the move, not assumed.
  [string]$AgentDvrCredentialsFile = "C:\tools\camera-vlm\agentdvr-credentials.json",
  # 2026-09-08: this same day's incident, one layer up -- see
  # lib/deployment-integrity.ps1's header comment. Generated by
  # generate-deployment-manifest.ps1 from the git-tracked source at deploy
  # time and uploaded to `.11` alongside the files it covers.
  #
  # Hardcoded absolute path, not "$PSScriptRoot\deployment-manifest.json"
  # like the dot-source lines further down use -- found by actually running
  # this on `.11`: $PSScriptRoot is not reliably populated yet inside a
  # param() block's own default-value expression under Windows PowerShell
  # 5.1 invoked via `-File` (it throws "cannot bind null to parameter
  # 'Path'" here, even though the identical pattern works fine in the script
  # body below the param block, where $PSScriptRoot is populated by then).
  [string]$DeploymentManifestPath = "D:\tools\camera-vlm\deployment-manifest.json",
  # PLAN_LIVE_NARRATION.md §2.6: live_narrator.py (installed as the separate
  # `CameraVlmLive` task, deploy/camera-vlm/live_narrator.py) now describes
  # segments AS THEY FINISH and keeps its own local journal of the day's
  # visits at `LiveVisitsDir\visits-<Date>.json`, in the exact shape
  # narrate_visits.py's own --output already uses. When that file exists for
  # $Date, THIS run switches into live mode: the GPU gates, llama-server's
  # own start/stop, narrate_visits.py, and the per-visit ingest loop below
  # are all skipped -- live_narrator.py already did every one of those, all
  # day, as each visit finished, and repeating them here would mean a second
  # narration pass over the same visits on the wrong (Qwen3-VL, nightly)
  # model. Only the daily roll-up (this file's own job, never live_narrator's)
  # still runs, by asking live_narrator's own already-resident server
  # (-LivePort) for one text-only summarize_day pass over the day's visits.
  #
  # Default "" means "not deployed yet" -- every existing call site (no
  # -LiveVisitsDir argument) keeps running the full original path
  # unconditionally, which is also the automatic fallback for any date whose
  # live journal does not exist (a date before live_narrator.py was
  # installed, or a date it never got to).
  [string]$LiveVisitsDir = "",
  [int]$LivePort = 8736
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot "lib\daily-decision.ps1")
. (Join-Path $PSScriptRoot "lib\thumbnail-filename.ps1")
. (Join-Path $PSScriptRoot "lib\deployment-integrity.ps1")
. (Join-Path $PSScriptRoot "lib\shanghai-date.ps1")
. (Join-Path $PSScriptRoot "lib\live-mode.ps1")

New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null
New-Item -ItemType Directory -Force -Path $ThumbnailDir | Out-Null
$logPath = Join-Path $WorkDir "narrative-batch.log"
function Write-Log {
  param([string]$Message)
  $line = "[{0:yyyy-MM-ddTHH:mm:ssZ}] {1}" -f (Get-Date).ToUniversalTime(), $Message
  Add-Content -LiteralPath $logPath -Value $line
  Write-Verbose $line
}

# Deployment-drift self-check: the very first gate, before even the GPU
# checks below. 2026-09-08 incident: a coupled change to
# lib/daily-decision.ps1 (required by this script's own decision call
# further down) was committed to git but never redeployed to `.11` to match
# this file -- the old copy dot-sourced without error, just silently ran
# pre-fix behavior. Dot-sourcing a stale-but-syntactically-valid dependency
# is not something PowerShell itself can detect; nothing downstream of that
# dot-source can be trusted to behave as this script's own comments claim
# until this passes. See lib/deployment-integrity.ps1 for what this can and
# cannot catch.
$deploymentCheck = Test-DeploymentManifest -ManifestPath $DeploymentManifestPath -Root $PSScriptRoot
if (-not $deploymentCheck.ok) {
  Write-Log "deferred: deployment integrity check failed -- $($deploymentCheck.reason)"
  Write-Output (@{ deferred = $true; reason = "deployment-drift"; detail = $deploymentCheck.reason } | ConvertTo-Json -Compress)
  exit 0
}

# See -LiveVisitsDir's own comment above for what this switches off and why.
# Both calls are lib\live-mode.ps1's -- pure aside from the one Test-Path --
# so the decision itself is covered by tests/run-narrative-batch.test.ps1
# without needing a real fileDB or a real GPU. Decided here, before the GPU
# gate below reads it: it used to be set further down, so the first real
# live-mode run (2026-10-07, the narrator's own roll-up) died under
# Set-StrictMode on an unset $liveMode.
$liveVisitsPath = Get-LiveVisitsPath -LiveVisitsDir $LiveVisitsDir -Date $Date
$liveMode = Test-LiveModeActive -LiveVisitsPath $liveVisitsPath

# PLAN_CAMERA.md §5.3: the mutual-exclusion gate. Checked first, before any
# model weight touches the GPU -- a batch run that starts anyway would sit
# directly against a live transcode session on a card with ~4.2 GiB free,
# which is the exact scenario this gate exists to prevent (§2.6's budget).
# Two independent checks, both must pass: the ffmpeg-specific one catches
# NVENC transcode sessions by name; the free-memory one catches everything
# else (including the co-resident PeachObj backend, which this gate never
# touches directly -- see Test-GpuMemoryHeadroomSufficient's own comment).
#
# Skipped entirely in live mode: this run isn't loading a model of its own
# at all (see the llama-server block below), so there is nothing here for
# these two checks to protect.
if (-not $liveMode) {
  if (Test-EncodingSessionActive) {
    Write-Log "deferred: an active NVENC encoding session was detected; the VLM batch did not start"
    Write-Output (@{ deferred = $true } | ConvertTo-Json -Compress)
    exit 0
  }
  if (-not (Test-GpuMemoryHeadroomSufficient)) {
    Write-Log "deferred: insufficient free GPU memory headroom (nvidia-smi unavailable, or another GPU consumer is holding VRAM); the VLM batch did not start"
    Write-Output (@{ deferred = $true } | ConvertTo-Json -Compress)
    exit 0
  }
}

$ingestToken = (Get-Content -LiteralPath $IngestTokenFile -Raw).Trim()
$authHeaders = @{ Authorization = "Bearer $ingestToken" }

function Invoke-NarrativeIngest {
  param([string]$Path, [hashtable]$Body)
  $json = $Body | ConvertTo-Json -Compress
  # Sent WITHOUT the system proxy, and that is load-bearing rather than a
  # preference. `.11` has a machine-wide WinINET/WinHTTP proxy on
  # 127.0.0.1:10808 whose bypass list covers only private ranges, so
  # `home.example.com` went through it -- and that proxy's exit node is the
  # same BWH host the dashboard is published from. The request therefore
  # arrived at traefik from the docker bridge gateway 172.18.0.1, and
  # `X-Forwarded-For` said so.
  #
  # The dashboard reads that header as home's public egress
  # (server/security/public-request.ts) and records it only when it could
  # plausibly BE a public egress (domain/device-authorization.ts's
  # isObservableHomeEgress, which rejects 172.16/12). So every nightly run
  # silently dropped its observation, `home_egress_observations` stayed
  # empty, every registration's endorsement stayed "unknown", and
  # PLAN_CAMERA_MEDIA.md §4 S3's 直连即凭证 -- a device on the home network
  # getting its credential with no approval step -- could never fire. The
  # symptom was three layers away from the cause and looked nothing like a
  # proxy setting.
  #
  # Measured 2026-09-09 on `.11`: proxied, api.ipify.org reports
  # 198.51.100.10 (the BWH host); direct, the egress is an ordinary public
  # China Mobile broadband address that isObservableHomeEgress accepts. The
  # direct route to this origin was confirmed working (200) before this was
  # changed -- it is not an assumption that bypassing the proxy still
  # reaches the dashboard.
  #
  # Saved and restored rather than set once at script scope: this script
  # also talks to Agent DVR on the LAN and to the VLM endpoint, and none of
  # those should have their proxy behaviour changed as a side effect of
  # fixing this one request. PowerShell 5.1 has no -NoProxy parameter (that
  # is 6+), so DefaultWebProxy is the only lever available here.
  $previousProxy = [System.Net.WebRequest]::DefaultWebProxy
  [System.Net.WebRequest]::DefaultWebProxy = $null
  try {
    Invoke-RestMethod -Method Post -Uri "$DashboardBaseUrl$Path" -Headers $authHeaders -ContentType "application/json; charset=utf-8" -Body ([System.Text.Encoding]::UTF8.GetBytes($json)) | Out-Null
  } finally {
    [System.Net.WebRequest]::DefaultWebProxy = $previousProxy
  }
}

# Live equivalent of check-detector-liveness.mjs's snapshot() -- same two
# endpoints (PLAN_CAMERA.md §2.2), same fields, reimplemented natively so
# this batch script stays self-contained (no node, no cross-directory
# script reference that isn't actually deployed to `.11`). Reads the
# credentials file fresh on every call, never caches a value across runs.
#
# Deliberately returns a distinct shape for "couldn't even ask" versus
# "asked, and the answer says something is wrong" -- collapsing both into
# one boolean (as an early draft of this fix did with a single try/catch)
# would make "we're blind" and "we can see the detector is down" produce
# the identical fault message, which is exactly the kind of ambiguity
# Get-DailyNarrativeDecision's -Liveness contract forbids (see its own
# distinct "无法连接" vs "检测服务在线但未在正常工作" branches).
function Get-PipelineLiveness {
  param(
    [Parameter(Mandatory = $true)][string]$BaseUrl,
    [Parameter(Mandatory = $true)][string]$CredentialsFile,
    [Parameter(Mandatory = $true)][int]$ObjectId
  )
  try {
    if (-not (Test-Path -LiteralPath $CredentialsFile -PathType Leaf)) {
      Write-Log "WARN: Agent DVR credentials file not found at $CredentialsFile -- liveness check cannot run"
      return [pscustomobject]@{ reachable = $false; armed = $null; detectorActive = $null; alertsActive = $null }
    }
    $credentials = Get-Content -LiteralPath $CredentialsFile -Raw | ConvertFrom-Json
    $pair = "$($credentials.username):$($credentials.password)"
    $authHeader = "Basic " + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($pair))
    $headers = @{ Authorization = $authHeader }

    $status = Invoke-RestMethod -Uri "$BaseUrl/command.cgi?cmd=getStatus" -Headers $headers -TimeoutSec 10
    $object = Invoke-RestMethod -Uri "$BaseUrl/command.cgi?cmd=getObject&oid=$ObjectId&ot=2" -Headers $headers -TimeoutSec 10
    $data = $object.data
    return [pscustomobject]@{
      reachable      = $true
      armed          = [bool]$status.armed
      detectorActive = [bool]$data.detectorActive
      alertsActive   = [bool]$data.alertsActive
    }
  } catch {
    # Network error, auth failure, timeout, malformed JSON -- all the same
    # "we're blind" bucket, never conflated with a real reachable=true
    # response that happens to carry a false flag. The exception message is
    # logged for operator diagnosis but the credentials themselves are never
    # part of it (they're not interpolated into anything above that could
    # leak into $_.Exception.Message).
    Write-Log "WARN: liveness check against $BaseUrl failed: $($_.Exception.Message)"
    return [pscustomobject]@{ reachable = $false; armed = $null; detectorActive = $null; alertsActive = $null }
  }
}

# $Date is an Asia/Shanghai calendar day (see that param's comment) -- the
# window queried below must be THAT day's own local midnight-to-midnight,
# converted to UTC, not UTC midnight-to-midnight of the same string. The old
# `"$Date`T00:00:00.000Z"` form silently treated $Date as if it were already
# a UTC day, which shifted every query window by a real 8 hours at each end
# even once $Date itself named the correct calendar day. Get-ShanghaiDayWindowUtc
# (lib/shanghai-date.ps1) is the single place this conversion happens, tested
# in isolation by tests/shanghai-date.test.ps1.
$dayWindow = Get-ShanghaiDayWindowUtc -Date $Date
$dayStartIso = $dayWindow.StartUtc.ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
$dayEndIso = $dayWindow.EndUtc.ToString("yyyy-MM-ddTHH:mm:ss.fffZ")

Write-Log "starting batch for $Date (object $ObjectId), window $dayStartIso .. $dayEndIso, liveMode=$liveMode"

# query_events.py's json.dump uses ensure_ascii=False, so its stdout is real
# UTF-8 -- but Windows PowerShell 5.1 decodes an external program's stdout
# with [Console]::OutputEncoding, which is cp936 on this machine. Today every
# byte here happens to be ASCII (Agent DVR names its files
# YYYY-MM-DD_HH-MM-SS_*.mkv), so nothing is visibly wrong; the day a filename
# or an error string isn't, it would be corrupted silently on the way in and
# the file lookup below would simply stop matching.
#
# Saved and restored rather than set once at script scope, the same treatment
# Invoke-NarrativeIngest gives DefaultWebProxy: changing a global for the
# whole run would alter how every other native command is decoded as a side
# effect of fixing this one.
$previousConsoleEncoding = [Console]::OutputEncoding
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  $eventsJson = & python "$PSScriptRoot\query_events.py" --file-db $FileDbPath --object-id $ObjectId --start-iso $dayStartIso --end-iso $dayEndIso
  if ($LASTEXITCODE -ne 0) { throw "query_events.py failed with exit code $LASTEXITCODE" }
} finally {
  [Console]::OutputEncoding = $previousConsoleEncoding
}

# Handed to narrate_visits.py as a file so the day's rows are parsed exactly
# once more, by the same Python that produced them, instead of being
# re-serialized out of PowerShell's object model. UTF8Encoding($false) --
# WITHOUT a BOM -- because Python's open(..., encoding="utf-8") does not strip
# one and would fail on the very first character.
$eventsPath = Join-Path $WorkDir "events-$Date.json"
[System.IO.File]::WriteAllText($eventsPath, ($eventsJson -join "`n"), (New-Object System.Text.UTF8Encoding($false)))

# 2026-09-08 root-caused (this was the "$events sometimes comes back NESTED"
# incident logged in an earlier version of this comment -- the earlier
# writeup blamed a race with Agent DVR's concurrent fileDB.db3 writes; that
# was wrong, and the real cause is worth recording precisely since it is
# easy to reintroduce by "cleaning up" this exact code back to one line):
#
# This is a general Windows PowerShell 5.1 behavior, not specific to this
# one machine -- team-lead independently reproduced it on a *different*
# machine running a *different* 5.1 build (5.1.26100.9168, vs. this
# machine's 5.1.22621.4391), and confirmed PowerShell 7.5.4 does not
# reproduce it at all (both statement forms correctly return one element
# per array member there). That cross-check also explains why this looked
# like a race for so long: any verification run under pwsh 7 is green no
# matter what, only a Windows PowerShell 5.1 Scheduled Task actually hits
# it, and a quiet day (0-1 real recordings) never triggers the *visible*
# symptom regardless (see the one-element-array quirk below) -- three
# coincidences that, together, looked exactly like an intermittent
# concurrency bug until traced to a hardcoded JSON literal with zero I/O.
#
# `@(EXPR | ConvertFrom-Json)` -- the array-subexpression operator wrapped
# DIRECTLY around a pipeline that ends in ConvertFrom-Json, all in one
# statement -- silently returns the wrong shape for a real multi-element
# JSON array: a single wrapper object whose properties are themselves
# arrays (e.g. one element whose .filename is an array of every filename in
# the input), instead of one element per JSON array member. Splitting the
# same conversion into two statements -- assign the pipeline's result to a
# variable first, THEN wrap that variable in @() -- reliably produces the
# correct one-element-per-array-member shape instead. This is a real quirk
# of `@(pipeline-ending-in-ConvertFrom-Json)` specifically, distinct from
# (and additional to) the one-element-array-unwrap quirk below.
#
# Do NOT collapse this back to `$events = @($eventsJson | ConvertFrom-Json)`.
$events = $eventsJson | ConvertFrom-Json
# @(...) here (on the already-materialized variable, not on the pipeline
# above) is load-bearing for a SEPARATE, well-documented PS 5.1 quirk, not
# defensive style: ConvertFrom-Json silently unwraps a JSON array with
# exactly one element into a bare object rather than a one-element array --
# found by running this script against a real day with exactly one real
# recording, where $events.Count then failed outright under
# Set-StrictMode. A day with exactly one segment is the *common* case here,
# not an edge case, so this was not a hypothetical worth skipping.
$events = @($events)

# Cheap, fast-failing assertion that the two statements above actually
# produced the expected per-event shape -- kept as defense in depth even
# now that the root cause above is understood and fixed, since a future
# edit reintroducing the single-statement form would otherwise fail
# silently downstream instead of here. A nested $item would make
# `$_.contains_alert` in the Where-Object below member-enumerate to an
# array (truthy regardless of contents, so every event would silently
# "pass" the alert filter), and the same nested row would then be written
# to $eventsPath for narrate_visits.py to choke on one process later, where
# the shape has nothing left to point at its cause -- silently processing
# corrupted data is worse than failing loud here, same rule as everywhere
# else in this file.
foreach ($item in $events) {
  if ($item.filename -isnot [string]) {
    throw "query_events.py output did not parse into the expected shape: found an element whose .filename is $($item.filename.GetType().FullName), not a string. This should be impossible after the two-statement ConvertFrom-Json fix above -- see that comment."
  }
}
Write-Log "found $($events.Count) recording segment(s) for $Date"

# The filename -> full path lookup that used to be built here is gone: it now
# exists once, in narrate_visits.py's index_media_files, which is the only
# code left that needs a path on disk. Keeping the PowerShell copy would mean
# walking $MediaRoot twice per run and maintaining two answers to "where is
# this recording", which is the duplication this rewrite was supposed to
# remove rather than relocate. (The reason a walk is needed at all is
# unchanged: Agent DVR's per-object media subfolders use an opaque internal
# code, not the object id, so a hardcoded folder-naming scheme would be a
# guess -- see this script's own README note.)
$alertEvents = @($events | Where-Object { $_.contains_alert -or $_.contains_ai_alert })
# Reported, and nothing more. It no longer selects what gets narrated (see
# narrate_visits.py's own comment for why that filter was removed), and
# lib/daily-decision.ps1's "correction #2" already took it out of the
# fault/quiet decision. Kept in the log because it is still the honest answer
# to "what did Agent DVR itself tag", which is a question an operator asks.
Write-Log "$($alertEvents.Count) of those are alert-tagged (not a narration filter)"

# One llama-server.exe for the whole batch, not one llama-mtmd-cli.exe per
# event -- see the -LlamaServerExe param comment above for the measured
# before/after. Only started if there's actually at least one event to
# narrate: a quiet day (the common case per README's "honest caveat") must
# never touch the GPU at all, same as before this change.
#
# 2026-09-12 (PLAN_CAM_VISIT.md WP-C): the per-segment narration loop that
# used to live here -- one frame, one request, one sentence per RECORDING
# SEGMENT -- moved into narrate_visits.py, which describes one VISIT (a run of
# segments) from up to four frames in a single request. This script keeps
# every gate around it and gained no new responsibility.
#
# Why the unit changed, measured rather than assumed: this camera recorded 634
# segments on 2026-09-11, 639 of the 1878 in a 7-day window were alert-tagged,
# and consecutive per-segment sentences within one visit scored 0.30-0.35
# bigram similarity against a 0.11-0.14 cross-visit control -- i.e. the old
# loop paid for an inference per segment to mostly re-describe the same
# courtyard. Grouping (gap <= 5min AND span <= 20min, both bounds measured by
# measure-segment-gaps.py) turned that day's 634 segments into 80 visits, 46
# of them alert-bearing.
# PLAN_LIVE_NARRATION.md §2.6: everything from here through the matching
# `else` a couple hundred lines down is the ORIGINAL nightly path,
# unconditional before this change and now gated on `-not $liveMode` --
# live_narrator.py already ran the model, per-segment and per-visit, all day,
# so redoing any of this in live mode would be a second (Qwen3-VL) narration
# pass over visits Qwen3.5 already described live.
if (-not $liveMode) {
$llamaServerProcess = $null
$llamaServerReady = $false
$visitFrameDir = Join-Path $WorkDir "visit-frames"
$visitsJsonPath = Join-Path $WorkDir "visits-$Date.json"
$narrationLogPath = Join-Path $WorkDir "narrate-visits.err.log"
$visits = @()
# PLAN_CAMERA.md §5.1's "上午有人来过一次，下午一直没人" sentence, produced by
# narrate_visits.py from the day's own visit sentences. Stays $null whenever
# that request did not produce one, which is what the counted fallback below
# is for.
$narratedDaySummary = $null

try {
  # $events, not $alertEvents: narration no longer filters on the alert tag,
  # so the question this gate asks is simply "did the recorder write anything
  # at all today". A genuinely quiet day still writes zero files and still
  # never touches the GPU -- README's "honest caveat" holds unchanged.
  if ($events.Count -gt 0) {
    try {
      $llamaServerProcess = Start-Process -FilePath $LlamaServerExe -ArgumentList @(
        "-m", $ModelPath, "--mmproj", $MmprojPath,
        "--host", "127.0.0.1", "--port", $LlamaServerPort,
        # 8192, raised from 4096 with WP-C's four-frames-per-request change.
        # Measured on this card, not estimated: four 896-wide frames cost
        # ~1846 prompt tokens against a text-only baseline of 14, observed on
        # every 4-frame visit across two full real days. VRAM at this context
        # size peaked at 5104 MiB of the 6144 MiB available, which is the
        # number that decides whether this is safe to raise.
        "-ngl", "999", "--ctx-size", "8192"
      ) -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $WorkDir "llama-server.out.log") `
        -RedirectStandardError (Join-Path $WorkDir "llama-server.err.log")
      $deadline = (Get-Date).AddSeconds($LlamaServerStartupTimeoutSec)
      while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        if ($llamaServerProcess.HasExited) { break }
        try {
          $health = Invoke-WebRequest -Uri "http://127.0.0.1:$LlamaServerPort/health" -UseBasicParsing -TimeoutSec 2
          if ($health.StatusCode -eq 200) { $llamaServerReady = $true; break }
        } catch { }
      }
    } catch {
      Write-Log "ERROR starting llama-server: $($_.Exception.Message)"
    }
    if ($llamaServerReady) {
      Write-Log "llama-server ready (pid $($llamaServerProcess.Id))"
    } else {
      # Fail like every other missing prerequisite here: skip narration
      # (the visit's summary stays null, see §5.6 below), do NOT fabricate a
      # sentence, and do NOT let this abort the daily rollup -- the day's
      # fault-vs-quiet decision is driven by recording evidence, never by
      # whether the model happened to be reachable this run.
      Write-Log "WARN: llama-server did not become ready within ${LlamaServerStartupTimeoutSec}s; visits this run get a null summary, daily rollup still reflects the real alert count"
    }
  }

  if ($events.Count -gt 0) {
    # Called even when the server never became ready, deliberately. The visit
    # rows -- their boundaries, their segment counts, their evidence frames --
    # are real regardless of whether the model could be asked, and the rows
    # this run does not write are rows the dashboard will never show. That is
    # the behaviour the per-event loop had; it is preserved, not inherited by
    # accident. The two cases still read differently in the log, which is the
    # 2026-09-11 fix: "never asked" must not be reported as "the model
    # produced nothing", or the next person debugs the model instead of the
    # startup timeout.
    if (-not $llamaServerReady) {
      Write-Log "NOT ASKED: llama-server was never ready, so nothing this run reaches the model; every visit below is ingested with a null summary"
    }
    New-Item -ItemType Directory -Force -Path $visitFrameDir | Out-Null
    Remove-Item -LiteralPath $visitsJsonPath -Force -ErrorAction SilentlyContinue
    try {
      # Start-Process with -RedirectStandardError, NOT `& python ... 2> file`.
      # Both write the same bytes to the same file; only one of them survives
      # this script's own settings.
      #
      # Windows PowerShell 5.1 turns an external program's stderr into
      # ErrorRecords in ITS error stream, and `$ErrorActionPreference = "Stop"`
      # at the top of this file makes the first one terminating -- the `2>`
      # redirection does not exempt it. narrate_visits.py reports its progress
      # on stderr, so on 2026-09-11 the batch ran the full 4 minutes, narrated
      # all 37 visits, wrote a complete visits JSON, and then threw with its
      # own first PROGRESS LINE as the exception message; the catch below
      # logged "visit narration failed" and ingested nothing. A script killed
      # by its own progress output, after the expensive part had succeeded.
      #
      # Start-Process hands the child's stderr straight to a file at the OS
      # level, so PowerShell never sees an ErrorRecord. It is also the
      # mechanism this file already uses for llama-server a few lines above,
      # rather than a new one introduced to dodge one bug.
      #
      # $narrationLogPath is written live by the child, so a run in progress
      # can be watched there -- the fold into this log below only happens once
      # the child exits.
      Write-Log "narrating visits; live progress at $narrationLogPath"
      $narrationProcess = Start-Process -FilePath "python" -NoNewWindow -Wait -PassThru `
        -ArgumentList @(
          "`"$PSScriptRoot\narrate_visits.py`"",
          "--events", "`"$eventsPath`"",
          "--output", "`"$visitsJsonPath`"",
          "--port", $LlamaServerPort,
          "--media-root", "`"$MediaRoot`"",
          "--ffmpeg", "`"$FfmpegExe`"",
          "--workdir", "`"$visitFrameDir`""
        ) `
        -RedirectStandardOutput (Join-Path $WorkDir "narrate-visits.out.log") `
        -RedirectStandardError $narrationLogPath
      $narrationExit = $narrationProcess.ExitCode
      if (Test-Path -LiteralPath $narrationLogPath -PathType Leaf) {
        foreach ($line in @(Get-Content -LiteralPath $narrationLogPath -Encoding UTF8)) {
          if (-not [string]::IsNullOrWhiteSpace($line)) { Write-Log "narrate_visits: $line" }
        }
      }
      if ($narrationExit -ne 0) {
        throw "narrate_visits.py failed with exit code $narrationExit"
      }
      # Two statements, then @(), for the two independent Windows PowerShell
      # 5.1 ConvertFrom-Json quirks documented at length above $events. Both
      # apply here verbatim: a single-visit day is entirely ordinary on this
      # camera, and it is the case that would silently break.
      $narration = (Get-Content -LiteralPath $visitsJsonPath -Raw -Encoding UTF8) | ConvertFrom-Json
      $visits = @($narration.visits)
      # May be $null, and that is a real outcome rather than a bug -- the day's
      # roll-up request failed or the model returned nothing. The fallback a
      # few dozen lines below is a counted sentence, never an invented one.
      if ($narration.daily_summary) { $narratedDaySummary = $narration.daily_summary }
      foreach ($item in $visits) {
        if ($item.event_start -isnot [string]) {
          throw "narrate_visits.py output did not parse into the expected shape: found an element whose .event_start is $($item.event_start.GetType().FullName), not a string -- see the ConvertFrom-Json comment above `$events."
        }
      }
      Write-Log "narrate_visits.py returned $($visits.Count) visit(s) for $Date"
    } catch {
      # Narration failing wholesale must not take the daily rollup with it --
      # same rule as the not-ready branch above. The day's fault-vs-quiet
      # decision is driven by recording evidence, never by whether narration
      # worked, so the script continues with zero visit rows rather than
      # aborting before it can post that decision.
      Write-Log "ERROR: visit narration failed, no event rows will be ingested this run: $($_.Exception.Message)"
      $visits = @()
    }
  } else {
    Write-Log "no recording segments for $Date; nothing to narrate, GPU untouched"
  }

  foreach ($visit in $visits) {
    try {
      # Persist the visit's evidence frame out of $visitFrameDir before the
      # `finally` below wipes it -- otherwise the evidence behind every
      # sentence is gone the moment this run ends, and PLAN_CAMERA.md §5.6's
      # "点进去看得到那几张图" becomes unmeetable. Named from the visit's own
      # timestamp by the same helper as before, so (object_id, event_start)
      # remains the key on both sides; narrate_visits.py deliberately does not
      # name the file itself, so that rule stays in exactly one place.
      $thumbnailFilename = $null
      if ($visit.thumbnail_source) {
        try {
          $thumbnailFilename = Get-EventThumbnailFilename -ObjectId $ObjectId -EventStartIso $visit.event_start
          Copy-Item -LiteralPath $visit.thumbnail_source -Destination (Join-Path $ThumbnailDir $thumbnailFilename) -Force
        } catch {
          Write-Log "WARN: could not persist thumbnail for visit $($visit.event_start): $($_.Exception.Message)"
          $thumbnailFilename = $null
        }
      }

      # PLAN_CAMERA.md §5.6: a genuine non-answer stores null, never an
      # invented sentence. narrate_visits.py returns null for both "the model
      # answered with nothing" and "the request failed"; which of the two it
      # was is in the narrate_visits lines already folded into the log above.
      $summary = $visit.summary
      if ([string]::IsNullOrWhiteSpace($summary)) { $summary = $null }

      Invoke-NarrativeIngest -Path "/api/v1/camera/narrative/events" -Body @{
        object_id          = $ObjectId
        event_start        = $visit.event_start
        event_end          = $visit.event_end
        summary            = $summary
        # llama.cpp's plain-text completion carries no calibrated probability;
        # inventing a number here would be exactly the fabrication §5.6 forbids.
        confidence         = $null
        thumbnail_filename = $thumbnailFilename
        model_version      = $ModelVersion
        generated_at       = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
      }
      # The sentence itself is NOT logged. It was until now, and it should not
      # have been: this log is copied off the machine during debugging, and
      # PLAN_CAMERA.md §5's privacy rule keeps descriptions of real frames out
      # of anything that leaves it. The segment count and whether a sentence
      # exists are what an operator actually needs from this line.
      Write-Log "ingested visit $($visit.event_start) ($($visit.segment_count) segment(s), summary: $(if ($summary) { 'yes' } else { 'null' }))"
    } catch {
      Write-Log "ERROR ingesting visit $($visit.event_start): $($_.Exception.Message)"
    }
  }
} finally {
  Remove-Item -LiteralPath $visitFrameDir -Recurse -Force -ErrorAction SilentlyContinue
  # PLAN_CAMERA.md §5.3's mutual-exclusion gate only works if this batch
  # never leaves anything resident on the GPU -- so this runs no matter how
  # the block above exits (normal completion, an uncaught exception, every
  # per-event error is already caught above so this is defense in depth,
  # not the expected path). Stop-Process alone is not proof; the process
  # table is re-checked afterward so a failure to actually die is logged
  # instead of silently assumed.
  if ($llamaServerProcess -and -not $llamaServerProcess.HasExited) {
    Write-Log "stopping llama-server (pid $($llamaServerProcess.Id))"
    Stop-Process -Id $llamaServerProcess.Id -Force -ErrorAction SilentlyContinue
    $llamaServerProcess.WaitForExit(5000) | Out-Null
  }
  if ($llamaServerProcess) {
    Start-Sleep -Milliseconds 300
    $stillRunning = Get-Process -Id $llamaServerProcess.Id -ErrorAction SilentlyContinue
    if ($stillRunning) {
      Write-Log "ERROR: llama-server (pid $($llamaServerProcess.Id)) still running after Stop-Process; forcing again"
      Stop-Process -Id $llamaServerProcess.Id -Force -ErrorAction SilentlyContinue
    } else {
      Write-Log "llama-server (pid $($llamaServerProcess.Id)) confirmed stopped"
    }
  }
}
} else {
  # --- Live mode: read live_narrator.py's own journal instead of narrating
  # anything ourselves. Same two-statement ConvertFrom-Json + @() wrap as the
  # $events parsing above -- a day with exactly one visit is exactly the
  # "common case, not an edge case" that quirk bites (see that block's own
  # comment for the full write-up).
  Write-Log "live mode: reading $liveVisitsPath instead of running narrate_visits.py"
  $liveJournal = (Get-Content -LiteralPath $liveVisitsPath -Raw -Encoding UTF8) | ConvertFrom-Json
  $visits = @($liveJournal.visits)
  foreach ($item in $visits) {
    if ($item.event_start -isnot [string]) {
      throw "live_narrator.py's journal did not parse into the expected shape: found an element whose .event_start is $($item.event_start.GetType().FullName), not a string -- see the ConvertFrom-Json comment above `$events."
    }
  }
  Write-Log "live journal has $($visits.Count) visit(s) for $Date"

  # The daily roll-up is the one thing THIS script still owns in live mode
  # (§2.6): one text-only summarize_day pass, against live_narrator.py's own
  # already-resident server on -LivePort, over the SAME visit sentences it
  # already wrote all day. Skipped outright when that server is not
  # healthy right now -- $narratedDaySummary stays $null and the existing
  # counted-fallback branches below take over exactly as they do for the
  # nightly path's own "model unreachable" case.
  $narratedDaySummary = $null
  # Since 2026-10-07 live_narrator.py itself asks for the roll-up (in the
  # cloud, once the day's clips are all described -- see its run_daily_step)
  # and hands it over in the journal; asking the local server here is only
  # for a journal written without one.
  $journalSummary = $null
  if ($liveJournal.PSObject.Properties.Name -contains "daily_summary") { $journalSummary = $liveJournal.daily_summary }
  if ($journalSummary) {
    $narratedDaySummary = $journalSummary
    Write-Log "live mode: daily summary from the live narrator's journal ($($journalSummary.Length) chars)"
  }
  $liveServerHealthy = $false
  if (-not $narratedDaySummary) {
  try {
    $liveHealth = Invoke-WebRequest -Uri "http://127.0.0.1:$LivePort/health" -UseBasicParsing -TimeoutSec 5
    $liveServerHealthy = ($liveHealth.StatusCode -eq 200)
  } catch { }
  if ($liveServerHealthy) {
    $summaryOutputPath = Join-Path $WorkDir "daily-summary-$Date.json"
    Remove-Item -LiteralPath $summaryOutputPath -Force -ErrorAction SilentlyContinue
    $summaryLogPath = Join-Path $WorkDir "summarize-day-live.err.log"
    # Start-Process + -RedirectStandardError, not `2>`, for the exact reason
    # documented above the narrate_visits.py invocation in the non-live
    # branch: a `2>`-redirected child stderr becomes a terminating
    # ErrorRecord under this file's own $ErrorActionPreference = "Stop".
    $summaryProcess = Start-Process -FilePath "python" -NoNewWindow -Wait -PassThru `
      -ArgumentList @(
        "`"$PSScriptRoot\summarize-day-live.py`"",
        "--visits-json", "`"$liveVisitsPath`"",
        "--output", "`"$summaryOutputPath`"",
        "--port", $LivePort
      ) `
      -RedirectStandardOutput (Join-Path $WorkDir "summarize-day-live.out.log") `
      -RedirectStandardError $summaryLogPath
    if (Test-Path -LiteralPath $summaryLogPath -PathType Leaf) {
      foreach ($line in @(Get-Content -LiteralPath $summaryLogPath -Encoding UTF8)) {
        if (-not [string]::IsNullOrWhiteSpace($line)) { Write-Log "summarize-day-live: $line" }
      }
    }
    if ($summaryProcess.ExitCode -eq 0 -and (Test-Path -LiteralPath $summaryOutputPath -PathType Leaf)) {
      $summaryResult = Get-Content -LiteralPath $summaryOutputPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($summaryResult.daily_summary) { $narratedDaySummary = $summaryResult.daily_summary }
    } else {
      Write-Log "WARN: summarize-day-live.py did not produce a daily summary (exit $($summaryProcess.ExitCode)); falling back to the counted template"
    }
  } else {
    Write-Log "WARN: live server on port $LivePort is not healthy; falling back to the counted template for the daily summary"
  }
  }
}

# Live-read now, not cached from the top of the run -- a run that takes a
# while (model load + N events) should reflect the pipeline's state at
# decision time, not whatever it was before the batch started.
$liveness = Get-PipelineLiveness -BaseUrl $AgentDvrBaseUrl -CredentialsFile $AgentDvrCredentialsFile -ObjectId $ObjectId
Write-Log "liveness: reachable=$($liveness.reachable) armed=$($liveness.armed) detectorActive=$($liveness.detectorActive) alertsActive=$($liveness.alertsActive)"

# Get-QualifyingRecordingCount's own doc comment: no default, an omitted
# -MinRecordTimeSeconds throws rather than guessing. Read fresh from the
# live objects.xml every run (PLAN_CAMERA.md §2.9: three A/B rounds already
# proved the on-disk XML, not a cached/hardcoded copy, is the runtime
# truth) -- $ObjectId scopes to this specific camera, not just "the first
# <recorder> in the file" (the file also has a <microphone> with its own
# unrelated <recorder>).
if (-not (Test-Path -LiteralPath $ObjectsXmlPath -PathType Leaf)) {
  throw "cannot read minrecordtime: objects.xml not found at $ObjectsXmlPath"
}
[xml]$objectsXml = Get-Content -LiteralPath $ObjectsXmlPath -Raw
# SelectNodes, not SelectSingleNode -- cam-delivery flagged (correctly) that
# its own merge candidate assumed there is only one <recorder> in this file
# without checking, when the file actually has two device nodes (this
# camera, oid=2, plus a <microphone oid=1> with its own unrelated
# <recorder>). SelectSingleNode would silently return just the first match
# on an XPath that somehow matched more than one node rather than failing --
# scoping on `camera[@id=...]` already makes that practically impossible
# today (object ids are unique), but asserting Count -eq 1 here means a
# future objects.xml shape change that broke that assumption would fail
# loudly instead of silently reading the wrong device's setting.
$cameraNodes = $objectsXml.SelectNodes("//camera[@id='$ObjectId']")
if ($cameraNodes.Count -ne 1) {
  throw "cannot read minrecordtime: expected exactly one <camera id='$ObjectId'> in $ObjectsXmlPath, found $($cameraNodes.Count)"
}
$cameraNode = $cameraNodes[0]
if ([string]::IsNullOrWhiteSpace($cameraNode.recorder.minrecordtime)) {
  throw "cannot read minrecordtime: <camera id='$ObjectId'> has no <recorder minrecordtime=...> in $ObjectsXmlPath"
}
$minRecordTimeSeconds = [int]$cameraNode.recorder.minrecordtime

# Duration per segment, derived from event_start/event_end (query_events.py
# doesn't expose DurationSeconds directly as a JSON field, but it already
# folds it into event_end -- re-deriving here avoids a second coupled
# change to that script for the same information). Every recording that
# day counts here, not just alert-tagged ones -- Get-QualifyingRecordingCount
# unconditionally, "at least one long-enough segment" is the activity
# signal, per lib/daily-decision.ps1's "correction #2".
$segmentDurationsSeconds = @($events | ForEach-Object {
  [int]([datetime]$_.event_end - [datetime]$_.event_start).TotalSeconds
})
$qualifyingRecordingCount = Get-QualifyingRecordingCount -SegmentDurationsSeconds $segmentDurationsSeconds -MinRecordTimeSeconds $minRecordTimeSeconds
Write-Log "qualifyingRecordingCount = $qualifyingRecordingCount (minrecordtime=$minRecordTimeSeconds, segment durations: $($segmentDurationsSeconds -join ','))"

$decision = Get-DailyNarrativeDecision -HasAnyRecording ($events.Count -gt 0) -AlertEventCount $alertEvents.Count -Liveness $liveness -QualifyingRecordingCount $qualifyingRecordingCount
$dailyBody = @{
  object_id     = $ObjectId
  date          = $Date
  status        = $decision.status
  generated_at  = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
}
if ($decision.status -eq "fault") {
  $dailyBody.summary = $decision.summary
  $dailyBody.model_version = $null
} elseif ($decision.hasActivity) {
  # Template roll-up, not a second LLM call: states the real count of
  # alert-tagged events this same run just narrated individually (each with
  # its own real per-event summary, already posted above and readable via
  # GET /api/v1/camera/narrative/events). A second "summarize the summaries"
  # model pass -- to produce prose like the "上午有人来过一次，下午一直没人"
  # example in PLAN_CAMERA.md §5.1 -- is a real future improvement, not
  # something this delivery silently skipped: it needs its own real
  # inference budget accounted for separately given the measured ~91s/frame
  # cost above, which this template avoids paying a second time.
  # "这一天", not "今天": this batch runs the morning AFTER the day it
  # summarises, and the dashboard's timeline renders every stored summary
  # verbatim under its own date heading (今天 / 昨天 / 前天 / 9月5日 周六).
  # A row reading "今天检测到 8 次活动。" under a heading that says 昨天 is
  # what a real viewer saw on 2026-09-09. The heading already says which day
  # it is, so the sentence must not also try to.
  #
  # The real roll-up when there is one: PLAN_CAMERA.md §5.1 asked for "上午有人
  # 来过一次，下午一直没人，晚上 8 点后有活动" from the start, and until
  # 2026-09-12 this line was a count instead -- deploy/camera-vlm/README.md's
  # own "What's NOT covered here" admitted as much. narrate_visits.py now makes
  # one text-only pass over the day's visit sentences to produce it.
  if ($narratedDaySummary) {
    $dailyBody.summary = $narratedDaySummary
  }
  # Counts VISITS, not alert-tagged segments (2026-09-12, WP-C). On
  # 2026-09-11 those two numbers were 46 and 639 -- "这一天检测到 639 次活动"
  # is not a sentence about a day anyone lived through, and it would have sat
  # directly above a timeline showing 46 rows.
  elseif ($visits.Count -gt 0) {
    $dailyBody.summary = "这一天检测到 $($visits.Count) 次活动。"
  } else {
    # Reached in two real situations, and in both the honest answer is that
    # activity happened but its visit count is not known: narration crashed
    # outright (the catch above), or Agent DVR's Alerts cooldown tagged
    # nothing while recording evidence still shows a real, qualifying day --
    # lib/daily-decision.ps1's "correction #2" is exactly that case, and
    # hasActivity is decided by QualifyingRecordingCount, not by the alert
    # count. Until now this branch printed the alert count verbatim, so that
    # second case produced "这一天检测到 0 次活动。" under a status that says
    # the day was active.
    $dailyBody.summary = "这一天检测到活动。"
  }
  $dailyBody.model_version = $ModelVersion
} else {
  $dailyBody.summary = $decision.summary
  $dailyBody.model_version = $ModelVersion
}
Invoke-NarrativeIngest -Path "/api/v1/camera/narrative/daily" -Body $dailyBody
Write-Log "daily narrative for $($Date): $($decision.status)"

Write-Output (@{
  deferred          = $false
  date              = $Date
  status            = $decision.status
  # Two numbers, not one, because they are no longer the same number and the
  # old single `eventsNarrated` silently became ambiguous the moment visits
  # replaced segments as the unit: 46 visits came from 639 alert-tagged
  # segments on 2026-09-11.
  visitsNarrated    = $visits.Count
  alertSegmentCount = $alertEvents.Count
} | ConvertTo-Json -Compress)
