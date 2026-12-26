[CmdletBinding()]
param(
  [string]$InstallDir = "D:\tools\easytier-watchdog"
  , [string]$GuiPath = "C:\Users\cyk\AppData\Local\easytier-gui\easytier-gui.exe"
  # The virtual address this machine is supposed to own on the `home` network.
  # Health is defined as "this address is present", not "a process with the
  # right name exists": the process can outlive its tunnel, and it is the
  # address the rest of the fleet dials.
  , [string]$ExpectedAddress = "10.10.10.11"
  , [int]$IntervalSeconds = 60
  # Seconds to leave the GUI alone after starting it. Measured on `.11`:
  # the adapter and address appear within ~15s of launch, so 45s is generous
  # enough that a slow start is never mistaken for a failed one.
  , [int]$GraceSeconds = 45
  # How many consecutive unhealthy checks are tolerated while the process is
  # still alive before it gets restarted. Only the "process gone" case is
  # healed immediately -- a live process with a missing address might be
  # mid-reconnect, and killing it for that would turn a blip into an outage.
  , [int]$RestartAfterUnhealthyChecks = 5
  , [switch]$Once
)

# Keeps EasyTier alive on `.11`.
#
# Why this exists, from the 2026-09-11 incident:
#
# EasyTier on `.11` is not a service. It is `easytier-gui.exe`, a Tauri/WebView
# desktop app, launched once at logon by `HKCU\...\Run` with `--autostart`, and
# carrying BOTH virtual networks in one process (et_3_bb98 = 10.126.126.1 and
# et_3_5nce = 10.10.10.11). It has exactly one life: when that process ends,
# nothing restarts it until somebody logs in again. On 2026-09-11 it ended at
# 13:06:03 and stayed dead -- the machine had been up 14 days at that point, so
# "it'll come back on reboot" meant "it comes back in two weeks".
#
# How it died, from `C:\Windows\System32\easytier-panic.log` (System32 is the
# working directory a Run-key process inherits, which is how we know it was the
# autostart instance):
#
#   thread: tokio-runtime-worker
#   location: easytier\src\tunnel\wireguard.rs:632:43
#   panic info: called `Result::unwrap()` on an `Err` value:
#               Os { code: 10022, kind: InvalidInput, "提供了一个无效的参数" }
#
# WSAEINVAL out of the WireGuard listener, unwrapped, panicking a tokio worker
# and aborting the process. EasyTier 2.3.2 does this in more than one place --
# `D:\tools\easytier-windows-x86_64-v1.2.1\...\easytier-panic.log` holds the
# same shape from 2026-08-21, that one a DNS failure (code 11001) at
# easytier-core.rs:668. This is a recurring class of death, not a one-off, so
# the fix is a supervisor, not a bug report.
#
# Why the death left no trace anywhere else, and why this script logs the way
# it does: a Rust panic aborts, and this machine has Windows Error Reporting
# switched off (`HKLM:\SOFTWARE\Microsoft\Windows\Windows Error Reporting`
# Disabled=1, WerSvc Stopped/Disabled), so there is no Application-log crash
# event. The GUI's own file logging is off as well -- every file in
# `%LOCALAPPDATA%\com.kkrainbow.easytier\logs` is 0 bytes -- and 2.3.2 does not
# take `--file-log-level` (passing `--help` doesn't print help, it tries to open
# a window and panics on the tray icon). So the ONLY durable record of "it was
# alive at T and gone at T+1" that this box can produce is the one written here.
#
# Why not an NSSM service, which is how it used to run: the `easytier` NSSM
# service was deliberately deleted. `~/.ssh/config` records the reason on
# 2026-08-29 -- "10.10.10.11 is blackholed by a routing conflict on pc's own
# dual EasyTier instances" -- i.e. the service and the GUI were both up and
# fought over the same virtual network. Re-registering it would recreate the
# exact conflict that removing it fixed. NSSM is still installed and still runs
# `alist` and `sync`, so its absence here is a choice, not an oversight.
#
# Consequence worth knowing: this task can only run while `cyk` is logged on at
# the console, because a Tauri app cannot start in session 0 (verified: it dies
# with WebView2Error "无效的窗口句柄"). That is not a regression -- the Run-key
# autostart it is backstopping has the same requirement.

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$script:LogPath = Join-Path $InstallDir "watchdog.log"
$script:StatePath = Join-Path $InstallDir "state.json"
$script:PanicDir = Join-Path $InstallDir "panics"

