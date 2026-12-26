# Registers the nightly camera-vlm narrative batch job as a Windows
# Scheduled Task on `.11`. Not hand-typed over SSH -- RELEASE.md's own
# reasoning for the dashboard release scripts applies just as much here:
# a hand-typed `schtasks`/`Register-ScheduledTask` invocation is exactly how
# a real production task definition quietly drifts from what was reviewed.
#
# Design choices, and why:
#
# - Two triggers: Daily at 03:00 local time (this is genuinely a *nightly*
#   batch job -- it processes "yesterday", PLAN_CAMERA.md's day-must-be-over
#   rule) PLUS AtStartup with a 5-minute delay, so a reboot that spans the
#   scheduled time still gets a catch-up run instead of silently skipping a
#   day. Running twice for the same date on a rare same-day-reboot overlap
#   is safe, not corrupting: the narrative tables are keyed on
#   (object_id, event_start) / (object_id, date), so a repeat run
#   re-narrates the same day rather than duplicating rows.
# - LogonType S4U ("run whether user is logged on or not", no stored
#   password, no interactive session): this is the actual "非交互" behavior
#   asked for -- runs unattended, no UI, does not depend on someone being
#   logged into the console -- while still running as a real user account
#   (not building a new, unverified SYSTEM-context GPU-access path; the
#   README's own "what's been run for real" evidence is all under an
#   interactive user session, and this keeps that the same as far as CUDA
#   context creation is concerned).
# - RestartCount/RestartInterval gives the "失败可重试" retry-on-failure
#   behavior directly, the same mechanism opera-media-agent's own Scheduled
#   Task launcher uses (RestartOnFailure=3).
# - Hidden window, no user-visible popups -- this is a background job on a
#   home PC someone is actually using.
#
# Usage (run ON `.11`, as an administrator):
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-scheduled-task.ps1 `
#     -RunAsUser "cyk" -DashboardBaseUrl "https://home.example.com"
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$RunAsUser,
  [Parameter(Mandatory = $true)][string]$DashboardBaseUrl,
  [string]$TaskName = "CameraVlmNarrativeBatch",
  [string]$ScriptPath = "D:\tools\camera-vlm\run-narrative-batch.ps1",
  # 2026-09-08: moved off D: -- D: is exFAT (no discretionary-ACL support at
  # all; confirmed via `fsutil fsinfo volumeinfo D:`), so a secrets file
  # there is readable by Everyone on this unattended, SMB-exposed LAN
  # machine and that is NOT fixable with `icacls`/`Set-Acl` in place (both
  # report success but silently no-op on this filesystem). C: is NTFS;
  # `agentdvr-credentials.json`'s default in run-narrative-batch.ps1 was
  # moved the same way and for the same reason -- see that param's comment.
  [string]$IngestTokenFile = "C:\tools\camera-vlm\ingest-token.txt",
  [string]$WorkingDirectory = "D:\tools\camera-vlm"
)

$ErrorActionPreference = "Stop"

$argumentList = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -DashboardBaseUrl "{1}" -IngestTokenFile "{2}"' -f $ScriptPath, $DashboardBaseUrl, $IngestTokenFile

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $argumentList -WorkingDirectory $WorkingDirectory

$dailyTrigger = New-ScheduledTaskTrigger -Daily -At "03:00"
$startupTrigger = New-ScheduledTaskTrigger -AtStartup
$startupTrigger.Delay = "PT5M"

$settings = New-ScheduledTaskSettingsSet `
  -Hidden `
  -StartWhenAvailable `
  -DontStopOnIdleEnd `
  -ExecutionTimeLimit (New-TimeSpan -Hours 2) `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 10)

$principal = New-ScheduledTaskPrincipal -UserId $RunAsUser -LogonType S4U -RunLevel Limited

$task = New-ScheduledTask -Action $action -Trigger @($dailyTrigger, $startupTrigger) -Settings $settings -Principal $principal

Register-ScheduledTask -TaskName $TaskName -InputObject $task -Force | Out-Null

Write-Output "Registered scheduled task '$TaskName': daily at 03:00 + at-startup (+5min delay), runs as $RunAsUser (S4U, non-interactive), retries 3x/10min on failure."
