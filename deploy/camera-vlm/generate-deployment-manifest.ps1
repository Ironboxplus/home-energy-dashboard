[CmdletBinding()]
param(
  [string]$SourceRoot = $PSScriptRoot,
  [string]$OutputPath = (Join-Path $PSScriptRoot "deployment-manifest.json")
)

# Run this locally (against the git-tracked source, not against `.11`)
# every time any file listed below changes, then upload the resulting
# deployment-manifest.json to `.11` alongside those files -- see
# lib/deployment-integrity.ps1's header comment for what this guards
# against. This script is deliberately not itself part of the tracked set:
# it runs once per deploy, is never dot-sourced or shelled out to by the
# nightly batch, and hashing it would just add a second place to remember
# to re-run it after editing it.
#
# .ps1 files are always re-saved with a UTF-8 BOM before hashing, even ones
# with no non-ASCII text today -- this project's own documented gotcha
# (README.md) is that a file gets silently broken on upload if it picks up
# Chinese text later and nobody remembers to re-apply the BOM. Applying it
# unconditionally here means the hash this script records always matches
# the bytes that actually get uploaded, regardless of that history.
$ErrorActionPreference = "Stop"

$trackedFiles = @(
  "run-narrative-batch.ps1",
  # 2026-09-12: extract-keyframes.ps1 left this list because it left the
  # pipeline -- narrate_visits.py extracts its own frames, and a second
  # frame-extraction implementation deployed next to it is the kind of
  # duplicate this manifest would otherwise keep alive by verifying it.
  "narrate_visits.py",
  "query_events.py",
  "lib\daily-decision.ps1",
  "lib\thumbnail-filename.ps1",
  # 2026-09-17: dot-sourced by run-narrative-batch.ps1 for the Shanghai-day
  # window fix -- same reasoning as every other file in this list applies to
  # it verbatim (a stale copy on `.11` would silently keep computing UTC-day
  # windows with no error).
  "lib\shanghai-date.ps1",
  # 2026-09-27 (PLAN_LIVE_NARRATION.md): the resident live-narration path.
  # live_narrator.py and its own installer are new files
  # run-narrative-batch.ps1 now depends on being CONSISTENT with (its own
  # -LiveVisitsDir branch reads live_narrator.py's journal format and calls
  # summarize-day-live.py against live_narrator.py's server) -- the exact
  # "files that must move together" hazard this manifest exists to catch
  # (see lib\deployment-integrity.ps1's header comment).
  "live_narrator.py",
  # 2026-11-09: live_narrator.py imports it for the H2 day summary; a copy that is not the one the
  # narrator was tested with would write other summaries with no error.
  "daily_facts.py",
  "segment_queue.py",
  "summarize-day-live.py",
  "install-live-task.ps1",
  "lib\live-mode.ps1"
)

$manifest = [ordered]@{}
foreach ($relativePath in $trackedFiles) {
  $fullPath = Join-Path $SourceRoot $relativePath
  if (-not (Test-Path -LiteralPath $fullPath -PathType Leaf)) {
    throw "cannot generate manifest: expected source file missing: $fullPath"
  }

  # 2026-09-08 real incident: this repo checkout is shared by multiple
  # concurrent agents. Hashing the raw working tree once silently picked up
  # a DIFFERENT agent's in-progress, uncommitted edit to
  # lib/daily-decision.ps1 -- the resulting manifest didn't match what was
  # actually deployed and tested on `.11`, and would have made the
  # deployment-drift gate this manifest feeds reject a perfectly correct
  # deployment. Not a hard failure (whoever runs this script might BE the
  # one about to commit that exact change), but silent is wrong -- always
  # surface it so it gets a human look before the manifest is trusted.
  $gitStatus = & git -C $SourceRoot status --porcelain -- $relativePath 2>$null
  if ($gitStatus) {
    Write-Warning "'$relativePath' has uncommitted changes ($gitStatus) -- hashing the WORKING TREE as it is right now, which may not match what's committed or what someone else is mid-editing. Verify this is intentional before uploading the manifest."
  }

  if ($fullPath -like "*.ps1") {
    [System.IO.File]::WriteAllText($fullPath, (Get-Content -Raw -Encoding UTF8 $fullPath), [System.Text.UTF8Encoding]::new($true))
  }
  $manifest[$relativePath] = (Get-FileHash -LiteralPath $fullPath -Algorithm SHA256).Hash
}

$manifest | ConvertTo-Json | Set-Content -LiteralPath $OutputPath -Encoding utf8
Write-Output "Wrote deployment manifest ($($trackedFiles.Count) files) to $OutputPath"
