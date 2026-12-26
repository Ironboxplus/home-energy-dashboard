# Real-process tests for ../supervise-process.ps1 - no mocks: every case launches the actual
# supervisor under Windows PowerShell 5.1 with real child processes.
#
# Run (always with the full path, not the pwsh 7 on PATH; .11 runs 5.1):
#   C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -ExecutionPolicy Bypass -File supervise-process.test.ps1
#
# Fast by parameter design: the supervisor's back-off knobs (-InitialDelaySeconds, -MaxDelaySeconds,
# -FastFailSeconds, -StableSeconds) are set to fractions of a second / a few seconds here, and
# -MaxLaunches lets the supervisor return by itself. Nothing relies on a truncated timeout.
$ErrorActionPreference = "Stop"

$PowerShell = "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
$Supervisor = Join-Path (Split-Path -Parent $PSScriptRoot) "supervise-process.ps1"
$Root = Join-Path ([System.IO.Path]::GetTempPath()) ("supervise-test-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $Root | Out-Null

$script:failures = New-Object System.Collections.Generic.List[string]
$script:cleanupIds = New-Object System.Collections.Generic.List[int]

function Assert-True {
  param([bool]$Condition, [string]$Message)
  if ($Condition) { [Console]::Out.WriteLine("  ok   - $Message") }
  else { [Console]::Out.WriteLine("  FAIL - $Message"); $script:failures.Add($Message) }
}

function New-CaseDir {
  param([string]$Case)
  $dir = Join-Path $Root $Case
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  return $dir
}

# A child whose behaviour is chosen per launch by a plan file: one mode per line, consumed in order
# (the last line repeats). Modes: "exit:<code>", "run:<seconds>:<code>", "spawn" (starts a grandchild
# then sleeps), "env" (writes $env:TEST_MARK to a file then sleeps), "echo" (writes its args to a
# file), "err:<text>" (writes text to stderr, exit 1).
function New-ChildScript {
  param([string]$Dir)
  $path = Join-Path $Dir "child.ps1"
  $body = @'
param([string]$PlanFile, [string]$CounterFile, [string]$OutFile)
$n = 0
if (Test-Path $CounterFile) { $n = [int](Get-Content $CounterFile) }
Set-Content $CounterFile ($n + 1)
$plan = @(Get-Content $PlanFile)
$mode = $plan[[Math]::Min($n, $plan.Count - 1)]
$parts = $mode.Split(':', 2)
switch ($parts[0]) {
  'exit' { exit ([int]$parts[1]) }
  'run' { $p = $parts[1].Split(':'); Start-Sleep -Seconds ([double]$p[0]); exit ([int]$p[1]) }
  'spawn' {
    $g = Start-Process -FilePath 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 120' -PassThru -WindowStyle Hidden
    Set-Content $OutFile ([string]$g.Id)
    Start-Sleep -Seconds 120
  }
  'env' { Set-Content $OutFile $env:TEST_MARK; exit 0 }
  'echo' { Set-Content $OutFile ($args -join '|'); exit 0 }
  'err' { [Console]::Error.WriteLine($parts[1]); exit 1 }
  default { exit 99 }
}
'@
  Set-Content -LiteralPath $path -Value $body -Encoding ASCII
  return $path
}

function Get-SupervisorLogText {
  param([string]$LogDir)
  $files = @(Get-ChildItem -LiteralPath $LogDir -Filter "supervisor-*.log" -File | Sort-Object LastWriteTime)
  if ($files.Count -eq 0) { return "" }
  return (Get-Content -LiteralPath $files[-1].FullName -Raw)
}

function Get-ChildLaunchArgs {
  param([string]$Dir, [string]$Child, [string[]]$Extra = @())
  return @(
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $Child,
    "-PlanFile", (Join-Path $Dir "plan.txt"), "-CounterFile", (Join-Path $Dir "counter.txt"), "-OutFile", (Join-Path $Dir "out.txt")
  ) + $Extra
}

# Supervisor args as a command-line fragment; array parameters need the comma form under -File only
# for a single token, so -Arguments is passed through -Command instead.
function Start-SupervisorCommand {
  param([string]$Dir, [string]$Child, [string[]]$ChildArgs, [string]$Tuning, [string]$Extra = "")
  $quoted = ($ChildArgs | ForEach-Object { "'" + ($_ -replace "'", "''") + "'" }) -join ","
  $logDir = Join-Path $Dir "logs"
  # Always scope reclaim to this case's own directory: the default (the exe's directory) would match
  # every powershell.exe on the machine, including whatever is running this test.
  if ($Extra -notmatch '-ReclaimMatch') { $Extra = "$Extra -ReclaimMatch '$Dir'" }
  $cmd = "& '$Supervisor' -Name test -Exe '$PowerShell' -Arguments @($quoted) -LogDir '$logDir' $Tuning $Extra"
  $p = Start-Process -FilePath $PowerShell -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "`"$($cmd -replace '"', '\"')`"") -WindowStyle Hidden -PassThru
  return $p
}

function Wait-ForExit {
  param($Process, [int]$TimeoutSeconds = 60)
  if (-not $Process.WaitForExit($TimeoutSeconds * 1000)) {
    Stop-Process -Id $Process.Id -Force
    throw "supervisor did not return within ${TimeoutSeconds}s"
  }
}

function Get-RestartDelays {
  param([string]$LogText)
  return @([regex]::Matches($LogText, 'restarting in ([0-9.]+)s') | ForEach-Object { [double]$_.Groups[1].Value })
}

function Test-ProcessAlive {
  param([int]$ProcessId)
  return [bool](Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)
}

function Wait-Until {
  param([scriptblock]$Condition, [double]$TimeoutSeconds = 20)
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
    if (& $Condition) { return $true }
    Start-Sleep -Milliseconds 200
  }
  return $false
}

try {
  # ---------------------------------------------------------------------------------------------
  [Console]::Out.WriteLine("case 1: a child that exits 3 is restarted, exit code logged")
  $d = New-CaseDir "restart"
  $child = New-ChildScript $d
  Set-Content (Join-Path $d "plan.txt") "exit:3"
  $p = Start-SupervisorCommand -Dir $d -Child $child -ChildArgs (Get-ChildLaunchArgs $d $child) `
    -Tuning "-InitialDelaySeconds 0.2 -MaxDelaySeconds 0.4 -FastFailSeconds 30 -StableSeconds 60" -Extra "-MaxLaunches 3"
  Wait-ForExit $p
  $log = Get-SupervisorLogText (Join-Path $d "logs")
  Assert-True (([regex]::Matches($log, '\] \[test\] Starting ')).Count -eq 3) "started exactly 3 times"
  Assert-True (([regex]::Matches($log, 'code=3')).Count -eq 3) "exit code 3 logged each time"
  Assert-True ((Get-Content (Join-Path $d "counter.txt")) -eq "3") "the child really ran 3 times"

  # ---------------------------------------------------------------------------------------------
  [Console]::Out.WriteLine("case 2: consecutive fast failures double the delay and cap")
  $d = New-CaseDir "backoff"
  $child = New-ChildScript $d
  Set-Content (Join-Path $d "plan.txt") "exit:1"
  $p = Start-SupervisorCommand -Dir $d -Child $child -ChildArgs (Get-ChildLaunchArgs $d $child) `
    -Tuning "-InitialDelaySeconds 0.5 -MaxDelaySeconds 2 -FastFailSeconds 30 -StableSeconds 60" -Extra "-MaxLaunches 6"
  Wait-ForExit $p
  $delays = Get-RestartDelays (Get-SupervisorLogText (Join-Path $d "logs"))
  Assert-True (($delays -join ",") -eq "0.5,1,2,2,2") "delays were 0.5,1,2,2,2 (got $($delays -join ','))"

  # ---------------------------------------------------------------------------------------------
  [Console]::Out.WriteLine("case 3: a run past the stable threshold resets the delay; a middle-length run keeps it")
  $d = New-CaseDir "reset"
  $child = New-ChildScript $d
  # L1 fast, L2 fast, L3 stable (>= 6s), L4 fast, L5 fast
  Set-Content (Join-Path $d "plan.txt") @("exit:1", "exit:1", "run:7:1", "exit:1", "exit:1")
  $p = Start-SupervisorCommand -Dir $d -Child $child -ChildArgs (Get-ChildLaunchArgs $d $child) `
    -Tuning "-InitialDelaySeconds 0.5 -MaxDelaySeconds 8 -FastFailSeconds 4 -StableSeconds 6" -Extra "-MaxLaunches 5"
  Wait-ForExit $p
  $delays = Get-RestartDelays (Get-SupervisorLogText (Join-Path $d "logs"))
  # L1 waits 0.5 (next 1), L2 waits 1 (next 2), L3 was stable: reset, waits 0.5, L4 fast: waits 0.5 again (not 2)
  Assert-True (($delays -join ",") -eq "0.5,1,0.5,0.5") "delays were 0.5,1,0.5,0.5 (got $($delays -join ','))"

  # ---------------------------------------------------------------------------------------------
  [Console]::Out.WriteLine("case 4: ending the supervisor ends the child and the grandchild")
  $d = New-CaseDir "orphan"
  $child = New-ChildScript $d
  Set-Content (Join-Path $d "plan.txt") "spawn"
  $p = Start-SupervisorCommand -Dir $d -Child $child -ChildArgs (Get-ChildLaunchArgs $d $child) `
    -Tuning "-InitialDelaySeconds 1 -MaxDelaySeconds 2 -FastFailSeconds 30 -StableSeconds 60"
  $out = Join-Path $d "out.txt"
  $ok = Wait-Until { (Test-Path $out) -and ((Get-Content $out -ErrorAction SilentlyContinue) -match '^\d+$') } 30
  Assert-True $ok "child started a grandchild"
  if ($ok) {
    $grandchildId = [int](Get-Content $out)
    $log = Get-SupervisorLogText (Join-Path $d "logs")
    $childId = [int]([regex]::Match($log, 'Starting .* pid=(\d+)').Groups[1].Value)
    $script:cleanupIds.Add($grandchildId); $script:cleanupIds.Add($childId)
    Assert-True (Test-ProcessAlive $childId) "child alive while the supervisor runs"
    Stop-Process -Id $p.Id -Force
    Assert-True (Wait-Until { -not (Test-ProcessAlive $childId) } 10) "child ended after the supervisor was killed"
    Assert-True (Wait-Until { -not (Test-ProcessAlive $grandchildId) } 10) "grandchild ended after the supervisor was killed"
  } else {
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
  }

  # ---------------------------------------------------------------------------------------------
  [Console]::Out.WriteLine("case 5: reclaim matches by command-line path only")
  $d = New-CaseDir "reclaim"
  $child = New-ChildScript $d
  Set-Content (Join-Path $d "plan.txt") "exit:0"
  $matchDir = Join-Path $d "install-here"
  $otherDir = Join-Path $d "install-elsewhere"
  New-Item -ItemType Directory -Force -Path $matchDir, $otherDir | Out-Null
  foreach ($x in @($matchDir, $otherDir)) { Set-Content (Join-Path $x "sleeper.ps1") "Start-Sleep -Seconds 120" }
  $victim = Start-Process -FilePath $PowerShell -ArgumentList @("-NoProfile", "-File", "`"$(Join-Path $matchDir 'sleeper.ps1')`"") -WindowStyle Hidden -PassThru
  $bystander = Start-Process -FilePath $PowerShell -ArgumentList @("-NoProfile", "-File", "`"$(Join-Path $otherDir 'sleeper.ps1')`"") -WindowStyle Hidden -PassThru
  $script:cleanupIds.Add($victim.Id); $script:cleanupIds.Add($bystander.Id)
  Start-Sleep -Milliseconds 800
  $p = Start-SupervisorCommand -Dir $d -Child $child -ChildArgs (Get-ChildLaunchArgs $d $child) `
    -Tuning "-InitialDelaySeconds 0.2 -FastFailSeconds 30 -StableSeconds 60" -Extra "-MaxLaunches 1 -ReclaimMatch '$matchDir'"
  Wait-ForExit $p
  Assert-True (-not (Test-ProcessAlive $victim.Id)) "same program under the matched path was reclaimed"
  Assert-True (Test-ProcessAlive $bystander.Id) "same program under a different path was left alone"
  Assert-True ((Get-SupervisorLogText (Join-Path $d "logs")) -match "Reclaiming a pre-existing powershell.exe pid=$($victim.Id)") "reclaim was logged"

  # ---------------------------------------------------------------------------------------------
  [Console]::Out.WriteLine("case 6: stderr is kept per launch, old logs are pruned, the newest is never pruned")
  $d = New-CaseDir "logs"
  $child = New-ChildScript $d
  Set-Content (Join-Path $d "plan.txt") @("err:first-crash-traceback", "err:second-crash-traceback")
  $logDir = Join-Path $d "logs"
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  $old = Join-Path $logDir "child.err-20200101-000000.log"
  Set-Content $old "ancient"
  (Get-Item $old).LastWriteTime = (Get-Date).AddDays(-30)
  $oldSup = Join-Path $logDir "supervisor-20200101-000000.log"
  Set-Content $oldSup "ancient"
  (Get-Item $oldSup).LastWriteTime = (Get-Date).AddDays(-30)
  $p = Start-SupervisorCommand -Dir $d -Child $child -ChildArgs (Get-ChildLaunchArgs $d $child) `
    -Tuning "-InitialDelaySeconds 1.2 -FastFailSeconds 30 -StableSeconds 60 -LogRetentionDays 14" -Extra "-MaxLaunches 2 -StderrLog child.err.log"
  Wait-ForExit $p
  $errFiles = @(Get-ChildItem $logDir -Filter "child.err-*.log" | Where-Object { $_.Name -ne "child.err-20200101-000000.log" })
  Assert-True ($errFiles.Count -eq 2) "two launches produced two separate stderr files (got $($errFiles.Count))"
  $texts = ($errFiles | ForEach-Object { (Get-Content $_.FullName -Raw).Trim() }) -join ","
  Assert-True ($texts -match "first-crash-traceback" -and $texts -match "second-crash-traceback") "the first launch's stderr survived the second launch"
  Assert-True (-not (Test-Path $old)) "stderr log older than the retention window was deleted"
  Assert-True (-not (Test-Path $oldSup)) "supervisor log older than the retention window was deleted"

  # ---------------------------------------------------------------------------------------------
  [Console]::Out.WriteLine("case 7: PreStartScript runs before the child and its environment reaches it")
  $d = New-CaseDir "prestart"
  $child = New-ChildScript $d
  Set-Content (Join-Path $d "plan.txt") "env"
  $pre = Join-Path $d "pre.ps1"
  Set-Content $pre '$env:TEST_MARK = "from-prestart"'
  $p = Start-SupervisorCommand -Dir $d -Child $child -ChildArgs (Get-ChildLaunchArgs $d $child) `
    -Tuning "-InitialDelaySeconds 0.2 -FastFailSeconds 30 -StableSeconds 60" -Extra "-MaxLaunches 1 -PreStartScript '$pre'"
  Wait-ForExit $p
  Assert-True ((Get-Content (Join-Path $d "out.txt") -ErrorAction SilentlyContinue) -eq "from-prestart") "child saw the variable set by the pre-start script"

  # ---------------------------------------------------------------------------------------------
  [Console]::Out.WriteLine("case 8: arguments with spaces reach the child as one argument")
  $d = New-CaseDir "quoting"
  $child = New-ChildScript $d
  Set-Content (Join-Path $d "plan.txt") "echo"
  $p = Start-SupervisorCommand -Dir $d -Child $child -ChildArgs (Get-ChildLaunchArgs $d $child -Extra @("has space", "plain")) `
    -Tuning "-InitialDelaySeconds 0.2 -FastFailSeconds 30 -StableSeconds 60" -Extra "-MaxLaunches 1"
  Wait-ForExit $p
  Assert-True ((Get-Content (Join-Path $d "out.txt") -ErrorAction SilentlyContinue) -eq "has space|plain") "argument 'has space' stayed one argument"
}
finally {
  foreach ($procId in $script:cleanupIds) { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 300
  Remove-Item -LiteralPath $Root -Recurse -Force -ErrorAction SilentlyContinue
}

if ($script:failures.Count -gt 0) {
  [Console]::Out.WriteLine("FAILED: $($script:failures.Count) assertion(s)")
  exit 1
}
[Console]::Out.WriteLine("PASSED")
exit 0
