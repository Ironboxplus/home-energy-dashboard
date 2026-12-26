# Pure live-mode detection, dot-sourced by run-narrative-batch.ps1 and by
# tests/run-narrative-batch.test.ps1 -- same "no file/network I/O beyond a
# single Test-Path" testability reasoning as lib/daily-decision.ps1's own
# header comment. Split out rather than left as an inline expression in
# run-narrative-batch.ps1 specifically so this decision -- "does today's
# live journal exist" -- can be pinned by a real test instead of only being
# exercised end to end against a real fileDB and a real GPU.

# PLAN_LIVE_NARRATION.md §2.6: the exact filename live_narrator.py writes its
# local per-day journal to (`work-dir\visits-<ShanghaiDate>.json`) -- this
# function is the one place that name is assembled from a directory and a
# date, so run-narrative-batch.ps1 and any test of it stay pointed at the
# same file live_narrator.py actually produces.
function Get-LiveVisitsPath {
  param(
    [Parameter(Mandatory = $true)][AllowEmptyString()][string]$LiveVisitsDir,
    [Parameter(Mandatory = $true)][string]$Date
  )
  if (-not $LiveVisitsDir) { return $null }
  return Join-Path $LiveVisitsDir "visits-$Date.json"
}

# Whether run-narrative-batch.ps1 should switch into live mode for this run:
# true only when a live journal path was resolved AND a real file exists
# there right now. `$null`/empty input (no -LiveVisitsDir given at all, the
# default) always answers false -- every existing call site with no
# -LiveVisitsDir argument keeps running the original path unconditionally.
function Test-LiveModeActive {
  param([AllowNull()][string]$LiveVisitsPath)
  if (-not $LiveVisitsPath) { return $false }
  return [bool](Test-Path -LiteralPath $LiveVisitsPath -PathType Leaf)
}
