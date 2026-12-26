# Drives Jellyfin's own first-run startup wizard API + admin API to turn a
# freshly-installed, unconfigured Jellyfin (install-jellyfin.ps1) into one
# with an admin account, a "戏曲" library pointed at D:\opera with trickplay
# extraction on, and an API key this dashboard's server side
# (src/server/opera/jellyfin-client.ts) can use -- all without a human ever
# opening Jellyfin's own web UI (PLAN_GO2RTC_DATA.md §3.1).
#
# MATERIAL ONLY as of 2026-09-26, same caveat as install-jellyfin.ps1's own
# header: written from Jellyfin's documented Startup/Users/Library/Auth REST
# API, not yet run against a real instance. Two endpoints in particular are
# marked ASSUMED below (the exact /Auth/Keys response shape, and whether
# /Library/VirtualFolders accepts LibraryOptions inline vs. needing a
# separate /Library/VirtualFolders/LibraryOptions PATCH) -- if this script
# fails at either step, that mismatch is real, useful signal for whoever runs
# it first, not a sign the whole approach is wrong.
#
# Idempotent by checking install-jellyfin.ps1's own private/ directory: if
# admin.txt already exists, the wizard steps are skipped (Jellyfin's startup
# wizard itself is one-time-only server-side, and there is no supported way
# to re-run it) and this script only ensures the library and API key exist,
# creating whichever one is still missing.
#
# Usage (run ON `.11`, after install-jellyfin.ps1 has Jellyfin answering
# http://127.0.0.1:8096/health):
#   powershell -NoProfile -ExecutionPolicy Bypass -File bootstrap-jellyfin.ps1
[CmdletBinding()]
param(
  [string]$BaseUrl = "http://127.0.0.1:8096",
  [string]$AdminUsername = "opera-admin",
  [string]$LibraryName = "戏曲",
  [string]$LibraryPath = "D:\opera",
  [string]$DataRoot = "C:\ProgramData\jellyfin-opera",
  [string]$AppName = "home-dashboard"
)

$ErrorActionPreference = "Stop"
# Everything here talks to Jellyfin on loopback. `.11` may have a system proxy
# set (v2rayN), which Windows PowerShell 5.1's Invoke-RestMethod would honor;
# 5.1 has no -NoProxy, so turn the default proxy off for this process instead.
[System.Net.WebRequest]::DefaultWebProxy = $null

$privateDir = Join-Path $DataRoot "private"
New-Item -ItemType Directory -Force -Path $LibraryPath | Out-Null
New-Item -ItemType Directory -Force -Path $privateDir | Out-Null
icacls $privateDir /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "BUILTIN\Administrators:(OI)(CI)F" | Out-Null

$adminPasswordFile = Join-Path $privateDir "admin.txt"
$apiKeyFile = Join-Path $privateDir "dashboard-api-key.txt"
$userIdFile = Join-Path $privateDir "admin-user-id.txt"

function Invoke-Jellyfin {
  param([string]$Method, [string]$Path, [hashtable]$Body, [string]$Token)
  $uri = "$BaseUrl$Path"
  $headers = @{}
  # Jellyfin's own auth header format -- documented, matches every published
  # Jellyfin API client. The quoted-token form (not a bearer token) is
  # deliberate; Jellyfin rejects a plain `Authorization: Bearer <token>`.
  # Sent on every call, token or not: v12.1's AuthenticateUserByName builds
  # the new session from this header's Client/Device/DeviceId/Version and
  # answers 400 (ArgumentNullException request.App) when they are missing.
  # The header is the standard `Authorization`: v12.1 only reads
  # X-Emby-Authorization when EnableLegacyAuthorization is on, and it is off
  # by default (AuthorizationContext.GetAuthorizationDictionary; measured on
  # `.11`, 2026-09-28).
  $authorization = "MediaBrowser Client=`"$AppName`", Device=`"opera-jellyfin-bootstrap`", DeviceId=`"opera-jellyfin-bootstrap`", Version=`"1.0.0`""
  if ($Token) { $authorization += ", Token=`"$Token`"" }
  $headers["Authorization"] = $authorization
  # UTF-8 bytes, not a string: Windows PowerShell 5.1 sends a string body as
  # ISO-8859-1, which turns "戏曲" into "??".
  if ($Body) {
    $jsonBytes = [System.Text.Encoding]::UTF8.GetBytes(($Body | ConvertTo-Json -Depth 10))
    return Invoke-RestMethod -Method $Method -Uri $uri -Headers $headers -ContentType "application/json; charset=utf-8" -Body $jsonBytes -TimeoutSec 15
  }
  return Invoke-RestMethod -Method $Method -Uri $uri -Headers $headers -ContentType "application/json" -TimeoutSec 15
}

