[CmdletBinding()]
param(
  [string]$JavaHome = $env:JAVA_HOME,
  [string]$AndroidSdkRoot = $(if ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { $env:ANDROID_HOME }),
  [string]$SigningPropertiesPath
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$defaultPropertiesPath = Join-Path $projectRoot '.local-secrets\release-candidate.properties'
if (-not $SigningPropertiesPath) { $SigningPropertiesPath = $defaultPropertiesPath }
$propertiesPath = (Resolve-Path -LiteralPath $SigningPropertiesPath -ErrorAction Stop).Path
$artifacts = Join-Path (Split-Path -Parent (Split-Path -Parent $projectRoot)) 'artifacts\android'

if (-not $JavaHome) { throw 'Set JAVA_HOME to the approved JDK 17 path.' }
if (-not $AndroidSdkRoot) { throw 'Set ANDROID_SDK_ROOT to the approved Android SDK path.' }
if (-not (Test-Path -LiteralPath (Join-Path $JavaHome 'bin\java.exe'))) { throw 'JAVA_HOME does not contain java.exe.' }
if (-not (Test-Path -LiteralPath (Join-Path $AndroidSdkRoot 'build-tools\36.0.0\apksigner.bat'))) { throw 'ANDROID_SDK_ROOT is missing build-tools 36.0.0 apksigner.' }
if (-not (Test-Path -LiteralPath (Join-Path $AndroidSdkRoot 'cmdline-tools\latest\bin\apkanalyzer.bat'))) { throw 'ANDROID_SDK_ROOT is missing cmdline-tools apkanalyzer.' }

$env:JAVA_HOME = $JavaHome
$env:ANDROID_HOME = $AndroidSdkRoot
$env:ANDROID_SDK_ROOT = $AndroidSdkRoot
Push-Location $projectRoot
try {
  & (Join-Path $projectRoot 'gradlew.bat') --no-daemon "-PcandidateSigningPropertiesPath=$propertiesPath" :app:assembleCandidateRelease
  if ($LASTEXITCODE -ne 0) { throw 'Candidate release build failed.' }
} finally {
  Pop-Location
}

$apk = Join-Path $projectRoot 'app\build\outputs\apk\candidate\release\app-candidate-release.apk'
if (-not (Test-Path -LiteralPath $apk)) { throw 'Candidate APK output was not produced at the expected isolated variant path.' }
New-Item -ItemType Directory -Force -Path $artifacts | Out-Null
$target = Join-Path $artifacts 'home-energy-0.1.0-rc.2-release-candidate.apk'
Copy-Item -LiteralPath $apk -Destination $target -Force

$apksigner = Join-Path $AndroidSdkRoot 'build-tools\36.0.0\apksigner.bat'
$aapt2 = Join-Path $AndroidSdkRoot 'build-tools\36.0.0\aapt2.exe'
$apkanalyzer = Join-Path $AndroidSdkRoot 'cmdline-tools\latest\bin\apkanalyzer.bat'
$signature = & $apksigner verify --verbose --print-certs $target 2>&1
if ($LASTEXITCODE -ne 0) { throw 'Candidate APK signature verification failed.' }
$fingerprint = [regex]::Match(($signature | Out-String), 'SHA-256 digest:\s*([0-9A-F:]+)', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase).Groups[1].Value
if (-not $fingerprint) { throw 'Candidate APK did not expose a public SHA-256 certificate fingerprint.' }
$badging = & $aapt2 dump badging $target 2>&1
$badgingText = $badging | Out-String
if ($LASTEXITCODE -ne 0 -or $badgingText -notmatch "package: name='com\.rnarket\.homeenergy'.*versionCode='2'.*versionName='0\.1\.0-rc\.2'" -or $badgingText -notmatch "launchable-activity: name='com\.rnarket\.homeenergy\.MainActivity'") {
  throw 'Candidate APK package/version/launcher verification failed.'
}
$dexPackagesText = (& $apkanalyzer dex packages $target 2>&1) | Out-String
if ($LASTEXITCODE -ne 0 -or $dexPackagesText -notmatch '(?m)^C\s+d\s+\d+\s+\d+\s+\d+\s+com\.rnarket\.homeenergy\.MainActivity\s*$') {
  throw 'Candidate APK manifest launcher is not backed by a defined MainActivity class in DEX.'
}

$candidateTemplate = Get-Content -LiteralPath (Join-Path $projectRoot 'assetlinks.candidate.template.json') -Raw
$candidateTemplate.Replace('RELEASE_CANDIDATE_CERT_SHA256', $fingerprint) | Set-Content -LiteralPath (Join-Path $artifacts 'assetlinks.release-candidate.json') -Encoding utf8
$sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $target).Hash
Write-Output "Release-candidate APK: $target"
Write-Output "Candidate certificate SHA-256: $fingerprint"
Write-Output "APK SHA-256: $sha256"
