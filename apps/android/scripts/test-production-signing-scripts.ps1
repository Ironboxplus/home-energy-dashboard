[CmdletBinding()]
param(
  [Parameter(Mandatory)]
  [string]$JavaHome,
  [Parameter(Mandatory)]
  [string]$AndroidSdkRoot
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$workspaceRoot = Split-Path -Parent (Split-Path -Parent $projectRoot)

& (Join-Path $PSScriptRoot 'verify-production-release.ps1') -JavaHome $JavaHome -AndroidSdkRoot $AndroidSdkRoot
if ($LASTEXITCODE -ne 0) { throw 'Production Gradle verification failed.' }

$invalidSigningDirectory = Join-Path $projectRoot '.local-secrets'
$invalidProduction = $null
try { & (Join-Path $PSScriptRoot 'build-production-release.ps1') -SigningDirectory $invalidSigningDirectory -JavaHome $JavaHome -AndroidSdkRoot $AndroidSdkRoot } catch { $invalidProduction = $_ }
if ($null -eq $invalidProduction -or ($invalidProduction | Out-String) -notmatch 'outside the Git top level') {
  throw 'Production build script did not fail closed for an in-repository signing directory.'
}

$invalidProperties = $null
try { & (Join-Path $PSScriptRoot 'build-production-release.ps1') -SigningPropertiesPath (Join-Path $invalidSigningDirectory 'release-candidate.properties') -JavaHome $JavaHome -AndroidSdkRoot $AndroidSdkRoot } catch { $invalidProperties = $_ }
if ($null -eq $invalidProperties -or ($invalidProperties | Out-String) -notmatch 'outside the Git top level') {
  throw 'Production build script did not fail closed for an in-repository signing properties path.'
}

$invalidInitialize = $null
try { & (Join-Path $PSScriptRoot 'initialize-production-signing.ps1') -PrimaryDirectory $invalidSigningDirectory -BackupDirectory 'D:\Backups\home-energy-signing\script-validation-only' -JavaHome $JavaHome } catch { $invalidInitialize = $_ }
if ($null -eq $invalidInitialize -or ($invalidInitialize | Out-String) -notmatch 'outside the Git top level') {
  throw 'Production signing initializer did not fail closed for an in-repository primary directory.'
}

$invalidRestore = $null
try { & (Join-Path $PSScriptRoot 'initialize-production-signing.ps1') -ValidateRestore -RestoreDirectory $invalidSigningDirectory -JavaHome $JavaHome } catch { $invalidRestore = $_ }
if ($null -eq $invalidRestore -or ($invalidRestore | Out-String) -notmatch 'outside the Git top level') {
  throw 'Production signing restore validator did not fail closed for an in-repository directory.'
}

$global:LASTEXITCODE = 0
Write-Output 'Production signing input-validation checks passed without generating or reading a signing key.'