$ready = $false
foreach ($attempt in 1..40) {
  $status = & curl.exe -s -o NUL -w "%{http_code}" --max-time 3 --noproxy "*" "$BaseUrl/health"
  if ($status -eq "200") { $ready = $true; break }
  Start-Sleep -Milliseconds 500
}
if (-not $ready) { throw "bootstrap-jellyfin.ps1: $BaseUrl/health never answered -- is install-jellyfin.ps1's scheduled task running?" }

$alreadyBootstrapped = Test-Path -LiteralPath $adminPasswordFile
if (-not $alreadyBootstrapped) {
  Write-Host "bootstrap-jellyfin: running the first-run startup wizard"
  # RandomNumberGenerator::GetBytes(int) is .NET 6+; `.11` runs 5.1 on .NET Framework.
  $passwordBytes = New-Object byte[] 24
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($passwordBytes)
  $rng.Dispose()
  $adminPassword = [Convert]::ToBase64String($passwordBytes)

  # Wizard sequence per Jellyfin's own Startup controller. `UICulture`/
  # `MetadataCountryCode`/`PreferredMetadataLanguage` are cosmetic; this demo
  # has no remote-access/UPnP requirement (go2rtc/frp already own that
  # boundary, per this repo's own §0.3④ decision), so both are explicitly off.
  Invoke-Jellyfin -Method Post -Path "/Startup/Configuration" -Body @{ UICulture = "zh-CN"; MetadataCountryCode = "CN"; PreferredMetadataLanguage = "zh" } | Out-Null
  # Measured on 12.1.0: StartupRemoteAccessDto is only {EnableRemoteAccess}
  # (additionalProperties false), and POST /Startup/User answers 404 until a
  # GET /Startup/User has created the initial user it then renames.
  Invoke-Jellyfin -Method Post -Path "/Startup/RemoteAccess" -Body @{ EnableRemoteAccess = $false } | Out-Null
  Invoke-Jellyfin -Method Get -Path "/Startup/User" | Out-Null
  Invoke-Jellyfin -Method Post -Path "/Startup/User" -Body @{ Name = $AdminUsername; Password = $adminPassword } | Out-Null
  Invoke-Jellyfin -Method Post -Path "/Startup/Complete" | Out-Null

  [System.IO.File]::WriteAllText($adminPasswordFile, $adminPassword, [System.Text.UTF8Encoding]::new($false))
  Write-Host "bootstrap-jellyfin: wizard complete, admin password written to $adminPasswordFile"
} else {
  Write-Host "bootstrap-jellyfin: $adminPasswordFile already exists -- skipping the (one-time-only) startup wizard"
}

$adminPassword = (Get-Content -LiteralPath $adminPasswordFile -Raw).Trim()
$authResponse = Invoke-Jellyfin -Method Post -Path "/Users/AuthenticateByName" -Body @{ Username = $AdminUsername; Pw = $adminPassword }
$token = $authResponse.AccessToken
$userId = $authResponse.User.Id
if (-not $token -or -not $userId) { throw "bootstrap-jellyfin.ps1: /Users/AuthenticateByName did not return AccessToken/User.Id -- check credentials in $adminPasswordFile are still correct" }
[System.IO.File]::WriteAllText($userIdFile, $userId, [System.Text.UTF8Encoding]::new($false))

