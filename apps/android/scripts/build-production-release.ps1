[CmdletBinding(DefaultParameterSetName = 'SigningDirectory')]
param(
  [Parameter(Mandatory, ParameterSetName = 'SigningDirectory')]
  [string]$SigningDirectory,
  [Parameter(Mandatory, ParameterSetName = 'SigningProperties')]
  [string]$SigningPropertiesPath,
  [switch]$UpgradePreflight,
  [string]$JavaHome = $env:JAVA_HOME,
  [string]$AndroidSdkRoot = $(if ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { $env:ANDROID_HOME })
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$workspaceRoot = Split-Path -Parent (Split-Path -Parent $projectRoot)
$gitTopLevel = (& git -C $workspaceRoot rev-parse --show-toplevel).Trim()
if ($LASTEXITCODE -ne 0 -or -not $gitTopLevel) { throw 'Could not determine the Git top level for signing-directory safety checks.' }

function Resolve-ExistingPath([string]$Path, [string]$Label) {
  if (-not (Test-Path -LiteralPath $Path)) { throw "$Label does not exist." }
  return (Resolve-Path -LiteralPath $Path -ErrorAction Stop).Path
}

function Assert-OutsideGitTopLevel([string]$Path, [string]$Label) {
  $candidate = [IO.Path]::GetFullPath($Path).TrimEnd('\', '/')
  $root = [IO.Path]::GetFullPath($gitTopLevel).TrimEnd('\', '/')
  if ($candidate.Equals($root, [StringComparison]::OrdinalIgnoreCase) -or $candidate.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase) -or $candidate.StartsWith("$root/", [StringComparison]::OrdinalIgnoreCase)) {
    throw "$Label must be outside the Git top level."
  }
}

if ($PSCmdlet.ParameterSetName -eq 'SigningDirectory') {
  $resolvedSigningDirectory = Resolve-ExistingPath $SigningDirectory 'SigningDirectory'
  Assert-OutsideGitTopLevel $resolvedSigningDirectory 'SigningDirectory'
  $resolvedPropertiesPath = Join-Path $resolvedSigningDirectory 'production-signing.properties'
} else {
  $resolvedPropertiesPath = Resolve-ExistingPath $SigningPropertiesPath 'SigningPropertiesPath'
  $resolvedSigningDirectory = Split-Path -Parent $resolvedPropertiesPath
  Assert-OutsideGitTopLevel $resolvedSigningDirectory 'SigningDirectory'
  Assert-OutsideGitTopLevel $resolvedPropertiesPath 'SigningPropertiesPath'
}
if (-not (Test-Path -LiteralPath $resolvedPropertiesPath -PathType Leaf)) { throw 'production-signing.properties does not exist.' }
$keystoreFileName = 'home-energy-production.p12'
$manifestFileName = 'production-signing-manifest.json'
$expectedKeyAlias = 'home-energy-production'
$expectedKeystorePath = Join-Path $resolvedSigningDirectory $keystoreFileName
if (-not (Test-Path -LiteralPath $expectedKeystorePath -PathType Leaf)) { throw 'Expected production keystore does not exist in the explicit signing directory.' }
$manifestPath = Join-Path $resolvedSigningDirectory $manifestFileName
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw 'Production signing manifest does not exist in the explicit signing directory.' }
$signingProperties = ConvertFrom-StringData (Get-Content -LiteralPath $resolvedPropertiesPath -Raw)
foreach ($requiredName in @('storeFile', 'storePassword', 'keyAlias', 'keyPassword')) {
  if (-not $signingProperties.ContainsKey($requiredName) -or -not $signingProperties[$requiredName]) { throw "Production signing properties is missing $requiredName." }
}
if ($signingProperties.storeFile -ne $keystoreFileName) { throw 'Production storeFile must be the fixed portable keystore filename.' }
if ($signingProperties.keyAlias -ne $expectedKeyAlias) { throw 'Production keyAlias must be the fixed production alias.' }
$configuredKeystorePath = [IO.Path]::GetFullPath((Join-Path $resolvedSigningDirectory $signingProperties.storeFile))
if (-not $configuredKeystorePath.Equals([IO.Path]::GetFullPath($expectedKeystorePath), [StringComparison]::OrdinalIgnoreCase)) { throw 'Production properties resolved to an unexpected keystore path.' }
$signingManifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if (-not $signingManifest.certificate_sha256 -or -not $signingManifest.keystore_sha256 -or -not $signingManifest.properties_sha256) { throw 'Production signing manifest is incomplete.' }
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $expectedKeystorePath).Hash -ne $signingManifest.keystore_sha256) { throw 'Production keystore hash differs from the frozen signing manifest.' }
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $resolvedPropertiesPath).Hash -ne $signingManifest.properties_sha256) { throw 'Production properties hash differs from the frozen signing manifest.' }

