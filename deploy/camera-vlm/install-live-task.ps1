# Registers live_narrator.py (PLAN_LIVE_NARRATION.md §2) as a resident
# Windows Scheduled Task on `.11`, the way install-scheduled-task.ps1
# already does for the nightly batch -- not hand-typed over SSH, for the
# identical reason that file's own header gives: a hand-typed
# schtasks/Register-ScheduledTask invocation is exactly how a real
# production task definition drifts from what was reviewed.
#
# Differences from install-scheduled-task.ps1's nightly task, and why:
#
# - AtStartup only (+3min delay), no Daily trigger: this is a resident
#   process, not a once-a-day job -- it is meant to be running continuously.
# - Restarting is NOT Task Scheduler's job any more (PLAN_HOST_SUPERVISION.md):
#   RestartCount/RestartInterval only fire when a task fails to START, never when
#   python exits non-zero (the 10-11 and 10-21 narrator crashes left the task in
#   Ready until a human ran Start-ScheduledTask). The task starts
#   ..\host-supervisor\supervise-process.ps1 once at boot, which runs python
#   directly (no run-live-narrator.ps1 layer any more), restarts it with
#   back-off and keeps every launch's stderr in its own narrator.err-<time>.log.
# - ExecutionTimeLimit 0 (TimeSpan.Zero means "no limit" to Task Scheduler,
#   not "expire immediately"): the nightly batch's 2-hour cap makes sense
#   for a job that processes one day and stops; this process is meant to run
#   for days between reboots.
# - MultipleInstances IgnoreNew: a second instance of this SAME task must
#   never start on top of a still-running one (it would double-drive the
#   same llama-server port and the same state file) -- unlike the nightly
#   batch, which the daily trigger and the at-startup trigger could
#   plausibly both fire close together on a same-day reboot, and which is
#   safe to let run twice (its tables are keyed for upserts).
# - LogonType S4U, RunLevel Limited, user `cyk`: identical reasoning to
#   install-scheduled-task.ps1's own header comment -- unattended, no stored
#   password, no interactive session, but still the same real user account
#   this project's own CUDA-context evidence was gathered under.
#
# Does NOT touch `CameraVlmNarrativeBatch` (the nightly task) at all -- that
# task keeps running unmodified; run-narrative-batch.ps1's own -LiveVisitsDir
# switch is what makes it defer to this process's output once this task is
# also live (see that script's header comment).
#
# Usage (run ON `.11`, as an administrator):
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-live-task.ps1 `
#     -RunAsUser "cyk" -DashboardBaseUrl "https://home.example.com"
# Uninstall:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-live-task.ps1 -Uninstall
[CmdletBinding()]
param(
  [string]$RunAsUser,
  [string]$DashboardBaseUrl,
  [string]$TaskName = "CameraVlmLive",
  [string]$NarratorScript = "D:\tools\camera-vlm\live_narrator.py",
  [string]$PythonExe = "python",
  [string]$WorkDir = "D:\tools\camera-vlm\live",
  # go2rtc's GPU-contention push, forwarded to the YOLO marker
  # (docs/plans/PLAN_CAM_YOLO.md section 3.1); empty keeps the narrator as it was.
  [string]$ForwardContentionUrl = "",
  [string]$SupervisorInstaller = "D:\tools\host-supervisor\install-supervised-task.ps1",
  # Same C:\ / NTFS reasoning as install-scheduled-task.ps1's own
  # -IngestTokenFile default -- D: is exFAT and cannot hold an ACL-restricted
  # secret file at all (see that script's header comment).
  [string]$IngestTokenFile = "C:\tools\camera-vlm\ingest-token.txt",
  [string]$WorkingDirectory = "D:\tools\camera-vlm",
  # PLAN_LIVE_NARRATION.md §2.7: the switch-over instant, defaulted here to
  # THIS install's own Shanghai calendar midnight -- "not textually identical
  # to lib/shanghai-date.ps1" is not a concern here the way it is for
  # run-narrative-batch.ps1's own -Date default, because this expression
  # lives in the script BODY (after the param block), where $PSScriptRoot is
  # already populated even under `-File` -- see that script's own comment on
  # exactly this Windows PowerShell 5.1 quirk for why the distinction
  # matters. Left blank here and resolved below so the dot-sourced library is
  # the one and only place this calculation happens.
  [string]$Since = "",
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "Unregistered scheduled task '$TaskName' (if it existed)."
  return
}

if (-not $RunAsUser) { throw "install-live-task.ps1 requires -RunAsUser (omit -Uninstall to install)." }
if (-not $DashboardBaseUrl) { throw "install-live-task.ps1 requires -DashboardBaseUrl (omit -Uninstall to install)." }

. (Join-Path $PSScriptRoot "lib\shanghai-date.ps1")

if (-not $Since) {
  $today = Get-ShanghaiCalendarDate -UtcInstant (Get-Date).ToUniversalTime()
  $Since = (Get-ShanghaiDayWindowUtc -Date $today).StartUtc.ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
}

$narratorArguments = @(
  $NarratorScript,
  "--dashboard-base-url", $DashboardBaseUrl,
  "--ingest-token-file", $IngestTokenFile,
  "--since", $Since,
  "--work-dir", $WorkDir
)
if ($ForwardContentionUrl) {
  $narratorArguments += @("--forward-contention-url", $ForwardContentionUrl)
}

# LogonType S4U, RunLevel Limited, user `cyk`: see the header.
& $SupervisorInstaller `
  -TaskName $TaskName -Exe $PythonExe -Arguments $narratorArguments `
  -WorkingDirectory $WorkingDirectory -LogDir $WorkDir -StderrLog "narrator.err.log" `
  -ReclaimMatch $NarratorScript `
  -Trigger Boot -DelayMinutes 3 -RunAsUser $RunAsUser -LogonType S4U
Write-Output "since=$Since"
