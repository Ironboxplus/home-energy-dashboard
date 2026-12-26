# Pre-start hook for deploy/host-supervisor/supervise-process.ps1 (-PreStartScript): the supervisor
# dot-sources this before EVERY go2rtc launch, so the camera credential environment is rebuilt from
# the file each time (a rotated credential is picked up by the next restart, no reinstall).
# Moved here verbatim from the retired D:\tools\camera-go2rtc\supervise-go2rtc.ps1
# (kept on .11 as supervise-go2rtc.ps1.retired-20261021); the comments are the originals.
# If this throws, the supervisor logs FATAL and retries through its normal back-off.

$PassFileEnvVar = "CAM158_PASS_FILE"
$PassFileFallback = "C:\tools\camera-go2rtc\cam158-pass.txt"

function Resolve-PassFile {
    $fromEnv = [Environment]::GetEnvironmentVariable($PassFileEnvVar, 'User')
    if ($fromEnv -and (Test-Path -LiteralPath $fromEnv -PathType Leaf)) { return $fromEnv }
    if (Test-Path -LiteralPath $PassFileFallback -PathType Leaf) { return $PassFileFallback }
    throw "Neither the $PassFileEnvVar user environment variable nor the fallback path $PassFileFallback point at an existing file."
}

# CAM158_PASS_FILE's content is the WHOLE "user:pass" credential, not just
# the password (confirmed 2026-09-08, team-lead's byte-level compare against
# Agent DVR's stored login/password -- both sides matched; an earlier
# version of this script wrongly concluded the two credentials differed by
# comparing that whole 12-byte string against just Agent DVR's 6-byte
# password field, which is certain to read False regardless of whether the
# credential is right). Splitting on the FIRST colon is correct because
# ONVIF/RTSP userinfo usernames cannot themselves contain a colon.
#
# Each half is percent-encoded before being placed in the URL's userinfo
# position: go2rtc's ${VAR} substitution (pkg/creds/creds.go:56-79) is pure
# text replacement on the raw YAML bytes, with no awareness that the result
# lands inside a URL -- go2rtc.yaml's own `onvif://${CAM158_USER}:${CAM158_PASS}@...`
# only works if CAM158_USER/CAM158_PASS are already URL-safe going in.
# [System.Uri]::EscapeDataString does exactly that (percent-encodes
# '@'/'/'/':'/'?'/'#' and friends); go2rtc's later `url.Parse()` on the
# substituted string decodes it straight back via .User.Username()/
# .Password(), so this round-trips correctly for any real password content,
# not just ones that happen to avoid URL-reserved characters.
function Set-CameraCredentialEnv {
    $passFile = Resolve-PassFile
    $whole = (Get-Content -LiteralPath $passFile -Raw).TrimEnd("`r", "`n")
    $sepIndex = $whole.IndexOf(':')
    if ($sepIndex -lt 0) { throw "$passFile does not contain a ':' separating username from password" }
    $rawUser = $whole.Substring(0, $sepIndex)
    $rawPass = $whole.Substring($sepIndex + 1)
    $env:CAM158_USER = [System.Uri]::EscapeDataString($rawUser)
    $env:CAM158_PASS = [System.Uri]::EscapeDataString($rawPass)
}

Set-CameraCredentialEnv
