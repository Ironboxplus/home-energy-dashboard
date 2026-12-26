# Installs Jellyfin's Windows "portable" build on `.11` as the戏曲 demo's
# metadata/progress source (PLAN_GO2RTC_DATA.md §0.3④/§3.1). Not a stand-in
# for a real Jellyfin server -- this is real Jellyfin, unmodified, run
# loopback-only: `.88`/the browser never talk to it directly, only go2rtc's
# own internal/datasession module does (proxying its anonymous image
# endpoint) and this dashboard's server side does (catalog/progress, over a
# new frp STCP tunnel -- see deploy/opera-jellyfin/README.md).
#
# MATERIAL ONLY as of 2026-09-26: written from Jellyfin's own documented
# portable-Windows layout and startup-wizard/config API, NOT yet run against
# a real `.11` install. Every place this comment says "measured" is
# genuinely measured (this repo's own §0.2 investigation); every place it
# says "documented"/"expected" is Jellyfin's own published behavior, taken
# on faith the way this repo does NOT normally take things on faith --
# re-verify against the real Jellyfin version actually downloaded before
# trusting this blindly, and update this comment with what was actually
# observed once it has been run for real (same discipline PLAN_GO2RTC_DATA.md
# §3.1 asks of bootstrap-jellyfin.ps1/prepare-demo-library.ps1).
#
# Idempotent: re-running with the same -ZipPath/-InstallRoot either extracts
# a fresh copy under a new version-stamped folder (if a newer zip is given)
# or leaves an existing extraction alone, and Register-ScheduledTask -Force
# always replaces rather than duplicates the task.
#
# Usage (run ON `.11`, as an administrator):
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-jellyfin.ps1 `
#     -ZipPath D:\Downloads\jellyfin_10.10.6_windows-x64.zip -RunAsUser "cyk"
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$ZipPath,
  [Parameter(Mandatory = $true)][string]$RunAsUser,
  # C:, not D:/E: -- both of those are exFAT with no ACL support at all
  # (ENV.md §5.6.1, measured via `fsutil fsinfo volumeinfo`), and this
  # install's own private/ directory (admin password, dashboard API key,
  # written by bootstrap-jellyfin.ps1) needs a filesystem that can actually
  # restrict who reads it.
  [string]$InstallRoot = "C:\tools\jellyfin",
  [string]$DataRoot = "C:\ProgramData\jellyfin-opera",
  [string]$TaskName = "OperaJellyfinRuntime",
  [int]$HttpPort = 8096
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $ZipPath)) { throw "install-jellyfin.ps1: -ZipPath '$ZipPath' does not exist" }

# Jellyfin's own portable-Windows release filenames are versioned
# (`jellyfin_<version>_windows-<arch>.zip`); parsed here only to name the
# extraction folder something a human can read at a glance, not because
# anything downstream depends on parsing succeeding -- an unparseable name
# falls back to a timestamp, which is just as unique.
$zipName = [System.IO.Path]::GetFileNameWithoutExtension($ZipPath)
$versionMatch = [regex]::Match($zipName, "jellyfin[_-]?(?<version>[\d.]+)")
$version = if ($versionMatch.Success) { $versionMatch.Groups["version"].Value } else { (Get-Date -Format "yyyyMMdd-HHmmss") }
$extractRoot = Join-Path $InstallRoot $version

if (Test-Path -LiteralPath (Join-Path $extractRoot "jellyfin.exe")) {
  Write-Host "install-jellyfin: $extractRoot already has jellyfin.exe -- skipping re-extraction (delete it first to force a clean unzip)."
} else {
  New-Item -ItemType Directory -Force -Path $extractRoot | Out-Null
  Write-Host "install-jellyfin: extracting $ZipPath -> $extractRoot"
  Expand-Archive -LiteralPath $ZipPath -DestinationPath $extractRoot -Force
  # Some Jellyfin portable zips wrap everything in one top-level folder
  # (`jellyfin_10.10.6/`) instead of extracting flat; flatten it so
  # $extractRoot\jellyfin.exe is always where this script (and the scheduled
  # task below) expects it, regardless of which shape this particular zip
  # used -- documented, not measured, since which shape THIS zip uses is
  # unknown until it has actually been downloaded and unzipped for real.
  if (-not (Test-Path -LiteralPath (Join-Path $extractRoot "jellyfin.exe"))) {
    $nested = Get-ChildItem -LiteralPath $extractRoot -Directory | Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName "jellyfin.exe") } | Select-Object -First 1
    if (-not $nested) { throw "install-jellyfin.ps1: could not find jellyfin.exe anywhere under $extractRoot after extraction -- is $ZipPath really the Windows portable build?" }
    Get-ChildItem -LiteralPath $nested.FullName | Move-Item -Destination $extractRoot -Force
    Remove-Item -LiteralPath $nested.FullName -Recurse -Force
  }
}

$jellyfinExe = Join-Path $extractRoot "jellyfin.exe"
# Measured on jellyfin_12.1-amd64.zip (2026-09-28): the bundled ffmpeg.exe /
# ffprobe.exe sit right next to jellyfin.exe. Older builds were documented to
# ship them under jellyfin-ffmpeg\, so that layout is still accepted.
$ffmpegExe = Join-Path $extractRoot "ffmpeg.exe"
if (-not (Test-Path -LiteralPath $ffmpegExe)) { $ffmpegExe = Join-Path (Join-Path $extractRoot "jellyfin-ffmpeg") "ffmpeg.exe" }
if (-not (Test-Path -LiteralPath $ffmpegExe)) {
  throw ("install-jellyfin.ps1: no bundled jellyfin-ffmpeg found at $ffmpegExe. " +
    "PLAN_GO2RTC_DATA.md §3.1 asks this to error rather than silently fall back to a system ffmpeg -- " +
    "download the 'jellyfin-ffmpeg' bundle separately (matching this Jellyfin version) and place it at that path, then re-run.")
}

$dataDir = Join-Path $DataRoot "data"
$cacheDir = Join-Path $DataRoot "cache"
$logDir = Join-Path $DataRoot "log"
$configDir = Join-Path $DataRoot "config"
$privateDir = Join-Path $DataRoot "private"
New-Item -ItemType Directory -Force -Path $dataDir, $cacheDir, $logDir, $configDir, $privateDir | Out-Null
# NTFS ACL (C: supports it, unlike D:/E: -- see this file's own top comment):
# restrict the private/ directory to SYSTEM + Administrators up front, before
# bootstrap-jellyfin.ps1 ever writes a secret into it, the same "lock the
# directory down before anything sensitive lands in it" ordering
# deploy/camera-vlm's own private/ convention uses.
icacls $privateDir /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "BUILTIN\Administrators:(OI)(CI)F" | Out-Null

# network.xml: documented (not yet measured against this exact Jellyfin
# version) to control the ports Jellyfin listens on, but Jellyfin's own
# network stack binds all interfaces by default regardless of this file's
# contents in every version this comment's author could find documentation
# for -- so this is a best-effort loopback-preference hint, and the
# New-NetFirewallRule below is the mechanism actually being trusted for the
# "does not directly serve the browser/`.88`" property PLAN_GO2RTC_DATA.md
# §0.3④ requires. Re-verify after a real install: `netstat -ano | findstr
# :8096` should show 127.0.0.1 only if network.xml's binding behaved as
# hoped, and the firewall rule below is the backstop either way.
$networkXmlPath = Join-Path $configDir "network.xml"
if (-not (Test-Path -LiteralPath $networkXmlPath)) {
  $networkXml = @"
<?xml version="1.0" encoding="utf-8"?>
<NetworkConfiguration>
  <RequireHttps>false</RequireHttps>
  <PublicHttpPort>$HttpPort</PublicHttpPort>
  <InternalHttpPort>$HttpPort</InternalHttpPort>
  <EnableRemoteAccess>false</EnableRemoteAccess>
  <EnableUPnP>false</EnableUPnP>
  <IsRemoteIPFilterBlacklist>false</IsRemoteIPFilterBlacklist>
  <LocalNetworkAddresses>
    <string>127.0.0.1</string>
  </LocalNetworkAddresses>
</NetworkConfiguration>
"@
  [System.IO.File]::WriteAllText($networkXmlPath, $networkXml, [System.Text.UTF8Encoding]::new($false))
}

