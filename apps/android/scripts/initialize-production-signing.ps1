[CmdletBinding(DefaultParameterSetName = 'Initialize')]
param(
  [Parameter(Mandatory, ParameterSetName = 'Initialize')]
  [string]$PrimaryDirectory,
  [Parameter(Mandatory, ParameterSetName = 'Initialize')]
  [string]$BackupDirectory,
  [Parameter(Mandatory, ParameterSetName = 'ValidateRestore')]
  [switch]$ValidateRestore,
  [Parameter(Mandatory, ParameterSetName = 'ValidateRestore')]
  [string]$RestoreDirectory,
  [string]$JavaHome = $env:JAVA_HOME
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$projectRoot = Split-Path -Parent $PSScriptRoot
$workspaceRoot = Split-Path -Parent (Split-Path -Parent $projectRoot)
$gitTopLevel = (& git -C $workspaceRoot rev-parse --show-toplevel).Trim()
if ($LASTEXITCODE -ne 0 -or -not $gitTopLevel) { throw 'Could not determine the Git top level for signing-directory safety checks.' }
$propertiesFileName = 'production-signing.properties'
$keystoreFileName = 'home-energy-production.p12'
$manifestFileName = 'production-signing-manifest.json'
$keyAlias = 'home-energy-production'

function Get-NormalizedPath([string]$Path) {
  return [IO.Path]::GetFullPath($Path).TrimEnd('\', '/')
}

function Assert-OutsideGitTopLevel([string]$Path, [string]$Label) {
  $candidate = Get-NormalizedPath $Path
  $root = Get-NormalizedPath $gitTopLevel
  if ($candidate.Equals($root, [StringComparison]::OrdinalIgnoreCase) -or $candidate.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase) -or $candidate.StartsWith("$root/", [StringComparison]::OrdinalIgnoreCase)) {
    throw "$Label must be outside the Git top level."
  }
  return $candidate
}

function Set-PrivateAcl([string]$Path) {
  $acl = Get-Acl -LiteralPath $Path
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($existingRule in @($acl.Access)) { [void]$acl.RemoveAccessRuleAll($existingRule) }
  $isDirectory = (Get-Item -LiteralPath $Path).PSIsContainer
  $inheritance = if ($isDirectory) { [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit } else { [System.Security.AccessControl.InheritanceFlags]::None }
  $propagation = [System.Security.AccessControl.PropagationFlags]::None
  $identities = @([System.Security.Principal.WindowsIdentity]::GetCurrent().Name, 'NT AUTHORITY\SYSTEM', 'BUILTIN\Administrators')
  foreach ($identity in $identities) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, [System.Security.AccessControl.FileSystemRights]::FullControl, $inheritance, $propagation, [System.Security.AccessControl.AccessControlType]::Allow)
    [void]$acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $Path -AclObject $acl
  $allowedSids = @($identities | ForEach-Object { ([System.Security.Principal.NTAccount]$_).Translate([System.Security.Principal.SecurityIdentifier]).Value })
  $actualRules = @(Get-Acl -LiteralPath $Path | ForEach-Object { $_.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) })
  if ($actualRules.Count -ne $allowedSids.Count -or @($actualRules | Where-Object { $_.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or $_.FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl -or $_.IdentityReference.Value -notin $allowedSids }).Count -ne 0) {
    throw 'Could not apply the fail-closed production-signing ACL.'
  }
}

function New-PropertiesSafePassword([int]$Length = 48) {
  $alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789-_.'
  $builder = [System.Text.StringBuilder]::new($Length)
  for ($index = 0; $index -lt $Length; $index += 1) {
    [void]$builder.Append($alphabet[[System.Security.Cryptography.RandomNumberGenerator]::GetInt32($alphabet.Length)])
  }
  return $builder.ToString()
}

