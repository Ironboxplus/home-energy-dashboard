# Populates the "戏曲" demo library (bootstrap-jellyfin.ps1's D:\opera) from
# the three real clips §0.2's investigation found on `.11` -- one file per
# genre folder, a minimal NFO per clip, then a library scan so Jellyfin
# actually indexes them (PLAN_GO2RTC_DATA.md §3.1).
#
# MATERIAL ONLY as of 2026-09-26 -- not yet run for real. The three source
# filenames/genre mapping below are exactly PLAN_GO2RTC_DATA.md §0.2's own
# measured facts, not guessed:
#   E:\vid\TS1.mp4        (80 MB)   -> 京剧
#   E:\vid\LSMVLV.mkv     (47 MB)   -> 豫剧
#   E:\vid\通知.mkv       (13.7 MB) -> 河北梆子  (Chinese filename; §0.2's own
#                                      note: it renders as mojibake in a
#                                      console, so this script finds it by
#                                      elimination -- "whichever .mkv in
#                                      -SourceDir is not LSMVLV.mkv" -- rather
#                                      than by typing the literal characters,
#                                      which would be one encoding mismatch
#                                      away from silently matching nothing.)
#
# Copies rather than moves: these are real source clips outside this
# library's own tree, and a failed run partway through must not have deleted
# anything the demo library's rebuild would need again.
#
# Usage (run ON `.11`, after bootstrap-jellyfin.ps1):
#   powershell -NoProfile -ExecutionPolicy Bypass -File prepare-demo-library.ps1
[CmdletBinding()]
param(
  [string]$LibraryRoot = "D:\opera",
  [string]$SourceDir = "E:\vid",
  [string]$JellyfinFfprobePath,
  [string]$BaseUrl = "http://127.0.0.1:8096",
  [string]$DataRoot = "C:\ProgramData\jellyfin-opera",
  [string]$InstallRoot = "C:\tools\jellyfin"
)

$ErrorActionPreference = "Stop"

if (-not $JellyfinFfprobePath) {
  # Reuses whichever jellyfin-ffmpeg install-jellyfin.ps1 already required to
  # exist -- same reasoning as that script's own encoding.xml: this demo
  # library must not quietly depend on a *different*, unmanaged ffprobe
  # somewhere else on PATH.
  $versionDir = Get-ChildItem -LiteralPath $InstallRoot -Directory -ErrorAction SilentlyContinue | Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName "jellyfin-ffmpeg\ffprobe.exe") } | Select-Object -First 1
  if (-not $versionDir) { throw "prepare-demo-library.ps1: could not find jellyfin-ffmpeg\ffprobe.exe under $InstallRoot -- pass -JellyfinFfprobePath explicitly" }
  $JellyfinFfprobePath = Join-Path $versionDir.FullName "jellyfin-ffmpeg\ffprobe.exe"
}
if (-not (Test-Path -LiteralPath $JellyfinFfprobePath)) { throw "prepare-demo-library.ps1: -JellyfinFfprobePath '$JellyfinFfprobePath' does not exist" }

$sourceMkvs = Get-ChildItem -LiteralPath $SourceDir -Filter "*.mkv" -ErrorAction Stop
$lsmvlv = $sourceMkvs | Where-Object { $_.Name -eq "LSMVLV.mkv" } | Select-Object -First 1
if (-not $lsmvlv) { throw "prepare-demo-library.ps1: $SourceDir\LSMVLV.mkv not found" }
$hebeiClip = $sourceMkvs | Where-Object { $_.FullName -ne $lsmvlv.FullName } | Select-Object -First 1
if (-not $hebeiClip) { throw "prepare-demo-library.ps1: expected a second .mkv in $SourceDir (河北梆子's clip, PLAN_GO2RTC_DATA.md §0.2's '通知.mkv') -- only found LSMVLV.mkv" }
$ts1Path = Join-Path $SourceDir "TS1.mp4"
if (-not (Test-Path -LiteralPath $ts1Path)) { throw "prepare-demo-library.ps1: $ts1Path not found" }