# Belt-and-suspenders that does not depend on network.xml's binding behavior
# at all: block inbound to $HttpPort from anything but the loopback adapter.
# Idempotent (Get-NetFirewallRule check first) so re-running this script
# does not pile up duplicate rules.
$firewallRuleName = "OperaJellyfin-BlockNonLoopback-$HttpPort"
if (-not (Get-NetFirewallRule -DisplayName $firewallRuleName -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -DisplayName $firewallRuleName -Direction Inbound -Protocol TCP -LocalPort $HttpPort -Action Block -RemoteAddress Any | Out-Null
  # A Block rule alone would also block loopback traffic (Windows Firewall
  # has no "allow loopback, block everything else" single rule) unless a
  # higher-priority Allow-from-loopback rule exists first -- Windows evaluates
  # the most specific/highest-priority matching rule, and an explicit loopback
  # allow always wins over a same-port blanket block.
  New-NetFirewallRule -DisplayName "OperaJellyfin-AllowLoopback-$HttpPort" -Direction Inbound -Protocol TCP -LocalPort $HttpPort -Action Allow -RemoteAddress "127.0.0.1" | Out-Null
}

# encoding.xml: NVENC hardware acceleration + the bundled jellyfin-ffmpeg,
# per PLAN_GO2RTC_DATA.md §3.1. Field names documented against Jellyfin's
# EncodingOptions schema; NOT yet confirmed against a real running instance
# on this exact version (Jellyfin has occasionally renamed fields across
# major versions -- if bootstrap-jellyfin.ps1's later /System/Configuration
# read-back does not show these values applied, that is real signal this
# needs updating for whatever version was actually downloaded).
$encodingXmlPath = Join-Path $configDir "encoding.xml"
if (-not (Test-Path -LiteralPath $encodingXmlPath)) {
  $encodingXml = @"
<?xml version="1.0" encoding="utf-8"?>
<EncodingOptions>
  <HardwareAccelerationType>nvenc</HardwareAccelerationType>
  <EncoderAppPath>$ffmpegExe</EncoderAppPath>
  <EncoderAppPathDisplay>$ffmpegExe</EncoderAppPathDisplay>
  <EnableHardwareEncoding>true</EnableHardwareEncoding>
  <EnableTonemapping>true</EnableTonemapping>
</EncodingOptions>
"@
  [System.IO.File]::WriteAllText($encodingXmlPath, $encodingXml, [System.Text.UTF8Encoding]::new($false))
}

# Scheduled task, not a console window someone has to keep open -- same
# reasoning and same S4U/hidden shape as deploy/camera-vlm/install-scheduled-task.ps1
# (see that file's own header for why S4U specifically). AtStartup only (no daily
# trigger -- this is a long-running server, not a nightly batch job).
#
# Restarting after a crash is the host supervisor's job, not Task Scheduler's:
# RestartCount only fires when a task fails to START, never when jellyfin.exe exits
# non-zero (docs/plans/PLAN_HOST_SUPERVISION.md). The task therefore starts
# deploy/host-supervisor/supervise-process.ps1 (installed next to this script's
# deployment as D:\tools\host-supervisor\), which runs jellyfin.exe and restarts it
# with back-off, forever.
$supervisorInstaller = Join-Path (Split-Path -Parent $PSScriptRoot) "host-supervisor\install-supervised-task.ps1"
if (-not (Test-Path -LiteralPath $supervisorInstaller)) { $supervisorInstaller = "D:\tools\host-supervisor\install-supervised-task.ps1" }
& $supervisorInstaller `
  -TaskName $TaskName -Exe $jellyfinExe `
  -Arguments @("--datadir", $dataDir, "--configdir", $configDir, "--cachedir", $cacheDir, "--ffmpeg", $ffmpegExe) `
  -WorkingDirectory $extractRoot -LogDir (Join-Path $DataRoot "supervisor") `
  -Trigger Boot -DelayMinutes 1 -RunAsUser $RunAsUser -LogonType S4U
Write-Host "install-jellyfin: registered scheduled task '$TaskName' (AtStartup +1min, runs as $RunAsUser, S4U, supervised restart with back-off)."

Write-Host "install-jellyfin: starting '$TaskName' now for first-run verification"
Start-ScheduledTask -TaskName $TaskName

$ready = $false
foreach ($attempt in 1..60) {
  Start-Sleep -Milliseconds 500
  # curl.exe, not Invoke-WebRequest -NoProxy: `.11` runs these scripts under
  # Windows PowerShell 5.1, which has no -NoProxy, so the call would throw on
  # every attempt and this loop could never see Jellyfin come up.
  $status = & curl.exe -s -o NUL -w "%{http_code}" --max-time 3 --noproxy "*" "http://127.0.0.1:$HttpPort/health"
  if ($status -eq "200") { $ready = $true; break }
}
if (-not $ready) {
  Write-Warning "install-jellyfin: Jellyfin did not answer http://127.0.0.1:$HttpPort/health within 30s. Check $logDir for its own log before assuming this script's config is wrong -- first boot (schema init) can be slower than that on some builds."
} else {
  Write-Host "install-jellyfin: Jellyfin answered http://127.0.0.1:$HttpPort/health -- installed. Run bootstrap-jellyfin.ps1 next."
}
