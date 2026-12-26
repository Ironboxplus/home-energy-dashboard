# Registers CameraFrpcRuntime: the supervisor (../host-supervisor/) starts the camera package's OWN
# frpc.exe. Replaces the hand-placed D:\tools\camera-frpc\supervise-frpc.ps1
# (PLAN_HOST_SUPERVISION.md).
#
# This is deliberately NOT PeachObj's frpc (peachobj-windows-backend-*, a different frps with its own
# token). The supervisor reclaims only processes named frpc.exe whose command line contains
# $InstallDir, so PeachObj's frpc.exe -- a different file in a different directory -- can never match.
# frpc reconnects to a lost frps by itself; the supervisor only covers the process exiting (loginFailExit
# on a rejected login, a crash, a manual kill). frpc's own output goes to the [log] block of frpc.toml.
#
# Interactive logon, logon trigger: unchanged from the task this replaces (see
# deploy/camera-go2rtc/install-go2rtc-task.ps1 for why).
#
# Usage (ON `.11`, as an administrator):
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-frpc-task.ps1 -RunAsUser cyk
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$RunAsUser,
  [string]$TaskName = "CameraFrpcRuntime",
  [string]$InstallDir = "D:\tools\camera-frpc",
  [string]$SupervisorInstaller = "D:\tools\host-supervisor\install-supervised-task.ps1"
)
$ErrorActionPreference = "Stop"
& $SupervisorInstaller `
  -TaskName $TaskName -Exe (Join-Path $InstallDir "frpc.exe") `
  -Arguments @("-c", (Join-Path $InstallDir "frpc.toml")) `
  -WorkingDirectory $InstallDir -LogDir (Join-Path $InstallDir "logs") `
  -ReclaimMatch $InstallDir `
  -Trigger Logon -RunAsUser $RunAsUser -LogonType Interactive
