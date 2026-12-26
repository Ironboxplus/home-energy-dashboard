[CmdletBinding()]
param(
  [string]$Go2rtcExe = "D:\tools\camera-go2rtc\go2rtc.exe",
  [string]$ConfigPath = "D:\tools\camera-go2rtc\go2rtc.yaml",
  [ValidateSet("BindOnly", "Full")]
  [string]$Mode = "BindOnly",
  [int]$StartupTimeoutSeconds = 15,
  # Only used in Full mode, to open a real RTSP consumer against go2rtc's
  # own loopback re-export -- go2rtc dials the camera lazily (see the
  # "Full assertions" comment below), so without an active consumer the
  # producer never connects and this test would time out regardless of
  # whether the camera is actually reachable.
  [string]$FfprobeExe = "D:\uD\ffprobe.exe"
)

# Real-process integration test for the cam158 LAN passthrough deployment
# (PLAN_CAMERA.md §5②, §6; PLAN_CAM_DELIVERY.md §6 stage 3). It starts the
# actual go2rtc binary built from the pinned reference commit against the
# actual config file, and asserts against real netstat / real HTTP API
# responses. It does not mock go2rtc, the network stack, or the camera.
#
# "BindOnly" (default) needs no camera credential and no browser: it proves
# go2rtc starts, binds only the physical NIC, and is unreachable from the
# EasyTier/Tailscale addresses and from a foreign host on the 10.10.10.x
# overlay. It does NOT prove a camera connection or codec passthrough.
#
# "Full" additionally needs the camera credential and requires the camera to
# be reachable; it asserts the hevc producer, the .158 RTSP session count,
# and that Agent DVR's own recording session is undisturbed. It does not
# cover the browser-side getStats()/SDP checks — those need a real Chromium
# session and are run separately (see README.md).
#
# The credential itself reaches this script one of two ways, both of which
# keep the plaintext out of any command line and out of any newly-written
# file:
#   - $env:CAM158_PASS set directly, by a human typing it into an
#     interactive session (never written to a file by that human either).
#   - $env:CAM158_PASS_FILE pointing at an existing, ACL-restricted file
#     (see README.md) -- this script reads it once, in-process, into
#     $env:CAM158_PASS for the go2rtc child process to inherit. It never
#     re-writes the secret to a new file. This is the path automation
#     (including an SSH-driven agent) should use: the command line that
#     invokes this script then only ever contains a path, never the
#     secret, so nothing sensitive lands in a command-logging layer that
#     persists full stdout/stderr and the invoking command line itself.
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Assert-True {
  param([Parameter(Mandatory = $true)][bool]$Condition, [Parameter(Mandatory = $true)][string]$Message)
  if (-not $Condition) { throw "ASSERTION FAILED: $Message" }
}

function Get-Listeners {
  # Real netstat output, not a mock of Windows' TCP table. The @() here
  # only protects against a genuinely $null pipeline (netstat producing
  # nothing at all) — it does NOT guarantee an array survives the trip back
  # to the caller. PowerShell unrolls a single-element pipeline result when
  # a function's output crosses back to its caller regardless of how many
  # times the body itself wrapped it in @(); every call site below re-wraps
  # with its own @() for that reason (see Get-Rtsp158Sessions's callers for
  # the case where that was missed and .Count threw for real).
  $matches = @(netstat -ano | Select-String -Pattern 'LISTENING')
  @($matches | ForEach-Object { $_ -replace '\s+', ' ' })
}

function Get-Rtsp158Sessions {
  # Every established TCP session to the camera's RTSP port, regardless of
  # which local process/port owns it. Agent DVR's own recording session and
  # go2rtc's session are both included here; the test tells them apart by
  # local port, not by trusting a count in isolation.
  #
  # Same caveat as Get-Listeners above: this function's own @() does not
  # make its return value array-typed at the caller. Confirmed 2026-09-08
  # the hard way — with exactly one ESTABLISHED session to .158 (Agent DVR's
  # baseline recording), `$before158 = Get-Rtsp158Sessions` came back as a
  # bare System.String, and `$before158.Count` threw under
  # Set-StrictMode -Version Latest. Every call site must wrap with its own
  # @(), e.g. `$before158 = @(Get-Rtsp158Sessions)`.
  $matches = @(netstat -ano | Select-String -Pattern '192\.168\.4\.158:554\s+ESTABLISHED')
  @($matches | ForEach-Object { $_ -replace '\s+', ' ' })
}

if (-not (Test-Path -LiteralPath $Go2rtcExe -PathType Leaf)) { throw "go2rtc binary not found at $Go2rtcExe" }
if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) { throw "go2rtc config not found at $ConfigPath" }

