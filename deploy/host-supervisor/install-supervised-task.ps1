# Registers (or replaces, -Force) a Scheduled Task whose only job is to START supervise-process.ps1
# once; the supervisor owns restarting the real program from then on. Task Scheduler's own
# RestartCount is NOT used: it only fires when a task fails to START, never when the action's
# process exits non-zero (README.md "Why", with the 2026-10-11 and 2026-10-21 evidence).
#
# Service-specific install scripts (deploy/camera-vlm/install-live-task.ps1,
# deploy/camera-yolo/install-yolo-task.ps1, deploy/opera-jellyfin/install-jellyfin.ps1,
# deploy/camera-go2rtc/install-go2rtc-task.ps1, deploy/camera-frpc/install-frpc-task.ps1) call this
# one with their own program, arguments and trigger; nothing else in the repo registers a
# resident task by hand.
#
# - ExecutionTimeLimit 0 (TimeSpan.Zero means "no limit" to Task Scheduler): the supervisor is
#   meant to run until shutdown.
# - AllowStartIfOnBatteries / DontStopIfGoingOnBatteries: a resident service must not be stopped
#   because Windows thinks it is on battery (a UPS can look like one). Go2rtcCameraRuntime and
#   CameraFrpcRuntime already had both; the S4U tasks had Task Scheduler's defaults (disallow /
#   stop), which would have ended them on the first UPS event.
# - MultipleInstances IgnoreNew: a second supervisor on top of a running one would double-drive the
#   same program.
# - -RunAsUser / -LogonType are NOT defaulted on purpose and must be kept as the task already has
#   them. S4U (no stored password, no interactive session) for the AI/media tasks; Interactive for
#   go2rtc and frpc, which are Interactive for a reason (deploy/camera-go2rtc/README.md and
#   supervise-go2rtc's own comment: they need the interactive logon session). Check the existing
#   task before re-registering: (Get-ScheduledTask -TaskName X).Principal.
#
# Usage (run ON `.11`, as an administrator):
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-supervised-task.ps1 `
#     -TaskName CameraYoloMarker -Exe D:\tools\camera-yolo\.venv\Scripts\python.exe `
#     -Arguments D:\tools\camera-yolo\yolo_marker.py,--listen-port,8738 `
#     -LogDir D:\tools\camera-yolo\work -StderrLog marker.err.log `
#     -ReclaimMatch D:\tools\camera-yolo\yolo_marker.py `
#     -Trigger Boot -DelayMinutes 4 -RunAsUser cyk -LogonType S4U
# Uninstall:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-supervised-task.ps1 -TaskName X -Uninstall
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$TaskName,
  [string]$Name = "",
  [string]$Exe,
  [string[]]$Arguments = @(),
  [string]$WorkingDirectory = "",
  [string]$LogDir,
  [string]$StdoutLog = "",
  [string]$StderrLog = "",
  [string]$PreStartScript = "",
  [string]$ReclaimMatch = "",
  [ValidateSet("Boot", "Logon")][string]$Trigger = "Boot",
  [int]$DelayMinutes = 0,
  [string]$RunAsUser,
  [ValidateSet("S4U", "Interactive")][string]$LogonType,
  [string]$SupervisorPath = "D:\tools\host-supervisor\supervise-process.ps1",
  # Start the task right after registering (a Running task is not interrupted by -Force
  # re-registration; stop it first when replacing a live one).
  [switch]$StartNow,
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "Unregistered scheduled task '$TaskName' (if it existed)."
  return
}

foreach ($required in @("Exe", "LogDir", "RunAsUser", "LogonType")) {
  if (-not (Get-Variable -Name $required -ValueOnly)) { throw "install-supervised-task.ps1 requires -$required (omit nothing but -Uninstall)." }
}
if (-not $Name) { $Name = $TaskName }

# Everything is passed through ONE -Command string, because -File cannot carry an array parameter
# (-Arguments a,b arrives as the single string "a,b"). Single-quoted literals; embedded single
# quotes are doubled. A double quote anywhere would end the task's outer "..." wrapper, so refuse.
function ConvertTo-SingleQuoted {
  param([string]$Value)
  if ($Value.Contains('"')) { throw "value contains a double quote, which the task command line cannot carry: $Value" }
  return "'" + $Value.Replace("'", "''") + "'"
}

$parts = New-Object System.Collections.Generic.List[string]
$parts.Add("& " + (ConvertTo-SingleQuoted $SupervisorPath))
$parts.Add("-Name " + (ConvertTo-SingleQuoted $Name))
$parts.Add("-Exe " + (ConvertTo-SingleQuoted $Exe))
if ($Arguments.Count -gt 0) {
  $parts.Add("-Arguments @(" + (($Arguments | ForEach-Object { ConvertTo-SingleQuoted $_ }) -join ",") + ")")
}
$parts.Add("-LogDir " + (ConvertTo-SingleQuoted $LogDir))
if ($WorkingDirectory) { $parts.Add("-WorkingDirectory " + (ConvertTo-SingleQuoted $WorkingDirectory)) }
if ($StdoutLog) { $parts.Add("-StdoutLog " + (ConvertTo-SingleQuoted $StdoutLog)) }
if ($StderrLog) { $parts.Add("-StderrLog " + (ConvertTo-SingleQuoted $StderrLog)) }
if ($PreStartScript) { $parts.Add("-PreStartScript " + (ConvertTo-SingleQuoted $PreStartScript)) }
if ($ReclaimMatch) { $parts.Add("-ReclaimMatch " + (ConvertTo-SingleQuoted $ReclaimMatch)) }
$command = ($parts -join " ")

# No -WindowStyle Hidden, on purpose: on 2026-10-22 an S4U task started with
# `-ExecutionPolicy Bypass -WindowStyle Hidden` intermittently produced a powershell.exe that sat
# at 1 thread / 0 CPU / no modules for 30 s and then exited -1 without running a single line
# (reproduced with a one-line Set-Content command; the same command without -WindowStyle never
# failed). An S4U task runs in session 0, where no window is ever visible anyway; the two
# Interactive tasks showed a console window before this change too.
$argumentList = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "{0}"' -f $command
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $argumentList

if ($Trigger -eq "Boot") {
  $taskTrigger = New-ScheduledTaskTrigger -AtStartup
} else {
  $taskTrigger = New-ScheduledTaskTrigger -AtLogOn -User $RunAsUser
}
if ($DelayMinutes -gt 0) { $taskTrigger.Delay = "PT{0}M" -f $DelayMinutes }

# No -RestartCount / -RestartInterval: see the header.
$settings = New-ScheduledTaskSettingsSet `
  -Hidden `
  -StartWhenAvailable `
  -DontStopOnIdleEnd `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
  -MultipleInstances IgnoreNew

$principal = New-ScheduledTaskPrincipal -UserId $RunAsUser -LogonType $LogonType -RunLevel Limited

$task = New-ScheduledTask -Action $action -Trigger @($taskTrigger) -Settings $settings -Principal $principal
Register-ScheduledTask -TaskName $TaskName -InputObject $task -Force | Out-Null

Write-Output "Registered scheduled task '$TaskName': $Trigger trigger (+${DelayMinutes}min), runs supervise-process.ps1 as $RunAsUser ($LogonType), no Task Scheduler restart policy."
Write-Output "  $command"
if ($StartNow) {
  Start-ScheduledTask -TaskName $TaskName
  Write-Output "Started '$TaskName'."
}
