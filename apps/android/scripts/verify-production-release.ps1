[CmdletBinding()]
param(
  [Parameter(Mandatory)]
  [string]$JavaHome,
  [Parameter(Mandatory)]
  [string]$AndroidSdkRoot
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path -LiteralPath (Join-Path $JavaHome 'bin\java.exe'))) { throw 'JAVA_HOME does not contain java.exe.' }
if (-not (Test-Path -LiteralPath (Join-Path $AndroidSdkRoot 'build-tools\36.0.0\apksigner.bat'))) { throw 'ANDROID_SDK_ROOT is missing build-tools 36.0.0 apksigner.' }
if (-not (Test-Path -LiteralPath (Join-Path $AndroidSdkRoot 'cmdline-tools\latest\bin\apkanalyzer.bat'))) { throw 'ANDROID_SDK_ROOT is missing cmdline-tools apkanalyzer.' }
$env:JAVA_HOME = $JavaHome
$env:ANDROID_HOME = $AndroidSdkRoot
$env:ANDROID_SDK_ROOT = $AndroidSdkRoot

Push-Location $projectRoot
try {
  $metadata = & (Join-Path $projectRoot 'gradlew.bat') :app:printReleaseMetadata 2>&1
  if ($LASTEXITCODE -ne 0) { throw 'Could not evaluate Android release metadata.' }
  $metadataText = $metadata | Out-String
  foreach ($expected in @(
    'candidate.applicationId=com.rnarket.homeenergy',
    'candidate.versionName=0.1.0-rc.2',
    'candidate.versionCode=2',
    'candidate.signingConfig=candidate',
    'production.applicationId=com.rnarket.homeenergy',
    'production.versionName=1.0.0',
    'production.versionCode=1000000',
    'production.signingConfig=production',
    'production.canonicalOrigin=https://home.rnarket.com/'
  )) {
    if ($metadataText -notmatch [regex]::Escape($expected)) { throw "Release metadata is missing $expected." }
  }

  $preflightMetadata = & (Join-Path $projectRoot 'gradlew.bat') -PproductionUpgradePreflight=true :app:printReleaseMetadata 2>&1
  if ($LASTEXITCODE -ne 0) { throw 'Could not evaluate production upgrade-preflight metadata.' }
  $preflightText = $preflightMetadata | Out-String
  foreach ($expected in @('production.versionName=0.9.0', 'production.versionCode=900000')) {
    if ($preflightText -notmatch [regex]::Escape($expected)) { throw "Upgrade-preflight metadata is missing $expected." }
  }

  $invalidVersionOverride = & (Join-Path $projectRoot 'gradlew.bat') -PproductionVersionName=1.0.1 :app:printReleaseMetadata 2>&1
  if ($LASTEXITCODE -eq 0 -or ($invalidVersionOverride | Out-String) -notmatch 'Production version metadata is fixed') {
    throw 'An arbitrary production version override was not rejected.'
  }

  $missingSigning = & (Join-Path $projectRoot 'gradlew.bat') :app:assembleProductionRelease 2>&1
  if ($LASTEXITCODE -eq 0) { throw 'assembleProductionRelease unexpectedly succeeded without production signing inputs.' }
  if (($missingSigning | Out-String) -notmatch 'Production signing requires') { throw 'Missing-production-signing failure was not fail-closed or was not diagnosable.' }

  $releaseGraph = & (Join-Path $projectRoot 'gradlew.bat') --dry-run :app:assembleRelease 2>&1
  if ($LASTEXITCODE -ne 0) { throw 'assembleRelease dry-run task graph failed.' }
  foreach ($expected in @('assembleCandidateRelease', 'assembleProductionRelease', 'verifyCandidateSigningInputs', 'verifyProductionSigningInputs')) {
    if (($releaseGraph | Out-String) -notmatch [regex]::Escape($expected)) { throw "assembleRelease does not include $expected." }
  }
} finally {
  Pop-Location
}

$manifest = Get-Content -LiteralPath (Join-Path $projectRoot 'app\src\main\AndroidManifest.xml') -Raw
$mainActivity = Get-Content -LiteralPath (Join-Path $projectRoot 'app\src\main\java\com\rnarket\homeenergy\MainActivity.java') -Raw
$template = Get-Content -LiteralPath (Join-Path $projectRoot 'assetlinks.json.template') -Raw
$productionScript = Get-Content -LiteralPath (Join-Path $projectRoot 'scripts\build-production-release.ps1') -Raw
if ($manifest -notmatch 'android:name="\.MainActivity"' -or $manifest -notmatch 'android:usesCleartextTraffic="false"') { throw 'Manifest does not enforce the internal HTTPS WebView launcher.' }
if ($mainActivity -notmatch 'HOME_URL\s*=\s*"https://home\.rnarket\.com/"' -or $mainActivity -notmatch 'HOME_HOST\s*=\s*"home\.rnarket\.com"') { throw 'MainActivity canonical origin changed.' }
if ($template -notmatch 'PRODUCTION_CERT_SHA256' -or $template -match 'RELEASE_CANDIDATE') { throw 'Production DAL template is not isolated from candidate placeholders.' }
foreach ($requiredPath in @('app\build\outputs\apk\production\release\app-production-release.apk', 'apksigner.bat', 'aapt2.exe', 'apkanalyzer.bat', 'MainActivity class in DEX')) {
  if ($productionScript -notmatch [regex]::Escape($requiredPath)) { throw "Production script is missing its required verification path: $requiredPath" }
}
$global:LASTEXITCODE = 0
Write-Output 'Production release configuration verified; unsigned production assembly failed closed as expected.'