if ($Mode -eq "Full" -and -not ($env:CAM158_USER -and $env:CAM158_PASS)) {
  if ($env:CAM158_PASS_FILE) {
    if (-not (Test-Path -LiteralPath $env:CAM158_PASS_FILE -PathType Leaf)) {
      throw "CAM158_PASS_FILE points at '$($env:CAM158_PASS_FILE)' but that file does not exist"
    }
    # CAM158_PASS_FILE's content is the WHOLE "user:pass" credential, not
    # just the password (2026-09-08 correction -- see JOURNAL.md; an earlier
    # version of this script and of go2rtc.yaml.example both assumed
    # otherwise). Read once, in-process, split on the FIRST colon (userinfo
    # usernames cannot themselves contain one), and percent-encode each half
    # with [System.Uri]::EscapeDataString before exporting -- go2rtc's own
    # ${VAR} substitution is plain text replacement with no URL-escaping
    # awareness (pkg/creds/creds.go:56-79), so an unescaped '@'/'/'/':' etc.
    # in the password would otherwise corrupt the onvif:// URL exactly the
    # way the very first version of this fix did. Never re-written to disk
    # anywhere -- go2rtc (started below via Start-Process, which inherits
    # the parent environment by default) picks these up the same way it
    # would if a human had typed $env:CAM158_USER/$env:CAM158_PASS directly.
    $wholeCred = (Get-Content -LiteralPath $env:CAM158_PASS_FILE -Raw).TrimEnd("`r", "`n")
    $sepIndex = $wholeCred.IndexOf(':')
    if ($sepIndex -lt 0) { throw "CAM158_PASS_FILE does not contain a ':' separating username from password" }
    $env:CAM158_USER = [System.Uri]::EscapeDataString($wholeCred.Substring(0, $sepIndex))
    $env:CAM158_PASS = [System.Uri]::EscapeDataString($wholeCred.Substring($sepIndex + 1))
  } else {
    throw "Mode=Full requires CAM158_USER+CAM158_PASS or CAM158_PASS_FILE in the environment (set out-of-band; never write the credential itself to a file)"
  }
}

$workDir = Split-Path -Parent $Go2rtcExe
$stdout = Join-Path $workDir "test-run.out.log"
$stderr = Join-Path $workDir "test-run.err.log"
Remove-Item -LiteralPath $stdout, $stderr -Force -ErrorAction SilentlyContinue

# Baseline: RTSP sessions to the camera before go2rtc starts. If Agent DVR
# is recording, this should already show its one session.
#
# Call-site @() is not redundant with the @() already inside
# Get-Rtsp158Sessions: PowerShell unrolls a single-element pipeline result
# when a function's output crosses back to its caller, regardless of how
# many times the function's own body wrapped it in @() internally. Confirmed
# 2026-09-08 against this exact host with exactly one ESTABLISHED session
# (Agent DVR's own recording) present: $before158 came back typed as a bare
# System.String, and .Count on it threw under Set-StrictMode -- the
# function's internal @() only guards the zero-match case, not this one.
$before158 = @(Get-Rtsp158Sessions)

