# Pure decision helpers, dot-sourced by run-narrative-batch.ps1 and by
# tests/run-narrative-batch.test.ps1 -- kept dependency-free (no file/network
# I/O) so they can be tested in isolation, the same reasoning behind
# apps/dashboard/src/domain/camera/daily-narrative-status.ts, which this
# function mirrors. The two are necessarily separate files (PowerShell vs
# TypeScript, different machines) but must never disagree about the rule.
#
# 2026-09-08 correction (team-lead / cam-detect finding): this function used
# to treat zero recorded segments for the day as the one and only fault
# signal. That is wrong in both directions once "Record on Detect" and
# "Alerts" are understood as two INDEPENDENT Agent DVR switches --
# ContainsAlert (AlertEventCount below) is set by Alerts, not by
# Record-on-Detect, and Alerts was found OFF on this camera (now turned on,
# cam-detect commit e5ecf37):
#   - detector healthy + a genuinely quiet day -> record-on-detect correctly
#     writes zero files -> the old logic reported a FALSE fault every quiet
#     day.
#   - detector actually broken + some unrelated recording exists (a manual
#     test clip) -> HasAnyRecording=true, AlertEventCount=0 -> the old logic
#     reported "no activity today", the most dangerous wrong answer this
#     function exists to prevent (a real fault presented as all-quiet).
#
# The fix: -Liveness is a SEPARATE, required, live-read precondition (armed
# + detectorActive + alertsActive, from deploy/agent-dvr-config/check-
# detector-liveness.mjs's getObject/getStatus snapshot) -- not a third
# boolean folded into the two recording-evidence parameters. It is
# authoritative and checked first: an unhealthy pipeline is a fault no
# matter what the recording count says. Once liveness is confirmed healthy,
# HasAnyRecording is no longer independently fault-triggering (a healthy
# detector correctly produces zero files on a quiet day) -- only
# AlertEventCount decides hasActivity from there.
#
# $Liveness's shape (a hashtable/pscustomobject) is deliberately limited to
# armed/detectorActive/alertsActive plus a reachable flag -- it must NOT
# include momentary fields like `detected`/`alerted`. cam-detect observed
# two unexplained `alerted:true` blips that self-cleared within a minute
# with no matching `detected:true`; because this shape has no slot for
# those fields, a transient live blip cannot reach this function and flip a
# whole day to "has activity" (see tests/run-narrative-batch.test.ps1's
# pinned test for this).
#
# $Liveness has no default that means "assume healthy": the old two-
# parameter call shape (no -Liveness at all) throws immediately rather than
# silently keeping the exact bug this parameter exists to close. This is a
# deliberate breaking change for any caller that has not been updated to
# pass real liveness data yet -- see JOURNAL.md 2026-09-08.
#
# 2026-09-08 correction #2 (same day, team-lead's ruling after cam-detect's
# follow-up investigation): once liveness passes, AlertEventCount was STILL
# the wrong signal for "did anything happen today". Agent DVR's Alerts
# feature has its own `Reset Mode: Interval` / `Interval: 60`
# (objects.xml's minimuminterval="60"): after one alert fires, no new alert
# can fire for 60 seconds, regardless of new motion. Real evidence
# (2026-09-08, six real recordings, every one comfortably above the
# detector's TriggerLevel): two visits 25s apart landed one tagged, one
# untagged, and the UNTAGGED one had the HIGHER MaxAlarm score of the two --
# proof this is a cooldown artifact, not a sensitivity gap. A whole day of
# real activity can land entirely inside overlapping 60s cooldown windows
# and show zero alerts.
#
# The corrected signal is recording-segment-based: in Record-on-Detect mode
# a segment is recorded as an UNCONDITIONAL, unthrottled consequence of
# detected motion (no equivalent cooldown on recording itself), so "at
# least one recording segment existed" is the reliable "something happened"
# signal -- PROVIDED it is long enough to rule out the two known short
# manual-test artifacts (6s and 3s) rather than a real detector-triggered
# clip (real qualifying clips observed so far: 15s-30s). AlertEventCount is
# NOT deleted -- it stays meaningful for choosing which segments get
# narrated by the VLM (run-narrative-batch.ps1's own concern), just not for
# this fault/activity decision.
#
# INVARIANT this still depends on: recording on the real camera object must
# be detection-triggered (recordondetect="true" in Agent DVR's objects.xml,
# and Recording Mode = Detect(0), NOT Manual(2) -- cam-detect additionally
# found the real camera's Recording Mode had been Manual, an overriding
# gate above the detector that made recording never happen regardless of
# detectorActive; corrected, but a future regression of THIS specific
# setting would look identical to "detector never fires" from here) -- not
# enforced by this function itself, and pinned as a live check in
# deploy/agent-dvr-config/tests/verify-base-config.mjs's --objects-xml flag
# (mirrors the same note on apps/dashboard/src/domain/camera/daily-
# narrative-status.ts).