# Panic files EasyTier may write, each keyed to how that instance was started:
# System32 for the logon Run-key instance, $InstallDir for the one this script
# starts (it passes its own working directory), the profile root for anything
# run by hand from a shell.
$script:PanicSources = @(
  (Join-Path $InstallDir "easytier-panic.log"),
  "C:\Windows\System32\easytier-panic.log",
  (Join-Path $env:USERPROFILE "easytier-panic.log")
)

function Write-WatchdogLog {
  param([string]$Message)
  $line = "[{0}] {1}" -f (Get-Date).ToString("yyyy-MM-ddTHH:mm:ssK"), $Message
  Add-Content -LiteralPath $script:LogPath -Value $line -Encoding UTF8
  Write-Output $line
  # Trim rarely and in bulk rather than rewriting the file every minute.
  $item = Get-Item -LiteralPath $script:LogPath
  if ($item.Length -gt 2MB) {
    $kept = Get-Content -LiteralPath $script:LogPath -Tail 5000
    Set-Content -LiteralPath $script:LogPath -Value $kept -Encoding UTF8
  }
}

function Save-PanicEvidence {
  # Copies any panic log EasyTier left behind into panics\, named after the
  # panic's own timestamp so re-copying the same file is a no-op. EasyTier
  # truncates easytier-panic.log on each panic, so without this the previous
  # cause of death is destroyed by the next one -- which is precisely what
  # nearly happened on 2026-09-11.
  foreach ($source in $script:PanicSources) {
    if (-not (Test-Path -LiteralPath $source)) { continue }
    try {
      $stamp = (Get-Item -LiteralPath $source).LastWriteTime.ToString("yyyyMMdd-HHmmss")
      $target = Join-Path $script:PanicDir ("easytier-panic-" + $stamp + ".log")
      if (Test-Path -LiteralPath $target) { continue }
      Copy-Item -LiteralPath $source -Destination $target -Force
      Write-WatchdogLog ("archived panic evidence: {0} -> {1}" -f $source, (Split-Path $target -Leaf))
    }
    catch {
      # Never let evidence collection stop the actual healing.
      Write-WatchdogLog ("could not archive {0}: {1}" -f $source, $_.Exception.Message)
    }
  }
}

function Test-TunnelHealthy {
  $addresses = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object -ExpandProperty IPAddress)
  return ($addresses -contains $ExpectedAddress)
}

function Get-GuiProcesses {
  # Callers MUST re-wrap this in @(). PowerShell unrolls a returned array, so
  # an empty result arrives as $null, and `$null.Count` throws under
  # Set-StrictMode -Version Latest. That failure hides in exactly the branch
  # that matters: with the GUI alive the array has two entries and everything
  # works, and the moment it dies -- the only moment this script exists for --
  # every pass throws "在此对象上找不到属性「Count」" instead of restarting it.
  # Found by killing EasyTier for real on 2026-09-11; the healthy-path smoke
  # test had passed cleanly minutes earlier.
  return @(Get-Process -Name "easytier-gui" -ErrorAction SilentlyContinue)
}

function Start-EasyTierGui {
  # WorkingDirectory matters and is not cosmetic: it decides where the next
  # panic log lands. Pointing it at $InstallDir is what turns the next death
  # into evidence sitting next to this log instead of a file in System32 that
  # nobody thinks to look for.
  Save-PanicEvidence
  Start-Process -FilePath $GuiPath -ArgumentList "--autostart" -WorkingDirectory $InstallDir | Out-Null
  Write-WatchdogLog ("started {0} --autostart (cwd {1}); waiting {2}s for the tunnel" -f (Split-Path $GuiPath -Leaf), $InstallDir, $GraceSeconds)
  Start-Sleep -Seconds $GraceSeconds
  if (Test-TunnelHealthy) { Write-WatchdogLog ("recovered: {0} is up again" -f $ExpectedAddress) }
  else { Write-WatchdogLog ("started, but {0} has not appeared yet" -f $ExpectedAddress) }
}