# {genre folder, source file, demo title, target filename}. Target filenames
# are plain ASCII on purpose -- exFAT (E:\, this source drive) and NTFS (D:\,
# the library drive) both tolerate the original Chinese filename fine, but a
# predictable ASCII name makes this script's own re-run idempotency check
# ("does the target already exist") trivial to read, and keeps the NFO's
# <title> (not the filename) as the one place the real Chinese title lives.
$plan = @(
  @{ Genre = "京剧"; Source = $ts1Path; Title = "京剧示例：TS1"; Target = "jingju-ts1.mp4" }
  @{ Genre = "豫剧"; Source = $lsmvlv.FullName; Title = "豫剧示例：LSMVLV"; Target = "yuju-lsmvlv.mkv" }
  @{ Genre = "河北梆子"; Source = $hebeiClip.FullName; Title = "河北梆子示例：通知"; Target = "hebeibangzi-tongzhi.mkv" }
)

foreach ($entry in $plan) {
  $genreDir = Join-Path $LibraryRoot $entry.Genre
  New-Item -ItemType Directory -Force -Path $genreDir | Out-Null
  $targetPath = Join-Path $genreDir $entry.Target

  Write-Host "prepare-demo-library: checking $($entry.Source) is readable (ffprobe)"
  $durationRaw = & $JellyfinFfprobePath -v error -show_entries format=duration -of csv=p=0 $entry.Source
  if ($LASTEXITCODE -ne 0 -or -not $durationRaw) { throw "prepare-demo-library.ps1: ffprobe could not read a duration from $($entry.Source) -- is it actually a valid media file?" }
  Write-Host "prepare-demo-library: $($entry.Source) is $([math]::Round([double]$durationRaw, 1))s"

  if (-not (Test-Path -LiteralPath $targetPath)) {
    Write-Host "prepare-demo-library: copying -> $targetPath"
    Copy-Item -LiteralPath $entry.Source -Destination $targetPath -Force
  } else {
    Write-Host "prepare-demo-library: $targetPath already exists -- not re-copying"
  }

  $nfoPath = [System.IO.Path]::ChangeExtension($targetPath, ".nfo")
  if (-not (Test-Path -LiteralPath $nfoPath)) {
    # Minimal on purpose, per PLAN_GO2RTC_DATA.md §3.1's own spec -- just
    # enough for Jellyfin's NFO importer to set a real title/genre instead of
    # deriving them from the (deliberately generic) ASCII filename.
    $nfoXml = "<?xml version=`"1.0`" encoding=`"utf-8`"?>`n<movie>`n  <title>$($entry.Title)</title>`n  <genre>$($entry.Genre)</genre>`n</movie>`n"
    [System.IO.File]::WriteAllText($nfoPath, $nfoXml, [System.Text.UTF8Encoding]::new($false))
  }
}

$apiKeyFile = Join-Path $DataRoot "private\dashboard-api-key.txt"
if (Test-Path -LiteralPath $apiKeyFile) {
  Write-Host "prepare-demo-library: triggering a library scan"
  $token = (Get-Content -LiteralPath $apiKeyFile -Raw).Trim()
  $headers = @{ "X-Emby-Authorization" = "MediaBrowser Client=`"prepare-demo-library`", Device=`"prepare-demo-library`", DeviceId=`"prepare-demo-library`", Version=`"1.0.0`", Token=`"$token`"" }
  Invoke-RestMethod -Method Post -Uri "$BaseUrl/Library/Refresh" -Headers $headers -TimeoutSec 15 | Out-Null
  Write-Host "prepare-demo-library: scan triggered. It runs asynchronously -- check Jellyfin's own dashboard (or GET /Items?userId=<id>) after a minute or two before assuming it failed."
} else {
  Write-Warning "prepare-demo-library: $apiKeyFile not found -- run bootstrap-jellyfin.ps1 first. Files are copied and NFO'd, but Jellyfin has not been asked to scan them yet; it will pick them up on its own next scheduled scan regardless."
}

Write-Host "prepare-demo-library: done -- $($plan.Count) clips under $LibraryRoot."
