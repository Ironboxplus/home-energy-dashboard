# One generic supervisor for every resident process on `.11` (docs/plans/PLAN_HOST_SUPERVISION.md).
# Task Scheduler starts THIS script once at boot; this script owns the restart loop. See README.md
# for why Task Scheduler's own RestartCount cannot do that job.
#
# What it does, in order, forever:
#   1. Reclaim leftovers of the same program (see -ReclaimMatch) from a previous manual/ad-hoc run.
#   2. Run -PreStartScript (dot-sourced), if given, then Start-Process -PassThru and WaitForExit().
#   3. Log the exit code and run time, then restart after a back-off:
#        - starts at -InitialDelaySeconds;
#        - every run shorter than -FastFailSeconds doubles the delay for the NEXT restart, capped
#          at -MaxDelaySeconds (so a crash loop settles at one attempt per cap interval);
#        - a run of at least -StableSeconds resets the delay to the initial value;
#        - a run in between keeps the delay as it was.
#   4. Child stdout/stderr (-StdoutLog / -StderrLog) go to one file PER LAUNCH
#      (<base>-<yyyyMMdd-HHmmss><ext>), never truncated by the next start: the crash Traceback of
#      the previous run is exactly what a truncating redirect used to destroy (2026-10-11).
#      Per-launch logs and old supervisor logs older than -LogRetentionDays are deleted at each
#      launch; the newest file of each kind is never deleted.
#
# Orphans: the supervisor puts ITSELF into a Win32 Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
# before it starts anything. Every child (and grandchild, with no race between CreateProcess and
# a later "assign child to job") inherits membership, and when the supervisor process ends for any
# reason - Task Scheduler stopping the task, Stop-Process, a crash - the job handle closes and
# Windows kills the whole tree. Nothing is left running that nobody supervises.
#
# [Console]::Out.WriteLine, not Write-Output, for the log line: this repo has hit the "Write-Output
# inside a function silently arrays its return value" PowerShell footgun twice already in one day
# (2026-09-08 ONVIF script; JOURNAL.md has the write-up). The log function isn't meant to return
# anything, but staying off Write-Output removes the possibility by construction.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Name,
  # Full path, or a bare command name resolved on PATH (e.g. "python").
  [Parameter(Mandatory = $true)][string]$Exe,
  # One array element per argument. An element containing whitespace is quoted for you; do not
  # pre-quote it.
  [string[]]$Arguments = @(),
  [string]$WorkingDirectory = "",
  [Parameter(Mandatory = $true)][string]$LogDir,
  # File names (placed in -LogDir) or full paths. Optional; unset means the child's stream is not
  # redirected.
  [string]$StdoutLog = "",
  [string]$StderrLog = "",
  # Dot-sourced before EVERY launch (so a rotated secret is picked up on restart). If it throws, the
  # launch counts as an instantly failed run and goes through the same back-off.
  [string]$PreStartScript = "",
  # Reclaim step 1 only touches processes whose image name equals the leaf name of -Exe AND whose
  # command line contains this text (case-insensitive). Default: the directory of -Exe, so a
  # same-named program installed elsewhere is never matched. For an interpreter such as python.exe,
  # whose directory says nothing about which program it runs, pass the script path.
  [string]$ReclaimMatch = "",
  [double]$InitialDelaySeconds = 5,
  [double]$MaxDelaySeconds = 300,
  [double]$FastFailSeconds = 60,
  [double]$StableSeconds = 600,
  [int]$LogRetentionDays = 14,
  # 0 = restart forever. Anything else makes the supervisor return after that many launches
  # (used by tests/supervise-process.test.ps1 so they can finish without being killed).
  [int]$MaxLaunches = 0
)

$ErrorActionPreference = "Stop"

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$startStamp = Get-Date -Format "yyyyMMdd-HHmmss"
$supervisorLog = Join-Path $LogDir ("supervisor-{0}.log" -f $startStamp)

function Write-Log {
  param([string]$Level, [string]$Message)
  $line = "{0} [{1}] {2}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Level, $Message
  Add-Content -LiteralPath $supervisorLog -Value $line
  [Console]::Out.WriteLine($line)
}

