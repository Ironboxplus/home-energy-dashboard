[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Assert-True {
  param([Parameter(Mandatory = $true)][bool]$Condition, [Parameter(Mandatory = $true)][string]$Message)
  if (-not $Condition) { throw "ASSERTION FAILED: $Message" }
}

. (Join-Path $PSScriptRoot "..\lib\shanghai-date.ps1")

# --- Get-ShanghaiCalendarDate: the real reported incident, pinned exactly.
# 2026-09-16 03:11 Shanghai time -- the actual timestamp of the real batch
# run that produced a 09-14 row instead of 09-15 -- is 2026-09-15T19:11:00Z
# in UTC. The bug was treating THAT UTC instant's own UTC calendar date
# (09-15) as if it were "today", when the real Shanghai "today" at that
# moment was already 09-16. This is the one assertion the whole fix exists
# to make true. ---

$incidentInstant = [DateTime]::Parse("2026-09-15T19:11:00Z").ToUniversalTime()
$incidentShanghaiDate = Get-ShanghaiCalendarDate -UtcInstant $incidentInstant
Assert-True ($incidentShanghaiDate -eq "2026-09-16") "the real 2026-09-16 03:11 Shanghai run instant (2026-09-15T19:11:00Z) must resolve to Shanghai calendar date 2026-09-16, got $incidentShanghaiDate -- if this is wrong, the whole fix is wrong the same way the bug was"

# --- Get-ShanghaiYesterdayDate: the actual -Date default's real duplicate
# logic. Pins the real-world consequence directly: given the real incident
# instant, the default must resolve to 2026-09-15 ("yesterday" from the
# operator's and the dashboard's shared Shanghai frame), never 2026-09-14
# (the old bug's answer) and never 2026-09-16 (today, not yesterday). ---

$defaultDate = Get-ShanghaiYesterdayDate -UtcInstant $incidentInstant
Assert-True ($defaultDate -eq "2026-09-15") "[the real incident] -Date's default, evaluated at the exact instant of the real 2026-09-16 03:11 run, must be 2026-09-15 (yesterday, Shanghai frame), got $defaultDate"
Assert-True ($defaultDate -ne "2026-09-14") "[regression] must not reproduce the old bug's answer (one day further back than intended)"

# A second, independent instant nowhere near a boundary -- pins that this
# isn't a coincidence of the specific incident timestamp.
$ordinaryInstant = [DateTime]::Parse("2026-06-01T02:00:00Z").ToUniversalTime() # 2026-06-01 10:00 Shanghai
Assert-True ((Get-ShanghaiCalendarDate -UtcInstant $ordinaryInstant) -eq "2026-06-01") "an instant safely in the middle of a Shanghai day must resolve to that same day"
Assert-True ((Get-ShanghaiYesterdayDate -UtcInstant $ordinaryInstant) -eq "2026-05-31") "yesterday from an ordinary mid-day instant must be the previous calendar day"

# --- The boundary itself, both sides, both ways round (UTC->Shanghai and
# Shanghai->UTC), since a fence-post error here is exactly how the original
# bug happened. Shanghai midnight is UTC 16:00 the day before (UTC+8, no
# DST -- see lib/shanghai-date.ps1's header for why this must not be
# hardcoded as a constant offset even though it observably is one today). ---

$justBeforeShanghaiMidnight = [DateTime]::Parse("2026-09-15T15:59:59Z").ToUniversalTime()
Assert-True ((Get-ShanghaiCalendarDate -UtcInstant $justBeforeShanghaiMidnight) -eq "2026-09-15") "[boundary] one second before Shanghai midnight must still be the earlier day"

$exactlyShanghaiMidnight = [DateTime]::Parse("2026-09-15T16:00:00Z").ToUniversalTime()
Assert-True ((Get-ShanghaiCalendarDate -UtcInstant $exactlyShanghaiMidnight) -eq "2026-09-16") "[boundary] exactly at Shanghai midnight (16:00 UTC) must already be the next day"

# --- Get-ShanghaiCalendarDate requires Kind=Utc -- an already-local or
# Unspecified DateTime handed here by mistake is exactly the class of silent
# re-interpretation bug this whole file exists to close. ---

$threwOnLocalKind = $false
try {
  Get-ShanghaiCalendarDate -UtcInstant ([DateTime]::SpecifyKind([DateTime]::Parse("2026-09-15T19:11:00"), [System.DateTimeKind]::Local)) | Out-Null
} catch { $threwOnLocalKind = $true }
Assert-True $threwOnLocalKind "Get-ShanghaiCalendarDate must throw on a non-UTC Kind, not silently reinterpret it as UTC"

$threwOnUnspecifiedKind = $false
try {
  Get-ShanghaiCalendarDate -UtcInstant ([DateTime]::Parse("2026-09-15T19:11:00")) | Out-Null
} catch { $threwOnUnspecifiedKind = $true }
Assert-True $threwOnUnspecifiedKind "Get-ShanghaiCalendarDate must throw on Kind=Unspecified, not silently assume it's already UTC"

# --- Get-ShanghaiDayWindowUtc: the real measured window for the real
# incident's correct day (2026-09-15), independently re-derived here from
# the boundary constants above rather than copied from a comment. ---

$window = Get-ShanghaiDayWindowUtc -Date "2026-09-15"
Assert-True ($window.StartUtc -eq [DateTime]::Parse("2026-09-14T16:00:00.000Z").ToUniversalTime()) "2026-09-15's Shanghai-local window must start at 2026-09-14T16:00:00Z, got $($window.StartUtc.ToString('o'))"
Assert-True ($window.EndUtc -eq [DateTime]::Parse("2026-09-15T16:00:00.000Z").ToUniversalTime()) "2026-09-15's Shanghai-local window must end at 2026-09-15T16:00:00Z, got $($window.EndUtc.ToString('o'))"
Assert-True (($window.EndUtc - $window.StartUtc).TotalHours -eq 24) "every Shanghai calendar day must be exactly 24 real hours wide -- China has no DST transition to shrink or stretch one (unlike, say, a US Pacific day), but this asserts the OUTPUT rather than assuming the input rule, so it would still catch a wrong .NET tz database"

# The old bug's own window shape, so a future regression back to "UTC
# midnight of the same string" is caught here too, not just in the
# calendar-date default: this must NOT equal the (wrong) UTC-midnight
# window, i.e. StartUtc must not be exactly midnight UTC.
Assert-True ($window.StartUtc.Hour -eq 16) "[regression] the window start must be Shanghai midnight converted to UTC (16:00), not UTC midnight of the same date string (the old bug) -- got hour $($window.StartUtc.Hour)"

# --- Round-trip property across a real run of consecutive days: the actual
# assertion team-lead asked for -- "given a real instant, what day does the
# code say it is, and does that day's own computed window actually contain
# the instant back". Not a single fixed pair, a sweep, so a fence-post bug
# that only shows up on some days (leap day, month boundary, year boundary)
# is not lucky enough to hide. ---

$sweepStart = [DateTime]::Parse("2025-12-30T00:00:00Z").ToUniversalTime() # crosses a year boundary
for ($h = 0; $h -lt (24 * 5); $h += 1) {
  $instant = $sweepStart.AddHours($h)
  $day = Get-ShanghaiCalendarDate -UtcInstant $instant
  $win = Get-ShanghaiDayWindowUtc -Date $day
  Assert-True ($instant -ge $win.StartUtc -and $instant -lt $win.EndUtc) "[round-trip] instant $($instant.ToString('o')) resolved to Shanghai day $day, but that day's own window [$($win.StartUtc.ToString('o')), $($win.EndUtc.ToString('o'))) does not contain it"
}

# --- Idempotency: computing the same day's window twice (as a real re-run
# of run-narrative-batch.ps1 -Date <same day> would, e.g. during the
# historical-data reprocessing pass the README describes) must produce byte-
# identical boundaries both times -- no hidden dependency on "now" or on
# call order. ---

$first = Get-ShanghaiDayWindowUtc -Date "2026-03-01"
$second = Get-ShanghaiDayWindowUtc -Date "2026-03-01"
Assert-True ($first.StartUtc -eq $second.StartUtc -and $first.EndUtc -eq $second.EndUtc) "computing the same calendar day's window twice must be idempotent"

# --- Malformed input must fail loudly, same discipline as every other
# strict-mode assertion in this pipeline (see Get-QualifyingRecordingCount's
# own no-default-guessing rule). ---

foreach ($bad in @("2026-9-1", "09-15-2026", "2026/09/15", "not-a-date", "")) {
  $threw = $false
  try { Get-ShanghaiDayWindowUtc -Date $bad | Out-Null } catch { $threw = $true }
  Assert-True $threw "Get-ShanghaiDayWindowUtc must reject malformed date '$bad', not silently misparse it"
}

# --- No hardcoded-DST assumption, asserted rather than just claimed in a
# comment: China Standard Time's real .NET definition must report no DST
# support. If a future Windows update ever changed this, the round-trip
# sweep above (real hour-by-hour DateTimeInfo conversions, not a constant
# offset added in this test) would still be correct either way -- this
# assertion exists to make the "why this is safe" claim executable. ---

$tz = [System.TimeZoneInfo]::FindSystemTimeZoneById("China Standard Time")
Assert-True ($tz.SupportsDaylightSavingTime -eq $false) "this file's header comment claims China Standard Time has no DST -- pinned here as a real, executable check of the actual .NET tz database on this machine, not an assumption"

# --- The hand-synced duplicate, made falsifiable.
#
# run-narrative-batch.ps1's `-Date` default CANNOT call
# Get-ShanghaiYesterdayDate: a script's param() block is its first statement,
# so nothing is dot-sourced yet when its default-value expressions run. The
# logic therefore exists twice, and lib/shanghai-date.ps1's header says to
# "keep the two in sync by hand" -- which, on its own, is a rule nothing
# enforces. Every test above exercises the function; NONE of them would go
# red if someone edited the param default back to
# `(Get-Date).ToUniversalTime().AddDays(-1)`, which is the exact line the
# whole fix exists to remove.
#
# So: read the real default expression out of the real script with the
# PowerShell parser, evaluate THAT TEXT with the clock stubbed to the real
# incident instant, and require it to agree with the tested function. Note
# the two are NOT textually identical (the param version inlines both the
# timezone lookup and the instant, since $Script:ShanghaiTimeZone does not
# exist yet either), so a string comparison would be both wrong and
# tautological -- this compares what they DO. ---

$batchScript = Join-Path $PSScriptRoot "..\run-narrative-batch.ps1"
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($batchScript, [ref]$null, [ref]$parseErrors)
Assert-True ($null -eq $parseErrors -or $parseErrors.Count -eq 0) "run-narrative-batch.ps1 must parse cleanly before its -Date default can be read, got $($parseErrors.Count) parse error(s)"

$dateParameter = $ast.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq "Date" }
Assert-True ($null -ne $dateParameter) "run-narrative-batch.ps1 must still declare a -Date parameter -- if it was renamed, this pin is silently testing nothing"
Assert-True ($null -ne $dateParameter.DefaultValue) "-Date must still have a default value; without one the scheduled task would narrate no day at all"

