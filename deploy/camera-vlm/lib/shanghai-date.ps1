# Pure date/timezone helpers, dot-sourced by run-narrative-batch.ps1 and by
# tests/shanghai-date.test.ps1 -- no file/network I/O, same reasoning as
# daily-decision.ps1's header comment.
#
# 2026-09-17 fix (team-lead / user's own concern about the timeline's dates):
# run-narrative-batch.ps1's `-Date` used to default to
# `(Get-Date).ToUniversalTime().AddDays(-1)` -- UTC yesterday -- while the
# dashboard groups everything by ASIA/SHANGHAI calendar day
# (apps/dashboard/src/domain/time.ts's shanghaiDateForInstant,
# use-camera-timeline.ts's localDateKey, which assumes the browser's own
# local zone IS Shanghai). Those two conventions do not just differ by a
# fixed 8-hour shift; they interact badly with the scheduled task's 03:00
# LOCAL trigger time (install-scheduled-task.ps1:57):
#
#   A run firing at 2026-09-16 03:00 Shanghai time is 2026-09-15 19:00 UTC.
#   `.ToUniversalTime().AddDays(-1)` from THAT UTC instant lands on
#   2026-09-14 -- one day further back than "UTC yesterday" would suggest at
#   a glance, because the UTC clock had not yet crossed into 09-16 when the
#   local clock already had. So a run that should describe "yesterday"
#   (09-15, from the operator's and the dashboard's shared Shanghai frame)
#   instead computed and posted 09-14: real measured consequence, quoted in
#   JOURNAL.md 2026-09-12 (续一) and confirmed again on 2026-09-17 (the
#   09-16 03:11 run produced a 09-14 row; today's "昨天" -- 09-16 -- had no
#   row at all).
#
# The fix here is not "subtract 8 hours instead of 0" -- that would make
# today's specific case happen to line up and nothing else. It is: do
# calendar-day arithmetic entirely in the Shanghai frame (what day is this
# UTC instant, THERE; what is the UTC window for that day, THERE), using
# .NET's own TimeZoneInfo conversion rather than a hardcoded +8, so this
# stays correct even if the underlying tz database ever changes. China has
# no DST today (confirmed via
# `[System.TimeZoneInfo]::FindSystemTimeZoneById("China Standard
# Time").SupportsDaylightSavingTime` -eq `$false` on this real machine) but
# this code must not assume that by construction -- it asks the OS, not a
# constant.

$Script:ShanghaiTimeZone = [System.TimeZoneInfo]::FindSystemTimeZoneById("China Standard Time")

# Given a real UTC instant, returns the Asia/Shanghai calendar date
# (YYYY-MM-DD) it falls on. Requires Kind=Utc rather than silently calling
# .ToUniversalTime() itself -- an already-local DateTime handed here by
# mistake would otherwise be silently reinterpreted as UTC and land on the
# wrong day, exactly the class of bug this file exists to close.
function Get-ShanghaiCalendarDate {
  param([Parameter(Mandatory = $true)][DateTime]$UtcInstant)
  if ($UtcInstant.Kind -ne [System.DateTimeKind]::Utc) {
    throw "Get-ShanghaiCalendarDate requires a UTC DateTime (Kind=Utc), got Kind=$($UtcInstant.Kind) -- convert with .ToUniversalTime() first so the caller's intent is unambiguous."
  }
  $local = [System.TimeZoneInfo]::ConvertTimeFromUtc($UtcInstant, $Script:ShanghaiTimeZone)
  return $local.ToString("yyyy-MM-dd")
}

# Given an Asia/Shanghai calendar date (YYYY-MM-DD), returns the UTC instants
# bounding that day's local midnight-to-midnight window -- the window a batch
# that means "everything recorded on calendar day X" must query, not UTC
# midnight-to-midnight of the same string (run-narrative-batch.ps1 used to do
# exactly that, which is a second, independent bug from the default-value one
# above: even a CORRECTLY chosen $Date was then queried against the wrong 8
# real hours at each end).
function Get-ShanghaiDayWindowUtc {
  param([Parameter(Mandatory = $true)][string]$Date)
  if ($Date -notmatch '^\d{4}-\d{2}-\d{2}$') {
    throw "Get-ShanghaiDayWindowUtc expects a YYYY-MM-DD calendar date, got '$Date'"
  }
  # ParseExact yields Kind=Unspecified (never Utc/Local), which is exactly
  # what ConvertTimeToUtc needs to treat this as wall-clock time IN
  # $Script:ShanghaiTimeZone -- not in whatever zone the machine running this
  # script happens to be set to (today that's also China Standard Time on
  # `.11`, but this function must not depend on that coincidence).
  $localMidnight = [DateTime]::ParseExact($Date, "yyyy-MM-dd", [System.Globalization.CultureInfo]::InvariantCulture)
  $startUtc = [System.TimeZoneInfo]::ConvertTimeToUtc($localMidnight, $Script:ShanghaiTimeZone)
  $endUtc = [System.TimeZoneInfo]::ConvertTimeToUtc($localMidnight.AddDays(1), $Script:ShanghaiTimeZone)
  return [pscustomobject]@{ StartUtc = $startUtc; EndUtc = $endUtc }
}

# Given a real UTC instant, returns the Shanghai calendar date for
# "yesterday" relative to it -- run-narrative-batch.ps1's own default -Date
# value, factored out here purely so it has one real, tested definition.
#
# THE PARAM BLOCK CANNOT CALL THIS FUNCTION: a script's param() must be its
# first statement, so nothing (including this dot-sourced file) is loaded
# yet when that block's own default-value expressions run. run-narrative-
# batch.ps1's `-Date` default is therefore a second copy of this rule rather
# than a call to it. It is NOT textually identical -- it has to inline both
# the instant and the timezone lookup, because neither $UtcInstant nor
# $Script:ShanghaiTimeZone exists at that point -- so the two can only be
# kept in agreement by what they compute, not by what they say.
#
# That agreement is enforced: tests/shanghai-date.test.ps1's last section
# reads the real default expression out of the real script with the
# PowerShell parser and evaluates it against a stubbed clock, then requires
# it to produce the same answer as this function. Reverse-verified on
# 2026-09-17 by restoring the old buggy expression into the param default
# alone -- the script said 2026-09-14, this function said 2026-09-15, red.
function Get-ShanghaiYesterdayDate {
  param([Parameter(Mandatory = $true)][DateTime]$UtcInstant)
  if ($UtcInstant.Kind -ne [System.DateTimeKind]::Utc) {
    throw "Get-ShanghaiYesterdayDate requires a UTC DateTime (Kind=Utc), got Kind=$($UtcInstant.Kind)."
  }
  return [System.TimeZoneInfo]::ConvertTimeFromUtc($UtcInstant, $Script:ShanghaiTimeZone).AddDays(-1).ToString("yyyy-MM-dd")
}