function Format-Seconds {
  param([double]$Seconds)
  return $Seconds.ToString("0.###", [System.Globalization.CultureInfo]::InvariantCulture)
}

# ---- Job Object -----------------------------------------------------------------------------
if (-not ('HostSupervisorJob' -as [type])) {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class HostSupervisorJob {
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cbInfoLength);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();

  // Deliberately never closed: the handle must live exactly as long as this process, so that the
  // OS closing it on our exit is what triggers KILL_ON_JOB_CLOSE.
  static IntPtr job = IntPtr.Zero;

  public static void KillTreeWhenThisProcessEnds() {
    if (job != IntPtr.Zero) return;
    IntPtr h = CreateJobObject(IntPtr.Zero, null);
    if (h == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObject");
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    IntPtr p = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(info, p, false);
      if (!SetInformationJobObject(h, 9 /* JobObjectExtendedLimitInformation */, p, (uint)size))
        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject");
    } finally {
      Marshal.FreeHGlobal(p);
    }
    if (!AssignProcessToJobObject(h, GetCurrentProcess()))
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "AssignProcessToJobObject");
    job = h;
  }
}
"@
}

try {
  [HostSupervisorJob]::KillTreeWhenThisProcessEnds()
  $jobNote = "children die with the supervisor (job object, KILL_ON_JOB_CLOSE)"
} catch {
  # Fail loudly, not silently: without the job a stopped task can leave an unsupervised orphan,
  # and the operator must know that (README.md "Stopping").
  $jobNote = "WARNING no job object ($($_.Exception.Message)); stopping this task will NOT end the child"
}

# ---- helpers --------------------------------------------------------------------------------
function Resolve-Executable {
  if ([System.IO.Path]::IsPathRooted($Exe)) {
    if (-not (Test-Path -LiteralPath $Exe -PathType Leaf)) { throw "executable not found: $Exe" }
    return $Exe
  }
  $cmd = Get-Command -Name $Exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $cmd) { throw "executable '$Exe' not found on PATH" }
  return $cmd.Source
}

function Format-ProcessArgument {
  param([string]$Value)
  if ($Value -eq "") { return '""' }
  if ($Value -match '\s' -and -not ($Value.StartsWith('"') -and $Value.EndsWith('"'))) {
    return '"' + ($Value -replace '"', '\"') + '"'
  }
  return $Value
}

function Resolve-LogPath {
  param([string]$Value)
  if ([System.IO.Path]::IsPathRooted($Value)) { return $Value }
  return Join-Path $LogDir $Value
}

function Get-StampedLogPath {
  param([string]$Value, [string]$Stamp)
  $full = Resolve-LogPath $Value
  $dir = Split-Path -Parent $full
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  return Join-Path $dir ("{0}-{1}{2}" -f [System.IO.Path]::GetFileNameWithoutExtension($full), $Stamp, [System.IO.Path]::GetExtension($full))
}