function Get-DailyNarrativeDecision {
  param(
    [Parameter(Mandatory = $true)][bool]$HasAnyRecording,
    [Parameter(Mandatory = $true)][int]$AlertEventCount,
    [Parameter(Mandatory = $false)]$Liveness = $null,
    # THIS, not HasAnyRecording/AlertEventCount, decides hasActivity below.
    # No default: an omitted value is as unsafe as an omitted -Liveness (it
    # would silently behave like "zero qualifying recordings" -> always
    # "no activity"), so it throws just like -Liveness does when missing.
    [Parameter(Mandatory = $false)]$QualifyingRecordingCount = $null
  )
  if ($null -eq $Liveness) {
    throw "Get-DailyNarrativeDecision now requires -Liveness (a hashtable/pscustomobject with .reachable, and when reachable=`$true also .armed/.detectorActive/.alertsActive) -- Agent DVR's Alerts pipeline can fail independently of recording counts, so recording evidence alone is no longer a safe basis for this decision. See this file's header comment and JOURNAL.md 2026-09-08."
  }
  if ($null -eq $QualifyingRecordingCount) {
    throw "Get-DailyNarrativeDecision now requires -QualifyingRecordingCount (see Get-QualifyingRecordingCount below) -- AlertEventCount alone under-reports real activity due to Agent DVR's own 60s alert cooldown. See this file's header comment and JOURNAL.md 2026-09-08."
  }
  if ($Liveness.reachable -eq $false) {
    return [pscustomobject]@{
      status  = "fault"
      summary = "无法连接摄像头检测服务，疑似服务离线。"
    }
  }
  $unhealthyFlags = @()
  if (-not $Liveness.armed) { $unhealthyFlags += "armed=false" }
  if (-not $Liveness.detectorActive) { $unhealthyFlags += "detectorActive=false" }
  if (-not $Liveness.alertsActive) { $unhealthyFlags += "alertsActive=false" }
  if ($unhealthyFlags.Count -gt 0) {
    return [pscustomobject]@{
      status  = "fault"
      summary = "检测服务在线但未在正常工作（$($unhealthyFlags -join '、')），疑似侦测链路中断。"
    }
  }
  # Liveness is confirmed healthy: QualifyingRecordingCount alone decides
  # hasActivity from here. Zero is a genuine quiet day; a positive count is
  # real activity regardless of how many (if any) of those segments got an
  # alert tag -- see this file's "correction #2" header comment.
  if ($QualifyingRecordingCount -gt 0) {
    return [pscustomobject]@{ status = "reported"; hasActivity = $true }
  }
  # Date-neutral wording, same reason as the active-day template in
  # run-narrative-batch.ps1: the timeline shows this sentence under its own
  # date heading, so "今天" is wrong on every row except one.
  return [pscustomobject]@{ status = "reported"; hasActivity = $false; summary = "这一天没有活动。" }
}