$defaultExpressionText = $dateParameter.DefaultValue.Extent.Text

# Sanity-check the extraction itself, so a parser change that silently yields
# the wrong node cannot make the comparison below vacuously pass.
Assert-True ($defaultExpressionText -match 'yyyy-MM-dd') "the extracted -Date default expression should format a calendar date; got: $defaultExpressionText"

# Shadow the clock. A function beats a cmdlet in PowerShell's command
# resolution order, so the expression text -- unmodified, exactly as it sits
# in the script -- sees this instead of the real Get-Date.
$incidentLocalEquivalent = $incidentInstant  # 2026-09-15T19:11:00Z == 2026-09-16 03:11 Shanghai
function Get-Date { $incidentLocalEquivalent }

$defaultFromScript = Invoke-Expression $defaultExpressionText
Remove-Item Function:\Get-Date -ErrorAction SilentlyContinue

Assert-True ($defaultFromScript -eq $defaultDate) "run-narrative-batch.ps1's real -Date default expression and Get-ShanghaiYesterdayDate must agree at the same instant -- the script says '$defaultFromScript', the tested function says '$defaultDate'. These are two hand-synced copies of one rule (see lib/shanghai-date.ps1's header); this is the only thing that notices when they drift."
Assert-True ($defaultFromScript -eq "2026-09-15") "[the real incident, through the script's OWN default expression] must be 2026-09-15, got $defaultFromScript"

[pscustomobject]@{ pass = $true } | ConvertTo-Json -Compress
