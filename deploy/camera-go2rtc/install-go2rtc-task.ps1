# Registers Go2rtcCameraRuntime: the supervisor (../host-supervisor/) starts go2rtc.exe, rebuilding
# the camera credential environment from go2rtc-prestart.ps1 before every launch. Replaces the
# hand-placed D:\tools\camera-go2rtc\supervise-go2rtc.ps1 (PLAN_HOST_SUPERVISION.md).
#
# Interactive logon, logon trigger: unchanged from the task this replaces -- Win32-OpenSSH ties a
# plain Start-Process child to a job object that is torn down when the SSH channel closes, so the
# process must belong to Task Scheduler's own session, and this task has always been the
# Interactive one. Do not switch it to S4U without re-reading README.md.
#
# Usage (ON `.11`, as an administrator):
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-go2rtc-task.ps1 -RunAsUser cyk
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$RunAsUser,
  [string]$TaskName = "Go2rtcCameraRuntime",
  [string]$InstallDir = "D:\tools\camera-go2rtc",
  [string]$PreStartScript = "D:\tools\camera-go2rtc\go2rtc-prestart.ps1",
  [string]$SupervisorInstaller = "D:\tools\host-supervisor\install-supervised-task.ps1"
)
$ErrorActionPreference = "Stop"
$logDir = Join-Path $InstallDir "logs"
& $SupervisorInstaller `
  -TaskName $TaskName -Exe (Join-Path $InstallDir "go2rtc.exe") `
  -Arguments @("-config", (Join-Path $InstallDir "go2rtc.yaml")) `
  -WorkingDirectory $InstallDir -LogDir $logDir -StdoutLog "go2rtc.out.log" -StderrLog "go2rtc.err.log" `
  -PreStartScript $PreStartScript `
  -Trigger Logon -RunAsUser $RunAsUser -LogonType Interactive
