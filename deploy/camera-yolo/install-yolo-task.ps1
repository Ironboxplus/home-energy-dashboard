# Registers yolo_marker.py (under host-supervisor) as the resident scheduled task `CameraYoloMarker` on `.11`,
# written like ../camera-vlm/install-live-task.ps1 (a hand-typed Register-ScheduledTask is how a
# production task drifts from what was reviewed). THIS FILE IS NOT RUN BY THE AUTHOR; the
# deployment is a separate, approved step (docs/plans/PLAN_CAM_YOLO.md section 6).
#
# - AtStartup (+4 min, one minute after CameraVlmLive), no time limit, MultipleInstances IgnoreNew,
#   S4U as the same user the narrator runs as. The task only starts ../host-supervisor/
#   supervise-process.ps1, which runs the marker directly, restarts it with back-off (exit code 2,
#   DirectML not the first provider, is deliberate and is restarted like any other exit) and keeps
#   every launch's stderr in its own marker.err-<time>.log (PLAN_HOST_SUPERVISION.md).
# - It does not touch CameraVlmLive, go2rtc, Agent DVR or any other task.
#
# BEFORE the first run, the narrator must forward go2rtc's GPU-contention push to the marker.
# go2rtc's gpu_contention_url takes a single address and it is the narrator's, so the narrator
# task needs one more argument:
#     --forward-contention-url http://127.0.0.1:8738/gpu-contention
# (live_narrator.py ContentionForwarder; a dead target never affects the narrator; install-live-task.ps1
# -ForwardContentionUrl). The port is this script's -ListenPort, passed on as --listen-port.
#
# One-time environment (uv, never the global py -3.11 site-packages):
#     cd D:\tools\camera-yolo
#     D:\tools\uv\bin\uv.exe sync --frozen        # builds D:\tools\camera-yolo\.venv from pyproject.toml + uv.lock
#
# Usage (run ON `.11`, as an administrator):
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-yolo-task.ps1 `
#     -RunAsUser "cyk" -DashboardBaseUrl "https://home.example.com"
# Uninstall:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-yolo-task.ps1 -Uninstall
[CmdletBinding()]
param(
  [string]$RunAsUser,
  [string]$DashboardBaseUrl,
  [string]$TaskName = "CameraYoloMarker",
  [string]$MarkerScript = "D:\tools\camera-yolo\yolo_marker.py",
  [string]$PythonExe = "D:\tools\camera-yolo\.venv\Scripts\python.exe",
  [string]$WorkDir = "D:\tools\camera-yolo\work",
  [string]$ThumbnailDir = "D:\tools\camera-vlm\thumbnails",
  [string]$ModelPath = "D:\tools\camera-yolo\models\yolo11n_736x1280.onnx",
  [string]$VlmDir = "D:\tools\camera-vlm",
  [string]$SupervisorInstaller = "D:\tools\host-supervisor\install-supervised-task.ps1",
  [string]$IngestTokenFile = "C:\tools\camera-vlm\ingest-token.txt",
  [string]$WorkingDirectory = "D:\tools\camera-yolo",
  [string]$Since = "2026-09-11T00:00:00Z",
  [int]$ListenPort = 8738,
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "Unregistered scheduled task '$TaskName' (if it existed)."
  return
}

if (-not $RunAsUser) { throw "install-yolo-task.ps1 requires -RunAsUser (omit -Uninstall to install)." }
if (-not $DashboardBaseUrl) { throw "install-yolo-task.ps1 requires -DashboardBaseUrl (omit -Uninstall to install)." }

$markerArguments = @(
  $MarkerScript,
  "--model", $ModelPath,
  "--vlm-dir", $VlmDir,
  "--db", (Join-Path $WorkDir "samples.db"),
  "--thumbnail-dir", $ThumbnailDir,
  "--dashboard-base-url", $DashboardBaseUrl,
  "--ingest-token-file", $IngestTokenFile,
  "--since", $Since,
  "--listen-port", "$ListenPort"
)

& $SupervisorInstaller `
  -TaskName $TaskName -Exe $PythonExe -Arguments $markerArguments `
  -WorkingDirectory $WorkingDirectory -LogDir $WorkDir -StderrLog "marker.err.log" `
  -ReclaimMatch $MarkerScript `
  -Trigger Boot -DelayMinutes 4 -RunAsUser $RunAsUser -LogonType S4U
Write-Output "since=$Since, contention listener 127.0.0.1:$ListenPort."
