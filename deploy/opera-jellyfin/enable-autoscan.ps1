# Makes the 戏曲 library pick up new files on its own (user, 2026-10-01:
# "jellyfin要自动扫描片库"). Before this, freshly downloaded performances only
# appeared after someone triggered /Library/Refresh by hand.
#
#   1. Real-time monitoring on the library (LibraryOptions.EnableRealtimeMonitor):
#      Jellyfin watches D:\opera and adds a new file shortly after it appears.
#   2. The "Scan Media Library" scheduled task runs every hour, as the backstop
#      for anything the file watcher misses.
#   3. One scan right now.
#
# Idempotent: re-running only re-applies the same settings. Uses the
# dashboard's own API key from bootstrap-jellyfin.ps1's private/ directory and
# never prints it.
#
# Usage (run ON `.11`):
#   powershell -NoProfile -ExecutionPolicy Bypass -File enable-autoscan.ps1
[CmdletBinding()]
param(
  [string]$BaseUrl = "http://127.0.0.1:8096",
  [string]$LibraryName = "戏曲",
  [string]$DataRoot = "C:\ProgramData\jellyfin-opera",
  [int]$ScanIntervalHours = 1
)

$ErrorActionPreference = "Stop"
# Loopback only; keep v2rayN's system proxy out of it (same as bootstrap-jellyfin.ps1).
[System.Net.WebRequest]::DefaultWebProxy = $null

$apiKey = (Get-Content -LiteralPath (Join-Path $DataRoot "private\dashboard-api-key.txt") -Raw).Trim()
$headers = @{ Authorization = "MediaBrowser Client=`"home-dashboard`", Device=`"opera-jellyfin-autoscan`", DeviceId=`"opera-jellyfin-autoscan`", Version=`"1.0.0`", Token=`"$apiKey`"" }

function Invoke-Jellyfin {
  param([string]$Method, [string]$Path, $Body)
  $uri = "$BaseUrl$Path"
  if ($null -ne $Body) {
    # UTF-8 bytes: Windows PowerShell 5.1 would send a string body as ISO-8859-1.
    $jsonBytes = [System.Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $Body -Depth 20))
    return Invoke-RestMethod -Method $Method -Uri $uri -Headers $headers -ContentType "application/json; charset=utf-8" -Body $jsonBytes -TimeoutSec 15
  }
  return Invoke-RestMethod -Method $Method -Uri $uri -Headers $headers -TimeoutSec 15
}

# Every `(Invoke-Jellyfin …) | Where-Object` below keeps its parentheses: 5.1's
# Invoke-RestMethod emits a JSON array as ONE object, so without them
# Where-Object sees the whole array and `.Id` becomes every task's id joined
# into the URL (a 404, measured on `.11` 2026-10-01).

# 1. Real-time monitoring. The whole LibraryOptions object goes back, with one field changed.
$library = (Invoke-Jellyfin -Method Get -Path "/Library/VirtualFolders") | Where-Object { $_.Name -eq $LibraryName }
if (-not $library) { throw "enable-autoscan.ps1: no library named '$LibraryName'" }
$options = $library.LibraryOptions
$options.EnableRealtimeMonitor = $true
Invoke-Jellyfin -Method Post -Path "/Library/VirtualFolders/LibraryOptions" -Body @{ Id = $library.ItemId; LibraryOptions = $options } | Out-Null
$after = ((Invoke-Jellyfin -Method Get -Path "/Library/VirtualFolders") | Where-Object { $_.Name -eq $LibraryName }).LibraryOptions.EnableRealtimeMonitor
Write-Host "realtime monitor on '$LibraryName': $after"

# 2. Scheduled scan every N hours (replaces the task's triggers).
$task = (Invoke-Jellyfin -Method Get -Path "/ScheduledTasks") | Where-Object { $_.Key -eq "RefreshLibrary" }
if (-not $task) { throw "enable-autoscan.ps1: no RefreshLibrary scheduled task" }
$ticks = [int64]$ScanIntervalHours * 36000000000
Invoke-Jellyfin -Method Post -Path "/ScheduledTasks/$($task.Id)/Triggers" -Body @(@{ Type = "IntervalTrigger"; IntervalTicks = $ticks }) | Out-Null
$triggers = (Invoke-Jellyfin -Method Get -Path "/ScheduledTasks/$($task.Id)").Triggers | ForEach-Object { "$($_.Type) every $([TimeSpan]::FromTicks($_.IntervalTicks))" }
Write-Host "'$($task.Name)' triggers: $($triggers -join '; ')"

# 3. Scan now.
Invoke-Jellyfin -Method Post -Path "/Library/Refresh" | Out-Null
Write-Host "library scan started"
