[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Assert-True {
  param([Parameter(Mandatory = $true)][bool]$Condition, [Parameter(Mandatory = $true)][string]$Message)
  if (-not $Condition) { throw "ASSERTION FAILED: $Message" }
}

. (Join-Path $PSScriptRoot "..\lib\deployment-integrity.ps1")

$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("camera-vlm-drift-test-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $tempRoot "lib") | Out-Null

try {
  "alpha content" | Set-Content -LiteralPath (Join-Path $tempRoot "a.ps1") -NoNewline
  "beta content" | Set-Content -LiteralPath (Join-Path $tempRoot "lib\b.ps1") -NoNewline

  $hashA = (Get-FileHash -LiteralPath (Join-Path $tempRoot "a.ps1") -Algorithm SHA256).Hash
  $hashB = (Get-FileHash -LiteralPath (Join-Path $tempRoot "lib\b.ps1") -Algorithm SHA256).Hash
  $manifestPath = Join-Path $tempRoot "deployment-manifest.json"
  ([ordered]@{ "a.ps1" = $hashA; "lib\b.ps1" = $hashB }) | ConvertTo-Json | Set-Content -LiteralPath $manifestPath

  # --- a manifest that matches real on-disk file hashes must pass ---
  $ok = Test-DeploymentManifest -ManifestPath $manifestPath -Root $tempRoot
  Assert-True $ok.ok "a manifest that matches real on-disk file hashes must pass, got: $($ok.reason)"

  # --- the actual incident this exists to catch: one of two coupled files
  # silently edited (or never redeployed to match a sibling) after the
  # manifest was generated. A real negative case, not asserted by
  # inspection: the function is genuinely called against genuinely
  # mismatched real files here. ---
  "beta content -- MUTATED" | Set-Content -LiteralPath (Join-Path $tempRoot "lib\b.ps1") -NoNewline
  $drifted = Test-DeploymentManifest -ManifestPath $manifestPath -Root $tempRoot
  Assert-True (-not $drifted.ok) "an edited file must be reported as drifted, not silently pass"
  Assert-True ($drifted.reason -like "*b.ps1*") "the drift reason must name the specific file that doesn't match, got: $($drifted.reason)"
  "beta content" | Set-Content -LiteralPath (Join-Path $tempRoot "lib\b.ps1") -NoNewline

  # --- a manifest-listed file that's simply missing on disk must fail, not
  # be silently skipped ---
  Remove-Item -LiteralPath (Join-Path $tempRoot "a.ps1")
  $missing = Test-DeploymentManifest -ManifestPath $manifestPath -Root $tempRoot
  Assert-True (-not $missing.ok) "a manifest-listed file that's missing on disk must fail"
  Assert-True ($missing.reason -like "*a.ps1*") "the missing-file reason must name the specific file, got: $($missing.reason)"
  "alpha content" | Set-Content -LiteralPath (Join-Path $tempRoot "a.ps1") -NoNewline

  # --- missing manifest entirely: fail closed, same philosophy as
  # Test-GpuMemoryHeadroomSufficient's nvidia-smi-unavailable case -- "can't
  # prove it's consistent" must never be treated as "probably fine" ---
  $noManifest = Test-DeploymentManifest -ManifestPath (Join-Path $tempRoot "does-not-exist.json") -Root $tempRoot
  Assert-True (-not $noManifest.ok) "a missing manifest must fail closed, not be treated as 'nothing to check'"

  # --- empty manifest: also fail closed, not "vacuously consistent" ---
  "{}" | Set-Content -LiteralPath (Join-Path $tempRoot "empty-manifest.json")
  $empty = Test-DeploymentManifest -ManifestPath (Join-Path $tempRoot "empty-manifest.json") -Root $tempRoot
  Assert-True (-not $empty.ok) "an empty manifest must fail closed, not pass vacuously"

  [pscustomobject]@{ pass = $true } | ConvertTo-Json -Compress
} finally {
  Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
}
