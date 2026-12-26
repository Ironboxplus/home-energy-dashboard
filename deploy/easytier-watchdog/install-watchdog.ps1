[CmdletBinding()]
param(
  [string]$RunAsUser = "cyk"
  , [string]$TaskName = "EasyTierWatchdog"
  , [string]$InstallDir = "D:\tools\easytier-watchdog"
  , [string]$ScriptPath = "D:\tools\easytier-watchdog\watchdog.ps1"
  , [switch]$StartNow
  , [switch]$Uninstall
)

# Registers watchdog.ps1 as a Scheduled Task on `.11`. Same reasoning as
# camera-vlm/install-scheduled-task.ps1: a hand-typed schtasks invocation is how
# a task definition quietly drifts away from what was reviewed.
#
# Three choices here are forced by what is being supervised, and none of them
# match the other tasks on this box:
#
# - LogonType **Interactive**, not S4U. Every other scheduled task in this repo
#   runs "whether the user is logged on or not", which is strictly better -- but
#   it cannot work here. easytier-gui.exe is a Tauri/WebView2 app; started in
#   session 0 it dies immediately with WebView2Error "无效的窗口句柄" followed by
#   a tray-icon panic (verified on `.11`, 2026-09-11). A supervisor that cannot
#   start the thing it supervises is worse than none, so this task accepts the
#   real constraint: it runs in cyk's console session, and covers exactly the
#   window in which EasyTier itself can run at all.
#
# - One long-lived loop, triggered AtLogOn, rather than a task firing every
#   minute. A process started in an interactive session flashes a console
#   window; once per logon is acceptable on a PC the family uses, 1440 times a
#   day is not. ExecutionTimeLimit is therefore 0 (no limit) -- the task is
#   *meant* to still be running tomorrow.
#
# - A second trigger repeating hourly, combined with MultipleInstances=IgnoreNew.
#   While the loop is alive the hourly trigger is a no-op; if the loop itself
#   died, the next hour revives it. That is the supervisor's own supervisor, and
#   it costs one ignored trigger an hour.
#
# Usage (run ON `.11` as cyk -- no elevation needed to register a task that runs
# as the current user):
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-watchdog.ps1 -StartNow
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-watchdog.ps1 -Uninstall

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if ($Uninstall) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "Removed scheduled task '$TaskName'. EasyTier is back to autostart-only: it survives logon, not a crash."
  }
  else {
    Write-Output "Scheduled task '$TaskName' was not registered; nothing to remove."
  }
  exit 0
}

if (-not (Test-Path -LiteralPath $ScriptPath)) {
  throw "watchdog script not found at $ScriptPath -- upload it before installing the task"
}

$argumentList = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -InstallDir "{1}"' -f $ScriptPath, $InstallDir
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $argumentList -WorkingDirectory $InstallDir

$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $RunAsUser

# "Repeat forever" is expressed by an ABSENT Duration, not a huge one.
# `-RepetitionDuration ([TimeSpan]::MaxValue)` serialises to
# P99999999DT23H59M59S and Register-ScheduledTask rejects it outright:
# "任务 XML 包含格式不正确或超出范围的值 (12,42):Duration". Building the
# repetition pattern directly and setting only Interval leaves Duration out.
$reviveTrigger = New-ScheduledTaskTrigger -Once -At "00:00"
$reviveTrigger.Repetition = New-CimInstance -ClientOnly `
  -Namespace "Root/Microsoft/Windows/TaskScheduler" `
  -ClassName "MSFT_TaskRepetitionPattern" `
  -Property @{ Interval = "PT1H" }

$settings = New-ScheduledTaskSettingsSet `
  -Hidden `
  -StartWhenAvailable `
  -DontStopOnIdleEnd `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0)

$principal = New-ScheduledTaskPrincipal -UserId $RunAsUser -LogonType Interactive -RunLevel Limited

$task = New-ScheduledTask -Action $action -Trigger @($logonTrigger, $reviveTrigger) -Settings $settings -Principal $principal
Register-ScheduledTask -TaskName $TaskName -InputObject $task -Force | Out-Null

Write-Output "Registered scheduled task '$TaskName': at logon of $RunAsUser + hourly revival, one long-lived loop, interactive session, no execution time limit."

if ($StartNow) {
  Start-ScheduledTask -TaskName $TaskName
  Write-Output "Started '$TaskName' now."
}
