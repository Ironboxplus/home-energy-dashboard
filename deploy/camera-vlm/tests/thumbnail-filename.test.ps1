[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Assert-True {
  param([Parameter(Mandatory = $true)][bool]$Condition, [Parameter(Mandatory = $true)][string]$Message)
  if (-not $Condition) { throw "ASSERTION FAILED: $Message" }
}

. (Join-Path $PSScriptRoot "..\lib\thumbnail-filename.ps1")

$name = Get-EventThumbnailFilename -ObjectId 2 -EventStartIso "2026-09-08T01:00:00.000Z"
Assert-True ($name -eq "2_2026-09-08T01-00-00-000Z.jpg") "unexpected filename: $name"
Assert-True ($name -notmatch '[:]') "filename must not contain a colon -- illegal on Windows: $name"

# Real filesystem round-trip, not just a string check -- proves a file can
# actually be created under this exact name (a Windows-illegal character the
# string assertion above missed would fail here for real).
$tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("camera-vlm-thumb-test-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tempDir | Out-Null
try {
  $target = Join-Path $tempDir $name
  Set-Content -LiteralPath $target -Value "test"
  Assert-True (Test-Path -LiteralPath $target -PathType Leaf) "file was not actually created at the computed name: $target"
} finally {
  Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
}

# Two different objects narrated at the same instant (not a real scenario --
# object_id 2 is the only camera today -- but the naming scheme should not
# rely on that) must not collide.
$otherObject = Get-EventThumbnailFilename -ObjectId 3 -EventStartIso "2026-09-08T01:00:00.000Z"
Assert-True ($otherObject -ne $name) "different object_id must not produce the same filename: $otherObject vs $name"

[pscustomobject]@{ pass = $true } | ConvertTo-Json -Compress