function Read-SigningProperties([string]$Directory) {
  $path = Join-Path $Directory $propertiesFileName
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw 'production-signing.properties is missing.' }
  $properties = ConvertFrom-StringData (Get-Content -LiteralPath $path -Raw)
  foreach ($name in @('storeFile', 'storePassword', 'keyAlias', 'keyPassword')) {
    if (-not $properties.ContainsKey($name) -or -not $properties[$name]) { throw "production-signing.properties is missing $name." }
  }
  return $properties
}

function Get-CertificateInfo([string]$Keytool, [string]$KeystorePath, [hashtable]$Properties) {
  $env:HOME_ENERGY_KEYSTORE_PASSWORD = $Properties.storePassword
  try {
    $certificateOutput = & $Keytool -list -v -keystore $KeystorePath -storepass:env HOME_ENERGY_KEYSTORE_PASSWORD -alias $Properties.keyAlias 2>&1
    if ($LASTEXITCODE -ne 0) { throw 'Could not verify the production signing certificate.' }
  } finally {
    Remove-Item Env:HOME_ENERGY_KEYSTORE_PASSWORD -ErrorAction SilentlyContinue
  }
  $text = $certificateOutput | Out-String
  $fingerprint = [regex]::Match($text, 'SHA256:\s*([0-9A-F:]+)', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase).Groups[1].Value
  $validity = [regex]::Match($text, 'Valid from:\s*(.+)', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase).Groups[1].Value
  if (-not $fingerprint -or -not $validity) { throw 'Could not read the public certificate fingerprint or validity.' }
  return [PSCustomObject]@{ Fingerprint = $fingerprint; Validity = $validity.Trim() }
}

function Assert-SigningDirectoryComplete([string]$Directory, [string]$Keytool) {
  $resolvedDirectory = Assert-OutsideGitTopLevel $Directory 'Signing directory'
  $keystorePath = Join-Path $resolvedDirectory $keystoreFileName
  $manifestPath = Join-Path $resolvedDirectory $manifestFileName
  if (-not (Test-Path -LiteralPath $keystorePath -PathType Leaf)) { throw 'Production PKCS12 keystore is missing.' }
  if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw 'Production signing manifest is missing.' }
  $properties = Read-SigningProperties $resolvedDirectory
  if ($properties.storeFile -ne $keystoreFileName) { throw 'Production storeFile must be the portable relative keystore filename.' }
  if ($properties.keyAlias -ne $keyAlias) { throw 'Production key alias does not match the fixed release alias.' }
  $certificate = Get-CertificateInfo $Keytool $keystorePath $properties
  $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
  if ($manifest.certificate_sha256 -ne $certificate.Fingerprint) { throw 'Manifest certificate fingerprint does not match the independently loaded signing directory.' }
  return [PSCustomObject]@{
    Directory = $resolvedDirectory
    Certificate = $certificate
    KeystoreSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $keystorePath).Hash
    PropertiesSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $resolvedDirectory $propertiesFileName)).Hash
  }
}

if (-not $JavaHome) { throw 'Set JAVA_HOME to the approved JDK 17 path.' }
$keytool = Join-Path $JavaHome 'bin\keytool.exe'
if (-not (Test-Path -LiteralPath $keytool)) { throw 'JAVA_HOME does not contain keytool.exe.' }

if ($PSCmdlet.ParameterSetName -eq 'ValidateRestore') {
  $restore = Assert-SigningDirectoryComplete $RestoreDirectory $keytool
  Write-Output "Restore signing directory validated: $($restore.Directory)"
  Write-Output "Certificate SHA-256: $($restore.Certificate.Fingerprint)"
  Write-Output "Certificate validity: $($restore.Certificate.Validity)"
  Write-Output "Keystore SHA-256: $($restore.KeystoreSha256)"
  Write-Output "Properties SHA-256: $($restore.PropertiesSha256)"
  exit 0
}