if (-not $JavaHome -or -not (Test-Path -LiteralPath (Join-Path $JavaHome 'bin\java.exe'))) { throw 'Set JAVA_HOME to the approved JDK 17 path.' }
if (-not $AndroidSdkRoot) { throw 'Set ANDROID_SDK_ROOT to the approved Android SDK path.' }
$apksigner = Join-Path $AndroidSdkRoot 'build-tools\36.0.0\apksigner.bat'
$aapt2 = Join-Path $AndroidSdkRoot 'build-tools\36.0.0\aapt2.exe'
$apkanalyzer = Join-Path $AndroidSdkRoot 'cmdline-tools\latest\bin\apkanalyzer.bat'
if (-not (Test-Path -LiteralPath $apksigner) -or -not (Test-Path -LiteralPath $aapt2) -or -not (Test-Path -LiteralPath $apkanalyzer)) { throw 'ANDROID_SDK_ROOT is missing the approved APK signature, metadata, or DEX verification tools.' }

$versionName = if ($UpgradePreflight) { '0.9.0' } else { '1.0.0' }
$versionCode = if ($UpgradePreflight) { 900000 } else { 1000000 }
$artifactName = if ($UpgradePreflight) { 'home-energy-0.9.0-production-upgrade-preflight.apk' } else { 'home-energy-1.0.0-production.apk' }
$assetLinksName = if ($UpgradePreflight) { 'assetlinks.production-upgrade-preflight.json' } else { 'assetlinks.production.json' }

$env:JAVA_HOME = $JavaHome
$env:ANDROID_HOME = $AndroidSdkRoot
$env:ANDROID_SDK_ROOT = $AndroidSdkRoot
Push-Location $projectRoot
try {
  $gradleArguments = @('--no-daemon', "-PproductionSigningPropertiesPath=$resolvedPropertiesPath")
  if ($UpgradePreflight) { $gradleArguments += '-PproductionUpgradePreflight=true' }
  $gradleArguments += ':app:assembleProductionRelease'
  & (Join-Path $projectRoot 'gradlew.bat') @gradleArguments
  if ($LASTEXITCODE -ne 0) { throw 'Production release build failed.' }
} finally {
  Pop-Location
}

$apk = Join-Path $projectRoot 'app\build\outputs\apk\production\release\app-production-release.apk'
if (-not (Test-Path -LiteralPath $apk)) { throw 'Production APK output was not produced at the expected isolated variant path.' }
$artifacts = Join-Path (Split-Path -Parent (Split-Path -Parent $projectRoot)) 'artifacts\android'
New-Item -ItemType Directory -Force -Path $artifacts | Out-Null
$target = Join-Path $artifacts $artifactName
Copy-Item -LiteralPath $apk -Destination $target -Force

$signature = & $apksigner verify --verbose --print-certs $target 2>&1
if ($LASTEXITCODE -ne 0) { throw 'Production APK signature verification failed.' }
$signatureText = $signature | Out-String
if ($signatureText -notmatch 'Verified using v2 scheme \(APK Signature Scheme v2\): true') { throw 'Production APK is missing the required v2 signature.' }
$rawFingerprint = [regex]::Match($signatureText, 'SHA-256 digest:\s*([0-9A-F:]+)', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase).Groups[1].Value
if (-not $rawFingerprint) { throw 'Production APK did not expose a public SHA-256 certificate fingerprint.' }
$fingerprintHex = ($rawFingerprint -replace ':', '').ToUpperInvariant()
$fingerprint = [regex]::Replace($fingerprintHex, '..(?!$)', '$0:')
$manifestFingerprintHex = ([string]$signingManifest.certificate_sha256 -replace ':', '').ToUpperInvariant()
if ($fingerprintHex -ne $manifestFingerprintHex) { throw 'Production APK certificate differs from the frozen signing manifest.' }
$badging = & $aapt2 dump badging $target 2>&1
$badgingText = $badging | Out-String
if ($LASTEXITCODE -ne 0 -or $badgingText -notmatch "package: name='com\.rnarket\.homeenergy'.*versionCode='$versionCode'.*versionName='$versionName'" -or $badgingText -notmatch "launchable-activity: name='com\.rnarket\.homeenergy\.MainActivity'") {
  throw 'Production APK package/version/launcher verification failed.'
}
$dexPackages = & $apkanalyzer dex packages $target 2>&1
$dexPackagesText = $dexPackages | Out-String
if ($LASTEXITCODE -ne 0 -or $dexPackagesText -notmatch '(?m)^C\s+d\s+\d+\s+\d+\s+\d+\s+com\.rnarket\.homeenergy\.MainActivity\s*$') {
  throw 'Production APK manifest launcher is not backed by a defined MainActivity class in DEX.'
}

$productionTemplate = Get-Content -LiteralPath (Join-Path $projectRoot 'assetlinks.json.template') -Raw
$productionTemplate.Replace('PRODUCTION_CERT_SHA256', $fingerprint) | Set-Content -LiteralPath (Join-Path $artifacts $assetLinksName) -Encoding utf8
$sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $target).Hash
Write-Output "Production APK: $target"
Write-Output "Production version: $versionName ($versionCode)"
Write-Output "Production certificate SHA-256: $fingerprint"
Write-Output "APK SHA-256: $sha256"
Write-Output "Production assetlinks JSON: $(Join-Path $artifacts $assetLinksName)"