# Delete files matching a pattern that are older than the retention window, always keeping the
# newest one (the log of the current or most recent run).
function Remove-ExpiredLogs {
  param([string]$Directory, [string]$Filter)
  $files = @(Get-ChildItem -LiteralPath $Directory -Filter $Filter -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
  if ($files.Count -le 1) { return }
  $cutoff = (Get-Date).AddDays(-$LogRetentionDays)
  foreach ($f in ($files | Select-Object -Skip 1)) {
    if ($f.LastWriteTime -lt $cutoff) {
      Remove-Item -LiteralPath $f.FullName -Force -ErrorAction SilentlyContinue
    }
  }
}

function Remove-AllExpiredLogs {
  Remove-ExpiredLogs -Directory $LogDir -Filter "supervisor-*.log"
  foreach ($value in @($StdoutLog, $StderrLog)) {
    if (-not $value) { continue }
    $full = Resolve-LogPath $value
    $filter = "{0}-*{1}" -f [System.IO.Path]::GetFileNameWithoutExtension($full), [System.IO.Path]::GetExtension($full)
    Remove-ExpiredLogs -Directory (Split-Path -Parent $full) -Filter $filter
  }
}

# This process and every ancestor: never reclaim ourselves, the powershell that launched us, or the
# SSH shell above that, even if their command line happens to contain the match text.
function Get-OwnProcessChain {
  $byId = @{}
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | ForEach-Object { $byId[[int]$_.ProcessId] = $_ }
  $chain = New-Object System.Collections.Generic.HashSet[int]
  $current = [int]$PID
  while ($current -gt 0 -and -not $chain.Contains($current)) {
    [void]$chain.Add($current)
    if (-not $byId.ContainsKey($current)) { break }
    $current = [int]$byId[$current].ParentProcessId
  }
  return $chain
}

function Stop-StaleProcesses {
  param([string]$ResolvedExe)
  $leaf = [System.IO.Path]::GetFileName($ResolvedExe)
  $match = $ReclaimMatch
  if (-not $match) { $match = Split-Path -Parent $ResolvedExe }
  $own = Get-OwnProcessChain
  $escapedLeaf = $leaf.Replace("'", "''")
  Get-CimInstance Win32_Process -Filter "Name='$escapedLeaf'" -ErrorAction SilentlyContinue | Where-Object {
    -not $own.Contains([int]$_.ProcessId) -and $_.CommandLine -and
    ($_.CommandLine.IndexOf($match, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
  } | ForEach-Object {
    Write-Log "WARN" "Reclaiming a pre-existing $leaf pid=$($_.ProcessId) matching '$match'"
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
}

# ---- main loop ------------------------------------------------------------------------------
Write-Log "INFO" "[$Name] Supervisor starting (pid=$PID). exe=$Exe; $jobNote"

$delay = $InitialDelaySeconds
$launches = 0

while ($true) {
  $launches++
  $runSeconds = 0.0
  $exitText = "not started"
  try {
    $resolvedExe = Resolve-Executable
    Stop-StaleProcesses -ResolvedExe $resolvedExe
    Start-Sleep -Milliseconds 300

    if ($PreStartScript) {
      . $PreStartScript
    }

    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $startArgs = @{
      FilePath    = $resolvedExe
      NoNewWindow = $true
      PassThru    = $true
    }
    if ($Arguments.Count -gt 0) {
      $startArgs.ArgumentList = @($Arguments | ForEach-Object { Format-ProcessArgument $_ })
    }
    if ($WorkingDirectory) { $startArgs.WorkingDirectory = $WorkingDirectory }
    $stdoutPath = ""
    $stderrPath = ""
    if ($StdoutLog) { $stdoutPath = Get-StampedLogPath $StdoutLog $stamp; $startArgs.RedirectStandardOutput = $stdoutPath }
    if ($StderrLog) { $stderrPath = Get-StampedLogPath $StderrLog $stamp; $startArgs.RedirectStandardError = $stderrPath }
    Remove-AllExpiredLogs

    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $process = Start-Process @startArgs
    # Touching .Handle caches the process handle; without it Windows PowerShell 5.1 can return a
    # null ExitCode for a -PassThru process started with redirected streams / -NoNewWindow.
    $null = $process.Handle
    Write-Log "INFO" "[$Name] Starting $resolvedExe pid=$($process.Id) stdout=$stdoutPath stderr=$stderrPath"
    $process.WaitForExit()
    $runSeconds = $clock.Elapsed.TotalSeconds
    $exitText = "code=$($process.ExitCode)"
  } catch {
    Write-Log "FATAL" "[$Name] Launch failed: $($_.Exception.Message)"
    $exitText = "launch failed"
  }

  if ($MaxLaunches -gt 0 -and $launches -ge $MaxLaunches) {
    Write-Log "INFO" "[$Name] exited ($exitText) after $(Format-Seconds $runSeconds)s; reached -MaxLaunches $MaxLaunches, supervisor returning"
    return
  }

  $wait = $delay
  if ($runSeconds -ge $StableSeconds) {
    $wait = $InitialDelaySeconds
    $delay = $InitialDelaySeconds
  } elseif ($runSeconds -lt $FastFailSeconds) {
    $delay = [Math]::Min($delay * 2, $MaxDelaySeconds)
  }
  Write-Log "WARN" "[$Name] exited ($exitText) after $(Format-Seconds $runSeconds)s; restarting in $(Format-Seconds $wait)s"
  Start-Sleep -Milliseconds ([int]($wait * 1000))
}