$primary = Assert-OutsideGitTopLevel $PrimaryDirectory 'PrimaryDirectory'
$backup = Assert-OutsideGitTopLevel $BackupDirectory 'BackupDirectory'
if ($primary.Equals($backup, [StringComparison]::OrdinalIgnoreCase)) { throw 'PrimaryDirectory and BackupDirectory must be different.' }
foreach ($directory in @($primary, $backup)) {
  New-Item -ItemType Directory -Force -Path $directory | Out-Null
  foreach ($fileName in @($propertiesFileName, $keystoreFileName, $manifestFileName)) {
    if (Test-Path -LiteralPath (Join-Path $directory $fileName)) { throw 'Refusing to overwrite an existing production signing target file.' }
  }
  Set-PrivateAcl $directory
}

$primaryPropertiesPath = Join-Path $primary $propertiesFileName
$primaryKeystorePath = Join-Path $primary $keystoreFileName
$password = New-PropertiesSafePassword
$propertiesContent = @(
  "storeFile=$keystoreFileName",
  "storePassword=$password",
  "keyAlias=$keyAlias",
  "keyPassword=$password"
) -join [Environment]::NewLine
Set-Content -LiteralPath $primaryPropertiesPath -Value $propertiesContent -Encoding ascii
Set-PrivateAcl $primaryPropertiesPath
$env:HOME_ENERGY_KEYSTORE_PASSWORD = $password
try {
  $keytoolOutput = & $keytool -genkeypair -storetype PKCS12 -keystore $primaryKeystorePath -storepass:env HOME_ENERGY_KEYSTORE_PASSWORD -keypass:env HOME_ENERGY_KEYSTORE_PASSWORD -alias $keyAlias -keyalg RSA -keysize 4096 -validity 36500 -dname 'CN=Home Energy Production, OU=Production, O=RMarket, C=CN' 2>&1
  if ($LASTEXITCODE -ne 0) { throw 'keytool failed to initialize the production PKCS12 keystore.' }
} finally {
  Remove-Item Env:HOME_ENERGY_KEYSTORE_PASSWORD -ErrorAction SilentlyContinue
}
Set-PrivateAcl $primaryKeystorePath

$primaryProperties = Read-SigningProperties $primary
$primaryCertificate = Get-CertificateInfo $keytool $primaryKeystorePath $primaryProperties
$primaryManifestPath = Join-Path $primary $manifestFileName
$manifest = [ordered]@{
  certificate_sha256 = $primaryCertificate.Fingerprint
  certificate_validity = $primaryCertificate.Validity
  keystore_sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $primaryKeystorePath).Hash
  properties_sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $primaryPropertiesPath).Hash
  store_file = $keystoreFileName
  key_alias = $keyAlias
} | ConvertTo-Json
Set-Content -LiteralPath $primaryManifestPath -Value $manifest -Encoding utf8
Set-PrivateAcl $primaryManifestPath

foreach ($fileName in @($propertiesFileName, $keystoreFileName, $manifestFileName)) {
  $source = Join-Path $primary $fileName
  $destination = Join-Path $backup $fileName
  Copy-Item -LiteralPath $source -Destination $destination -ErrorAction Stop
  Set-PrivateAcl $destination
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $source).Hash -ne (Get-FileHash -Algorithm SHA256 -LiteralPath $destination).Hash) {
    throw 'Primary and backup signing files have different SHA-256 values.'
  }
}

$backupValidation = Assert-SigningDirectoryComplete $backup $keytool
Write-Output "Primary signing directory initialized: $primary"
Write-Output "Backup signing directory initialized: $backup"
Write-Output "Certificate SHA-256: $($backupValidation.Certificate.Fingerprint)"
Write-Output "Certificate validity: $($backupValidation.Certificate.Validity)"
Write-Output "Keystore SHA-256: $($backupValidation.KeystoreSha256)"
Write-Output "Properties SHA-256: $($backupValidation.PropertiesSha256)"
