<#
.SYNOPSIS
SUPERSEDED -- kept only as a record of a fix attempt that did NOT survive a
real service restart. Use enable-camera-alerts.mjs instead (drives the real
Web UI save flow); do not run this script expecting it to stick.

Direct-file-edit attempt to turn on Agent DVR's "Alerts" feature for the
camera object (oid=2), which is a DIFFERENT switch from "Record on Detect"
and was left off.

.WHY SUPERSEDED
Running this script DOES change objects.xml on disk (verified immediately
after running), but a real `Restart-Service -Name Agent -Force` reverted the
camera's <alerts> node back to `active="false"` -- Agent DVR flushed its own
in-memory state back over the file-level edit on restart, the same
config.xml-flushing behavior PLAN_CAMERA.md section 2.9 already documented,
now shown to also apply to at least this one objects.xml field (previously
only the <detector> node's fields had been confirmed to survive this way,
across four independent restarts -- that precedent does not generalize to
every field in the file). enable-camera-alerts.mjs fixes the same problem by
driving the app's real Web UI save flow instead (the "Alerts: Off/On" toggle
in the camera's Configure dialog), confirmed via a real service restart to
persist. Left in the repo, unlike a deleted throwaway, because it documents
which approach doesn't work and why -- so nobody re-tries it expecting a
different result.

.DESCRIPTION
PLAN_CAMERA.md stage 0 investigation (2026-09-08) found that motion
detection was not producing any *alert-tagged* recordings, and the daily
narrative pipeline's fault-vs-quiet distinction depends on
alert-tagged-recording counts (apps/dashboard/src/domain/camera/
daily-narrative-status.ts's alertEventCount). Root cause, confirmed against
three independent sources (not guessed):

  1. Live objects.xml: the camera object's <alerts> node reads
     `active="false"` -- a SEPARATE switch from the <detector> node's
     `recordondetect="true"` (which IS on and IS what has been producing
     recordings).
  2. Live getObject API: `data.alertsActive: false` on oid=2, confirming the
     XML reading matches the running process's actual state (not stale).
  3. Agent DVR's own official docs (ispyconnect.com/docs/agent/alerts,
     ispyconnect.com/docs/agent/adding-cameras) and its own client-side
     localization strings (langs/en.json: "alertshelp": "Alerts are
     triggered by detectors", as a DISTINCT concept from
     "recordondetecthelp": "Record when motion is detected"): Alerts and
     Record-on-Detect are two independent features. A recording created
     purely by Record-on-Detect does not, by itself, get flagged
     `ContainsAlert=1` in fileDB.db3 -- only the Alerts subsystem raises
     alert events, and Alerts was off.

Practical effect of the bug: even if the detector fires on real motion and
Agent DVR dutifully records a full clip, that recording's `ContainsAlert`
stays 0 forever, because the subsystem that sets it was disabled. This is
NOT the same bug as "detection never fires" (see README's existing caveat
about the two known recordings being too short / likely manual-test
artifacts) -- it is a second, independent bug: even a *working* detector
would never be visible to the narrative pipeline's activity signal.

Fixed here by flipping `<alerts ... active="false" />` to `active="true"`
for the camera object only (the microphone object has its own, separately
disabled, `<alerts>` node and is not touched). `<alertevents><entries />
</alertevents>` is empty, so turning Alerts on does not trigger any
notification/action side effects (nothing is configured to run).

.WHY DIRECT FILE EDIT (not the Playwright/Web-UI route apply-base-config.mjs
uses for config.xml)
config.xml settings get silently reverted by Agent DVR's own in-memory state
on the next flush (PLAN_CAMERA.md section 2.9, confirmed by three A/B
tests) -- that ONLY applies to config.xml. objects.xml's camera-level
settings (the <detector> node's recordondetect/type) were separately
confirmed to survive direct file edits across four independent service
restarts. This script extends that same, already-validated mechanism to
the sibling <alerts> node in the same file -- but per that same finding
("改完必须重启验证保持，不要假定"), persistence is verified again below by
tests/verify-base-config.mjs --objects-xml after a real service restart,
not assumed.

.PARAMETER ObjectsXmlPath
Path to the live objects.xml. Defaults to the real path on `.11`.
#>
param(
  [string]$ObjectsXmlPath = "D:\cctv\AgentDVR\Media\XML\objects.xml"
)

$ErrorActionPreference = "Stop"

# Self-closing form (` />`) is what distinguishes the CAMERA's <alerts> node
# from the MICROPHONE object's own, textually-identical-except-for-that
# <alerts minimuminterval="60" active="false" mode="detected"> node, which
# has an <executefile /> child and is therefore NOT self-closing. Refusing
# to proceed unless there is exactly one match guards against silently
# patching the wrong object, or a schema change since this was written.
$disabledPattern = '<alerts minimuminterval="60" active="false" mode="detected" />'
$enabledReplacement = '<alerts minimuminterval="60" active="true" mode="detected" />'

$content = [System.IO.File]::ReadAllText($ObjectsXmlPath)
$matchCount = ([regex]::Matches($content, [regex]::Escape($disabledPattern))).Count
if ($matchCount -ne 1) {
  Write-Error "Expected exactly 1 occurrence of the camera's disabled <alerts> node, found $matchCount. Refusing to edit -- objects.xml's shape may not match what this script assumes."
  exit 1
}

$backupPath = "$ObjectsXmlPath.bak-enable-camera-alerts-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
Copy-Item -Path $ObjectsXmlPath -Destination $backupPath -Force
Write-Output "Backed up objects.xml to $backupPath"

$newContent = $content.Replace($disabledPattern, $enabledReplacement)
# File declares `encoding="utf-16"`; System.Text.Encoding.Unicode is UTF-16LE
# and File.WriteAllText(path, text, encoding) emits that encoding's BOM,
# matching the original file's own encoding declaration.
[System.IO.File]::WriteAllText($ObjectsXmlPath, $newContent, [System.Text.Encoding]::Unicode)
Write-Output "Enabled Alerts (active=true) on the camera object (oid=2) in $ObjectsXmlPath"