# Real Agent DVR's `DurationSeconds` is stored as a truncated integer
# (PLAN_CAMERA.md §2.3: a real 3.7s clip is stored as `3`), and stage 2's
# own interval queries already carry a documented ±1s boundary tolerance
# for the same reason. The real shortest qualifying (detector-triggered)
# clip observed on 2026-09-08 was 15s against a configured
# `minrecordtime=15` -- exactly on the line. A real ~14.6s event that
# truncates to 14 would be wrongly excluded by a bare `>= minrecordtime`
# comparison, so the threshold subtracts one full second of margin. This
# still cleanly excludes the two known non-detector manual-test artifacts
# (6s and 3s) with room to spare.
#
# $MinRecordTimeSeconds must come from the real, live objects.xml
# (`minrecordtime` attribute) -- there is deliberately no default here (an
# omitted value throws). If that value were ever changed on the real
# camera (e.g. 15 -> 60), a hardcoded threshold would silently stop
# matching reality; the caller reading objects.xml is expected to fail
# loudly if it cannot determine the real value, not fall back to guessing.
function Get-QualifyingRecordingCount {
  param(
    [Parameter(Mandatory = $true)][AllowEmptyCollection()][int[]]$SegmentDurationsSeconds,
    [Parameter(Mandatory = $true)][int]$MinRecordTimeSeconds
  )
  $threshold = $MinRecordTimeSeconds - 1
  return @($SegmentDurationsSeconds | Where-Object { $_ -ge $threshold }).Count
}

# PLAN_CAMERA.md §5.3: VLM and NVENC transcode must never be resident at
# once (the 4.2 GiB free-VRAM budget cannot hold both). This is the same
# evidence source the go2rtc direct-passthrough-priority acceptance test
# already uses -- an ffmpeg process whose own command line names an NVENC
# encoder is the one thing on this box that opens an encoding session; no
# new infrastructure is needed to detect it. `camd` (now retired, see git
# history) was the same class of process while it existed, and this check
# would have picked it up for free with no change, since it also matches on
# command-line content, not on a specific process name -- though in practice
# neither camd nor go2rtc's own in-process nvenc producer that replaced it
# ever spawns a separate `ffmpeg.exe`, so this specific check only ever
# catches the ffmpeg subprocess path, not either of those.
function Test-EncodingSessionActive {
  $processes = Get-CimInstance Win32_Process -Filter "Name = 'ffmpeg.exe'" -ErrorAction SilentlyContinue
  foreach ($process in $processes) {
    if ($process.CommandLine -match 'h264_nvenc|hevc_nvenc') { return $true }
  }
  return $false
}

# Test-EncodingSessionActive above only ever sees ffmpeg's own NVENC
# sessions, by command line. It cannot see the PeachObj backend
# (127.0.0.1:8000 uvicorn + frpc.exe + supervise-runtime.ps1) that
# permanently co-resides on this same GPU -- and per this project's own
# hard rule, PeachObj must never be stopped, restarted, reconfigured, or
# have its port occupied, which rules out any check that touches it
# directly (probing its port, inspecting its process tree by name, etc.).
# Hardcoding its process identity here would also silently miss the
# now-retired `camd`, go2rtc's own in-process nvenc producer that replaced
# it, or any other future GPU consumer this gate has never heard of. So
# instead of asking "who is using the GPU", ask the driver the
# question that actually matters: is there enough free VRAM right now to
# safely load the model. The VLM's own weights are ~2.95 GiB (2497 MiB
# Q4_K_M text + 454 MiB Q8_0 mmproj, see README's Model section) before any
# KV-cache/activation overhead; the default floor below adds roughly 600
# MiB of headroom above that for inference-time overhead and driver-level
# fragmentation, not a number pulled from thin air.
#
# Fails closed: if nvidia-smi itself is unavailable or errors, this returns
# $false (not enough headroom / unproven-safe) rather than assuming the GPU
# is free -- consistent with this project's rule against presenting an
# unmeasured value as a real one.
function Test-GpuMemoryHeadroomSufficient {
  param([int]$MinFreeMiB = 3584)
  try {
    $raw = & nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits 2>$null
  } catch {
    return $false
  }
  if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($raw)) { return $false }
  $firstLine = @($raw -split "`r?`n")[0].Trim()
  $freeMiB = 0
  if (-not [int]::TryParse($firstLine, [ref]$freeMiB)) { return $false }
  return $freeMiB -ge $MinFreeMiB
}