$existingLibraries = Invoke-Jellyfin -Method Get -Path "/Library/VirtualFolders" -Token $token
$libraryExists = $existingLibraries | Where-Object { $_.Name -eq $LibraryName }
if (-not $libraryExists) {
  Write-Host "bootstrap-jellyfin: creating library '$LibraryName' -> $LibraryPath"
  # Checked against the v12.1 source (LibraryStructureController.
  # AddVirtualFolder): name/collectionType/paths are query parameters, the
  # body is AddVirtualFolderDto {LibraryOptions}; query `paths`, when given,
  # overwrite LibraryOptions.PathInfos.
  # homevideos, not movies (changed 2026-09-28, before the first real run): a
  # movies library matches every file against TMDB online, so a performance
  # called 打金枝 could come back retitled and re-postered as some unrelated
  # film. Home videos keep the filename as the title and take the poster from
  # a frame of the video itself; jellyfin-client.ts already lists `Video`.
  $libraryBody = @{
    name = $LibraryName
    collectionType = "homevideos"
    paths = @($LibraryPath)
    refreshLibrary = $false
    libraryOptions = @{
      PathInfos = @(@{ Path = $LibraryPath })
      EnableTrickplayImageExtraction = $true
      ExtractTrickplayImagesDuringLibraryScan = $true
      SaveTrickplayWithMedia = $true
      EnableChapterImageExtraction = $true
    }
  }
  Invoke-Jellyfin -Method Post -Path "/Library/VirtualFolders?name=$([uri]::EscapeDataString($LibraryName))&collectionType=homevideos&paths=$([uri]::EscapeDataString($LibraryPath))&refreshLibrary=false" -Body $libraryBody -Token $token | Out-Null
} else {
  Write-Host "bootstrap-jellyfin: library '$LibraryName' already exists -- leaving its LibraryOptions alone"
}

if (-not (Test-Path -LiteralPath $apiKeyFile)) {
  Write-Host "bootstrap-jellyfin: creating an API key for '$AppName'"
  Invoke-Jellyfin -Method Post -Path "/Auth/Keys?app=$([uri]::EscapeDataString($AppName))" -Token $token | Out-Null
  # Checked against the v12.1 source (ApiKeyController): POST /Auth/Keys
  # answers 204 with no body, so the key is read back via GET /Auth/Keys
  # (QueryResult<AuthenticationInfo>) and matched by AppName, newest first in
  # case a prior partial run already created one.
  $keys = Invoke-Jellyfin -Method Get -Path "/Auth/Keys" -Token $token
  $matching = $keys.Items | Where-Object { $_.AppName -eq $AppName } | Sort-Object -Property DateCreated -Descending | Select-Object -First 1
  if (-not $matching -or -not $matching.AccessToken) { throw "bootstrap-jellyfin.ps1: created an API key but could not read it back via GET /Auth/Keys -- inspect that response shape by hand and fix this script's field names" }
  [System.IO.File]::WriteAllText($apiKeyFile, $matching.AccessToken, [System.Text.UTF8Encoding]::new($false))
} else {
  Write-Host "bootstrap-jellyfin: $apiKeyFile already exists -- leaving the existing API key alone"
}

Write-Host "bootstrap-jellyfin: done."
Write-Host "  admin username     : $AdminUsername"
Write-Host "  admin password file: $adminPasswordFile (NTFS ACL: SYSTEM + Administrators only)"
Write-Host "  dashboard API key  : $apiKeyFile (same ACL)"
Write-Host "  admin userId (not secret, needed for OPERA_JELLYFIN_USER_ID): $userId"
Write-Host "Next: prepare-demo-library.ps1, then deploy/opera-jellyfin/README.md's frp + `.88` secret steps."