function Read-State {
  if (Test-Path -LiteralPath $script:StatePath) {
    try { return Get-Content -LiteralPath $script:StatePath -Raw | ConvertFrom-Json }
    catch { }
  }
  return [pscustomobject]@{ unhealthyChecks = 0; lastReport = "" }
}

function Write-State {
  param($State)
  $State | ConvertTo-Json -Compress | Set-Content -LiteralPath $script:StatePath -Encoding UTF8
}

function Invoke-WatchdogPass {
  $state = Read-State
  $healthy = Test-TunnelHealthy
  $processes = @(Get-GuiProcesses)

  if ($healthy) {
    if ($state.unhealthyChecks -gt 0) {
      Write-WatchdogLog ("healthy again after {0} unhealthy check(s)" -f $state.unhealthyChecks)
    }
    $state.unhealthyChecks = 0
    # A once-an-hour heartbeat, so the log can later answer "when was it last
    # definitely alive" without one line per minute.
    $hour = (Get-Date).ToString("yyyy-MM-ddTHH")
    if ($state.lastReport -ne $hour) {
      Write-WatchdogLog ("healthy: {0} present, {1} gui process(es)" -f $ExpectedAddress, $processes.Count)
      $state.lastReport = $hour
    }
    Write-State $state
    return
  }

  $state.unhealthyChecks = [int]$state.unhealthyChecks + 1

  if ($processes.Count -eq 0) {
    Write-WatchdogLog ("unhealthy: {0} missing and no easytier-gui process -- restarting" -f $ExpectedAddress)
    $state.unhealthyChecks = 0
    Write-State $state
    Start-EasyTierGui
    return
  }

  if ($state.unhealthyChecks -ge $RestartAfterUnhealthyChecks) {
    Write-WatchdogLog ("unhealthy for {0} checks with {1} gui process(es) alive -- stopping and restarting" -f $state.unhealthyChecks, $processes.Count)
    foreach ($process in $processes) {
      try { Stop-Process -Id $process.Id -Force -ErrorAction Stop }
      catch { Write-WatchdogLog ("could not stop pid {0}: {1}" -f $process.Id, $_.Exception.Message) }
    }
    Start-Sleep -Seconds 3
    $state.unhealthyChecks = 0
    Write-State $state
    Start-EasyTierGui
    return
  }

  Write-WatchdogLog ("unhealthy: {0} missing but {1} gui process(es) alive -- check {2}/{3} before restart" -f $ExpectedAddress, $processes.Count, $state.unhealthyChecks, $RestartAfterUnhealthyChecks)
  Write-State $state
}

New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
New-Item -ItemType Directory -Path $script:PanicDir -Force | Out-Null
if (-not (Test-Path -LiteralPath $script:LogPath)) { Set-Content -LiteralPath $script:LogPath -Value "" -Encoding UTF8 }

if (-not (Test-Path -LiteralPath $GuiPath)) {
  Write-WatchdogLog ("FATAL: {0} does not exist; watchdog cannot supervise what is not installed" -f $GuiPath)
  exit 1
}

if ($Once) {
  Invoke-WatchdogPass
  exit 0
}

# A single long-lived loop rather than a scheduled task firing every minute:
# the task runs in the interactive console session (it has to -- see the header),
# and a process launched there flashes a window. Once per logon is tolerable on
# a PC someone is actually sitting at; 1440 times a day is not.
Write-WatchdogLog ("watchdog started: watching {0}, every {1}s" -f $ExpectedAddress, $IntervalSeconds)
while ($true) {
  try { Invoke-WatchdogPass }
  catch { Write-WatchdogLog ("pass failed: " + $_.Exception.Message) }
  Start-Sleep -Seconds $IntervalSeconds
}