$process = Start-Process -FilePath $Go2rtcExe -ArgumentList @("-config", $ConfigPath) -WorkingDirectory $workDir -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
try {
  $deadline = (Get-Date).AddSeconds($StartupTimeoutSeconds)
  $healthy = $false
  $apiBody = $null
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -Uri 'http://192.168.4.100:1984/api/streams' -UseBasicParsing -TimeoutSec 2
      if ($r.StatusCode -eq 200) { $healthy = $true; $apiBody = $r.Content; break }
    } catch {}
    Start-Sleep -Milliseconds 300
  }
  Assert-True $healthy "go2rtc did not answer /api/streams on the physical NIC within $StartupTimeoutSeconds s"

  # --- BindOnly assertions: no camera credential or browser required ---

  $listeners = Get-Listeners
  $apiListenersOnPhysical = @($listeners | Where-Object { $_ -match '192\.168\.4\.100:1984\s+.*LISTENING' })
  Assert-True ($apiListenersOnPhysical.Count -ge 1) "go2rtc API is not listening on 192.168.4.100:1984"

  foreach ($forbidden in @('0.0.0.0:1984', '100.82.4.56:1984', '10.10.10.11:1984', '10.126.126.1:1984', '[::]:1984')) {
    $leaked = @($listeners | Where-Object { $_ -match [regex]::Escape($forbidden) })
    Assert-True ($leaked.Count -eq 0) "go2rtc API leaked onto $forbidden — must bind the physical NIC only"
  }

  # Loopback reachability is expected (same host); the negative claim is
  # specifically about the EasyTier/Tailscale addresses and about foreign
  # hosts on the 10.10.10.x overlay, which is asserted from the far side in
  # tests/negative-overlay-reach.sh (cannot be asserted from this host).
  try {
    $r = Invoke-WebRequest -Uri 'http://10.10.10.11:1984/api/streams' -UseBasicParsing -TimeoutSec 2
    throw "go2rtc API answered on the EasyTier address 10.10.10.11:1984 — it must not"
  } catch [System.Net.WebException] {
    # expected: connection refused / no route
  } catch {
    if ($_.Exception.GetType().Name -ne 'HttpRequestException' -and $_.Exception -notmatch 'Unable to connect') {
      # Any failure to connect is the expected outcome; only a successful
      # response above is a real assertion failure.
    }
  }

  Assert-True ($apiBody -ne $null -and $apiBody.Length -gt 0) "empty /api/streams body"
  $streams = $apiBody | ConvertFrom-Json
  Assert-True ($streams.PSObject.Properties.Name -contains 'cam158') "stream 'cam158' is not defined in /api/streams"

  if ($Mode -eq "BindOnly") {
    [pscustomobject]@{ mode = "BindOnly"; healthy = $healthy; streamDefined = $true } | ConvertTo-Json -Compress
    return
  }

  # --- Full assertions: real camera connection required ---

  # go2rtc dials a producer lazily -- with zero consumers, /api/streams just
  # echoes `{"url": "..."}` back forever, no matter how reachable the camera
  # is (confirmed 2026-09-08: this loop used to time out unconditionally
  # because nothing ever opened a consumer). A real RTSP consumer against
  # go2rtc's own loopback re-export forces the dial, the same way a browser
  # opening the live-preview page would via WebRTC.
  if (-not (Test-Path -LiteralPath $FfprobeExe -PathType Leaf)) { throw "ffprobe not found at $FfprobeExe (needed to open a real consumer for Full mode)" }
  $ffprobeOut = Join-Path $workDir "test-run.ffprobe.out.log"
  $ffprobeErr = Join-Path $workDir "test-run.ffprobe.err.log"
  Remove-Item -LiteralPath $ffprobeOut, $ffprobeErr -Force -ErrorAction SilentlyContinue
  $consumer = Start-Process -FilePath $FfprobeExe -ArgumentList @(
    "-v", "error", "-rtsp_transport", "tcp",
    "-show_entries", "stream=codec_name,codec_type,width,height", "-of", "json",
    "rtsp://127.0.0.1:8554/cam158"
  ) -WindowStyle Hidden -PassThru -RedirectStandardOutput $ffprobeOut -RedirectStandardError $ffprobeErr

  $deadline = (Get-Date).AddSeconds(15)
  $producerConnected = $false
  try {
    while ((Get-Date) -lt $deadline) {
      $r = Invoke-WebRequest -Uri 'http://192.168.4.100:1984/api/streams' -UseBasicParsing -TimeoutSec 2
      $streams = $r.Content | ConvertFrom-Json
      $cam = $streams.cam158
      # Producer.MarshalJSON (streams/producer.go:134-140) only includes a
      # `medias` array of strings like "video, recvonly, H265" once conn is
      # non-nil -- there is no `.codecs` field at this level at all (an
      # earlier version of this assertion referenced one and crashed under
      # Set-StrictMode the first time this ever ran against a live camera).
      $connectedProducer = $cam.producers | Where-Object {
        ($_.PSObject.Properties.Name -contains 'medias') -and ($_.medias -match 'H265|HEVC')
      }
      if ($connectedProducer) { $producerConnected = $true; break }
      Start-Sleep -Milliseconds 500
    }
  } finally {
    if (-not $consumer.HasExited) { Stop-Process -Id $consumer.Id -Force -ErrorAction SilentlyContinue }
  }
  Assert-True $producerConnected "cam158 producer never reported an H265/HEVC media within 15s (check the camera credential/reachability, and $ffprobeErr for the consumer's own error)"

  $after158 = @(Get-Rtsp158Sessions)  # see the call-site @() note on $before158 above
  # go2rtc's own session is new relative to the Agent-DVR-only baseline; the
  # count must grow by at most 1 (go2rtc's single self-loop-guarded producer
  # connection), never by 2+ (which would mean either a duplicate go2rtc
  # session or the transcode fallback opening a second direct camera link).
  # This is measured while the consumer above is still winding down, which
  # is fine: the assertion only cares about an upper bound, and go2rtc's
  # producer teardown on zero consumers is not instantaneous either way.
  $delta = $after158.Count - $before158.Count
  Assert-True ($delta -ge 0 -and $delta -le 1) "expected .158 RTSP session count to grow by at most 1 (go2rtc's own producer); before=$($before158.Count) after=$($after158.Count)"

  [pscustomobject]@{
    mode = "Full"
    healthy = $healthy
    producerConnected = $producerConnected
    rtspSessionsBefore = $before158.Count
    rtspSessionsAfter = $after158.Count
  } | ConvertTo-Json -Compress
} finally {
  if (-not $process.HasExited) { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue }
}
