[CmdletBinding()]
param(
  [string]$Go2rtcExe = "D:\tools\camera-go2rtc\go2rtc.exe",
  [string]$ConfigPath = "D:\tools\camera-go2rtc\go2rtc.yaml",
  [int]$StartupTimeoutSeconds = 15,
  # How long to hold the window open. The caller (a real browser sitting on
  # the dashboard home screen -- see the paired Playwright spec,
  # camera-home-screen-server-side-idle.spec.ts) should complete its own
  # dwell comfortably inside this window, not right up against its edge.
  [int]$WindowSeconds = 70
)

# Server-side companion to apps/dashboard/tests/e2e/camera-snapshot-card.spec.ts's
# client-side check. That test watches the BROWSER's own network activity (no
# WebSocket opened, no stream URL requested) for 2s -- real, but it only
# proves what Playwright's own event hooks can see from inside the page.
# PLAN_CAMERA.md §9's own acceptance wants the claim proven from the other
# side too: over a full 60s dwell, does go2rtc gain any new consumer for
# `cam158`, and does the camera's own RTSP session count at .158 move at
# all. Neither this script nor the Playwright spec needs CAM158_PASS --
# the claim under test is entirely about whether the DASHBOARD's home
# screen code talks to go2rtc, not about whether go2rtc's own producer can
# authenticate to the camera.
#
# Same real-process, real-netstat, real-HTTP-API discipline as
# passthrough.test.ps1 (this directory) -- no mocks.
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Get-Rtsp158SessionCount {
  @(netstat -ano | Select-String -Pattern '192\.168\.4\.158:554\s+ESTABLISHED').Count
}

function Get-Cam158ConsumerCount {
  # Observed for real (2026-09-08): this is NOT 0 even seconds after go2rtc
  # starts, with nothing external connected yet. go2rtc.yaml's second
  # cam158 producer is `ffmpeg:cam158#video=h264#hardware=cuda` -- go2rtc's
  # own syntax for "run ffmpeg consuming the cam158 stream itself" (the
  # self-loop-guarded H.264 fallback, add_consumer.go:25) -- which
  # registers as a real internal consumer of producer 0 as soon as the
  # config loads, independent of any external viewer. That baseline is
  # expected to be STABLE, not zero; what this test actually asserts is
  # that it does not change (no NEW consumer appears), the same
  # before/after delta discipline passthrough.test.ps1 already uses for
  # the .158 RTSP session count.
  $r = Invoke-WebRequest -Uri 'http://192.168.4.100:1984/api/streams' -UseBasicParsing -TimeoutSec 3
  $streams = $r.Content | ConvertFrom-Json
  if (-not $streams.cam158) { throw "stream 'cam158' is not defined in /api/streams" }
  @($streams.cam158.consumers).Count
}

if (-not (Test-Path -LiteralPath $Go2rtcExe -PathType Leaf)) { throw "go2rtc binary not found at $Go2rtcExe" }
if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) { throw "go2rtc config not found at $ConfigPath" }

$workDir = Split-Path -Parent $Go2rtcExe
$stdout = Join-Path $workDir "server-side-idle.out.log"
$stderr = Join-Path $workDir "server-side-idle.err.log"
Remove-Item -LiteralPath $stdout, $stderr -Force -ErrorAction SilentlyContinue

$process = Start-Process -FilePath $Go2rtcExe -ArgumentList @("-config", $ConfigPath) -WorkingDirectory $workDir -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
try {
  $deadline = (Get-Date).AddSeconds($StartupTimeoutSeconds)
  $healthy = $false
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -Uri 'http://192.168.4.100:1984/api/streams' -UseBasicParsing -TimeoutSec 2
      if ($r.StatusCode -eq 200) { $healthy = $true; break }
    } catch {}
    Start-Sleep -Milliseconds 300
  }
  if (-not $healthy) { throw "go2rtc did not answer /api/streams within $StartupTimeoutSeconds s" }

  $rtspBefore = Get-Rtsp158SessionCount
  $consumersBefore = Get-Cam158ConsumerCount
  # Signal readiness on stdout as soon as the baseline is captured, so the
  # paired Playwright spec (polling this script's own log/marker) knows it
  # is now safe to start its dwell inside the real window rather than
  # guessing a fixed head-start delay.
  Write-Output (@{ readyAt = (Get-Date).ToUniversalTime().ToString("o") } | ConvertTo-Json -Compress)

  Start-Sleep -Seconds $WindowSeconds

  $rtspAfter = Get-Rtsp158SessionCount
  $consumersAfter = Get-Cam158ConsumerCount

  [pscustomobject]@{
    windowSeconds    = $WindowSeconds
    rtspBefore       = $rtspBefore
    rtspAfter        = $rtspAfter
    consumersBefore  = $consumersBefore
    consumersAfter   = $consumersAfter
    rtspUnchanged    = ($rtspAfter -eq $rtspBefore)
    consumersUnchanged = ($consumersAfter -eq $consumersBefore)
  } | ConvertTo-Json -Compress
} finally {
  if (-not $process.HasExited) { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue }
}
