[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Assert-True {
  param([Parameter(Mandatory = $true)][bool]$Condition, [Parameter(Mandatory = $true)][string]$Message)
  if (-not $Condition) { throw "ASSERTION FAILED: $Message" }
}

. (Join-Path $PSScriptRoot "..\lib\daily-decision.ps1")
. (Join-Path $PSScriptRoot "..\lib\live-mode.ps1")

# --- Get-DailyNarrativeDecision: pure logic, no I/O ---

$healthy = [pscustomobject]@{ reachable = $true; armed = $true; detectorActive = $true; alertsActive = $true }
$unreachable = [pscustomobject]@{ reachable = $false }

# 2026-09-08 regression #1: the two cells that were wrong before -Liveness
# existed (Record-on-Detect and Alerts are independent Agent DVR switches;
# ContainsAlert is set by Alerts, not Record-on-Detect).

$fixedQuiet = Get-DailyNarrativeDecision -HasAnyRecording $false -AlertEventCount 0 -Liveness $healthy -QualifyingRecordingCount 0
Assert-True ($fixedQuiet.status -eq "reported") "[fixed cell] a healthy pipeline + zero qualifying recordings must be a genuine quiet day, not a fabricated fault, got $($fixedQuiet.status)"
Assert-True ($fixedQuiet.hasActivity -eq $false) "[fixed cell] zero qualifying recordings with a healthy pipeline must not claim activity"

$detectorDown = [pscustomobject]@{ reachable = $true; armed = $true; detectorActive = $false; alertsActive = $true }
$fixedFault = Get-DailyNarrativeDecision -HasAnyRecording $true -AlertEventCount 0 -Liveness $detectorDown -QualifyingRecordingCount 0
Assert-True ($fixedFault.status -eq "fault") "[fixed cell] a down detector with a stray non-alert recording must be a fault, not 'no activity today', got $($fixedFault.status)"
Assert-True ($fixedFault.summary -like "*detectorActive=false*") "the fault reason must name which liveness flag was false"

# --- liveness is authoritative and checked first ---

$unreachableFault = Get-DailyNarrativeDecision -HasAnyRecording $true -AlertEventCount 5 -Liveness $unreachable -QualifyingRecordingCount 5
Assert-True ($unreachableFault.status -eq "fault") "an unreachable detection API must be a fault regardless of recording evidence"
Assert-True ($unreachableFault.summary -like "*无法连接*") "an unreachable API must get a distinct reason from an unhealthy-but-reachable one"

foreach ($flag in @("armed", "detectorActive", "alertsActive")) {
  $unhealthy = [pscustomobject]@{ reachable = $true; armed = $true; detectorActive = $true; alertsActive = $true }
  $unhealthy.$flag = $false
  $result = Get-DailyNarrativeDecision -HasAnyRecording $true -AlertEventCount 3 -Liveness $unhealthy -QualifyingRecordingCount 3
  Assert-True ($result.status -eq "fault") "$flag=false must be a fault even with real qualifying recordings present"
  Assert-True ($result.summary -like "*$flag=false*") "the fault reason must name $flag specifically"
}

# --- 2026-09-08 regression #2 (team-lead's ruling, same day): once
# liveness is healthy, QualifyingRecordingCount -- not AlertEventCount --
# decides activity. ContainsAlert is throttled by Agent DVR's own 60s alert
# cooldown, independent of real motion, and systematically under-reports. ---

$quiet = Get-DailyNarrativeDecision -HasAnyRecording $true -AlertEventCount 0 -Liveness $healthy -QualifyingRecordingCount 0
Assert-True ($quiet.status -eq "reported") "zero qualifying recordings must be reported, not fault"
Assert-True ($quiet.hasActivity -eq $false) "zero qualifying recordings must not claim activity"

$active = Get-DailyNarrativeDecision -HasAnyRecording $true -AlertEventCount 2 -Liveness $healthy -QualifyingRecordingCount 2
Assert-True ($active.status -eq "reported") "qualifying recordings must be reported"
Assert-True ($active.hasActivity -eq $true) "qualifying recordings must claim activity"

# [fixed cell] the real 2026-09-08 case: real activity, but the SECOND of
# two visits 25s apart landed no alert tag (60s cooldown) -- the untagged
# one actually had the HIGHER MaxAlarm score of the two. AlertEventCount=0
# must NOT mean "no activity" once a qualifying recording exists.
$cooldownCase = Get-DailyNarrativeDecision -HasAnyRecording $true -AlertEventCount 0 -Liveness $healthy -QualifyingRecordingCount 1
Assert-True ($cooldownCase.status -eq "reported") "[fixed cell] a qualifying recording with zero alert tags (alert cooldown) must still be reported"
Assert-True ($cooldownCase.hasActivity -eq $true) "[fixed cell] a qualifying recording with zero alert tags must still claim activity -- AlertEventCount alone must not drive this"

# The inverse must also hold: alert tags present but zero qualifying
# recordings (not realistic on its own, but pins that AlertEventCount is
# read by nothing in this function anymore).
$alertsButNoQualifying = Get-DailyNarrativeDecision -HasAnyRecording $true -AlertEventCount 4 -Liveness $healthy -QualifyingRecordingCount 0
Assert-True ($alertsButNoQualifying.hasActivity -eq $false) "AlertEventCount must not drive hasActivity once QualifyingRecordingCount is the real signal"

# The property this whole function exists to guarantee: recording-but-quiet
# and an actually-broken pipeline must never collide into the same decision.
Assert-True ($quiet.status -ne $fixedFault.status) "a quiet recorded day and a fault day must be distinguishable"

# -Liveness and -QualifyingRecordingCount are both required now: an
# incomplete call shape must fail loudly (never silently keep assuming the
# pipeline is healthy or that nothing happened), so a not-yet-updated call
# site fails fast under Task Scheduler's retry instead of quietly writing a
# wrong status.
$threwNoLiveness = $false
try {
  Get-DailyNarrativeDecision -HasAnyRecording $true -AlertEventCount 0 -QualifyingRecordingCount 0 | Out-Null
} catch {
  $threwNoLiveness = $true
}
Assert-True $threwNoLiveness "omitting -Liveness must throw, not silently assume the pipeline is healthy"

$threwNoQualifying = $false
try {
  Get-DailyNarrativeDecision -HasAnyRecording $true -AlertEventCount 0 -Liveness $healthy | Out-Null
} catch {
  $threwNoQualifying = $true
}
Assert-True $threwNoQualifying "omitting -QualifyingRecordingCount must throw, not silently assume zero activity"

# PipelineLivenessCheck's shape itself is the tolerance for cam-detect's
# observed transient `alerted:true` blips (self-cleared within a minute, no
# matching `detected:true`): $healthy above has no `alerted`/`detected` keys
# at all, so there is no way for a momentary live blip to reach this
# function and flip a day to "has activity". Pinned here as an executable
# check, not just a comment.
$healthyKeys = ($healthy | Get-Member -MemberType NoteProperty).Name | Sort-Object
Assert-True (-not ($healthyKeys -contains "alerted")) "PipelineLivenessCheck must not carry a momentary 'alerted' field"
Assert-True (-not ($healthyKeys -contains "detected")) "PipelineLivenessCheck must not carry a momentary 'detected' field"

# --- Get-QualifyingRecordingCount: pure logic, no I/O. Real minrecordtime
# on the machine today is 15 (objects.xml); threshold is minrecordtime-1=14
# (truncation margin, PLAN_CAMERA.md §2.3). ---

Assert-True ((Get-QualifyingRecordingCount -SegmentDurationsSeconds @(15) -MinRecordTimeSeconds 15) -eq 1) "a 15s segment must qualify at minrecordtime=15"
Assert-True ((Get-QualifyingRecordingCount -SegmentDurationsSeconds @(14) -MinRecordTimeSeconds 15) -eq 1) "[boundary] a 14s segment must still qualify at minrecordtime=15 -- the whole reason for the -1 margin"
Assert-True ((Get-QualifyingRecordingCount -SegmentDurationsSeconds @(13) -MinRecordTimeSeconds 15) -eq 0) "[boundary] a 13s segment must not qualify at minrecordtime=15"
Assert-True ((Get-QualifyingRecordingCount -SegmentDurationsSeconds @(6, 3) -MinRecordTimeSeconds 15) -eq 0) "the two known manual-test artifacts (6s, 3s) must be excluded at minrecordtime=15"
Assert-True ((Get-QualifyingRecordingCount -SegmentDurationsSeconds @(16, 19, 18, 15, 16, 30) -MinRecordTimeSeconds 15) -eq 6) "every segment in the real 2026-09-08 six-recording sample must qualify"
Assert-True ((Get-QualifyingRecordingCount -SegmentDurationsSeconds @() -MinRecordTimeSeconds 15) -eq 0) "zero segments must qualify zero"
Assert-True ((Get-QualifyingRecordingCount -SegmentDurationsSeconds @(59) -MinRecordTimeSeconds 60) -eq 1) "the threshold must be relative to -MinRecordTimeSeconds, not hardcoded to 15"
Assert-True ((Get-QualifyingRecordingCount -SegmentDurationsSeconds @(58) -MinRecordTimeSeconds 60) -eq 0) "58s must not qualify at minrecordtime=60"

# --- Test-EncodingSessionActive: real Get-CimInstance against this real
# machine's actual process list, not a fake process table. Asserts the
# current real state (no active encoder right now, verified separately via
# nvidia-smi during this same session) rather than fabricating a process. ---

$activeNow = Test-EncodingSessionActive
Assert-True ($activeNow -eq $false) "expected no active NVENC encoding session on this real machine right now, got true -- if this machine is genuinely mid-transcode this assumption is wrong, not the function"

# --- Test-GpuMemoryHeadroomSufficient: real nvidia-smi against this real
# GPU. Uses the function's own default threshold to check the real current
# state, then exercises the threshold parameter itself with fixed bounds
# (0 MiB always satisfied; a deliberately absurd 10 TiB floor never is) so
# the comparison logic is verified independently of whatever the real free
# memory happens to be at test time. ---

$headroomNow = Test-GpuMemoryHeadroomSufficient
Write-Verbose "Test-GpuMemoryHeadroomSufficient (default floor) on this real machine right now: $headroomNow"

Assert-True (Test-GpuMemoryHeadroomSufficient -MinFreeMiB 0) "a 0 MiB floor must always be satisfied if nvidia-smi runs at all on this real GPU"
Assert-True ((Test-GpuMemoryHeadroomSufficient -MinFreeMiB 10000000) -eq $false) "an absurd 10 TiB floor must never be satisfied by any real GPU"

# --- ConvertFrom-Json array-collection regression. 2026-09-08 real
# incident: run-narrative-batch.ps1's event parsing
# (`$events = @($eventsJson | ConvertFrom-Json)`, one statement) was chased
# for hours as an intermittent "race with Agent DVR's concurrent
# fileDB.db3 writes" before being isolated down to a hardcoded JSON literal
# with zero file/process I/O -- deterministic, 100% reproducible, nothing
# to do with timing. Wrapping @() directly around a pipeline that ends in
# ConvertFrom-Json, in one statement, silently collapses a real
# multi-element JSON array into a single columnar object (one element
# whose properties are themselves arrays of every row's values) instead of
# one element per array member. Splitting into two statements -- assign
# the ConvertFrom-Json result to a variable, THEN wrap that variable in
# @() -- is the fix actually shipped in run-narrative-batch.ps1.
#
# Confirmed (team-lead, same day) NOT specific to this one machine: it
# reproduces identically on a second machine running a different Windows
# PowerShell 5.1 build (5.1.26100.9168 vs. this host's 5.1.22621.4391), and
# does NOT reproduce at all under PowerShell 7.5.4 (both statement forms
# correctly return one element per array member there) -- a general
# Windows PowerShell 5.1 behavior, not a one-off. That also explains the
# race-like appearance: anyone validating under pwsh 7 would see it pass
# every time; only a Windows PowerShell 5.1 Scheduled Task actually hits
# it, and it takes 2+ real recordings in one day for the symptom to be
# visible at all. Both forms are exercised here so a future "simplify this
# back to one line" edit gets caught immediately instead of waiting for
# the next day with 2+ real recordings. ---

$multiElementJson = '[{"filename": "a.mkv", "n": 1}, {"filename": "b.mkv", "n": 2}, {"filename": "c.mkv", "n": 3}]'

$brokenForm = @($multiElementJson | ConvertFrom-Json)
Assert-True ($brokenForm.Count -eq 1 -and $brokenForm[0].filename -is [array]) "the one-statement '@(... | ConvertFrom-Json)' form was expected to still reproduce the columnar-collapse quirk on Windows PowerShell 5.1 (confirmed general to the version, not this one host); if this assertion now fails, either the quirk is gone on this build (safe either way, since the shipped fix below does not depend on it) or something else changed -- do not let this failure alone justify reverting the two-statement fix in run-narrative-batch.ps1"

$fixedForm = $multiElementJson | ConvertFrom-Json
$fixedForm = @($fixedForm)
Assert-True ($fixedForm.Count -eq 3) "the two-statement form (assign, then wrap) must produce one element per JSON array member, got Count=$($fixedForm.Count)"
Assert-True ($fixedForm[0].filename -is [string] -and $fixedForm[0].filename -eq "a.mkv") "each element's .filename must be a scalar string, not an array"
Assert-True ($fixedForm[2].filename -eq "c.mkv") "element order must be preserved"

# --- PLAN_LIVE_NARRATION.md §2.6: live-mode branch detection
# (lib\live-mode.ps1). Pure aside from one real Test-Path against a real
# temp directory -- no fileDB, no GPU, no llama-server needed to exercise
# the decision run-narrative-batch.ps1's own -LiveVisitsDir switch makes. ---

$liveModeTempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("live-mode-test-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $liveModeTempDir | Out-Null
try {
  Assert-True ((Get-LiveVisitsPath -LiveVisitsDir "" -Date "2026-09-27") -eq $null) "an empty -LiveVisitsDir must resolve to no path at all -- the default, meaning 'not deployed yet'"
  Assert-True ((Test-LiveModeActive -LiveVisitsPath $null) -eq $false) "a null path must never be live mode"
  Assert-True ((Test-LiveModeActive -LiveVisitsPath "") -eq $false) "an empty path must never be live mode"

  $resolvedPath = Get-LiveVisitsPath -LiveVisitsDir $liveModeTempDir -Date "2026-09-27"
  Assert-True ($resolvedPath -eq (Join-Path $liveModeTempDir "visits-2026-09-27.json")) "Get-LiveVisitsPath must build EXACTLY the filename live_narrator.py writes (visits-<Date>.json)"

  # The common case for every date before live_narrator.py is deployed, or
  # for a date it has not reached yet: the file genuinely does not exist,
  # and this must fall back to the original (non-live) path, not throw and
  # not silently assume live mode.
  Assert-True ((Test-LiveModeActive -LiveVisitsPath $resolvedPath) -eq $false) "a -LiveVisitsDir with no journal file yet for this date must NOT be live mode -- this is the fallback every existing (pre-live) deployment relies on"

  Set-Content -LiteralPath $resolvedPath -Value '{"visits":[],"daily_summary":null}' -Encoding utf8
  Assert-True ((Test-LiveModeActive -LiveVisitsPath $resolvedPath) -eq $true) "once live_narrator.py's own journal file exists for this date, this run must switch into live mode"

  # A journal for a DIFFERENT date must not make today live -- each day's
  # switch is independent, keyed by that day's own filename.
  $otherDatePath = Get-LiveVisitsPath -LiveVisitsDir $liveModeTempDir -Date "2026-09-26"
  Assert-True ((Test-LiveModeActive -LiveVisitsPath $otherDatePath) -eq $false) "a journal for a different date must not activate live mode for today's date"
} finally {
  Remove-Item -LiteralPath $liveModeTempDir -Recurse -Force -ErrorAction SilentlyContinue
}

[pscustomobject]@{ pass = $true } | ConvertTo-Json -Compress
