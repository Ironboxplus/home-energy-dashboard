# Live-narrator real-machine smoke test

Run by the main session on `.11`, after user confirmation, per
PLAN_LIVE_NARRATION.md §4.2. Nothing here should be run by an agent without
that confirmation, and none of it is exercised by the local (this-machine)
test suite -- it needs the real GPU, the real llama-server build, and the
real fileDB.

## 0. Before starting

- [ ] Confirm `deployment-manifest.json` was regenerated (`generate-deployment-manifest.ps1`)
      from the exact commit being deployed, and uploaded to `.11` alongside
      every file it lists (including the new `live_narrator.py`,
      `summarize-day-live.py`, `install-live-task.ps1`,
      `lib\live-mode.ps1`; `run-live-narrator.ps1` no longer exists, the host supervisor runs python directly).
- [ ] Confirm `C:\tools\camera-vlm\ingest-token.txt` already exists on `.11`
      (it does, from the nightly batch's own install) and is readable by
      the same `cyk` account this task will run as.
- [ ] Confirm ports 8734 (nightly) and 8735 (manual testing) are NOT what
      this task will bind -- it must use 8736.

## 1. Install

- [ ] `powershell -NoProfile -ExecutionPolicy Bypass -File install-live-task.ps1 -RunAsUser "cyk" -DashboardBaseUrl "https://home.example.com"`
- [ ] Verify the task exists: `Get-ScheduledTask -TaskName CameraVlmLive`
- [ ] Verify its `-Since` argument (visible via `(Get-ScheduledTask -TaskName CameraVlmLive).Actions.Arguments`)
      is today's Shanghai midnight, not some other day.
- [ ] Start it: `Start-ScheduledTask -TaskName CameraVlmLive`

## 2. First-minute health

- [ ] `Get-ScheduledTask -TaskName CameraVlmLive | Get-ScheduledTaskInfo` shows `LastTaskResult` not yet an error (it will still say "running").
- [ ] `D:\tools\camera-vlm\live\llama-server.err.log` shows the server reach "listening" within the 300s startup timeout (§0.1's cold-load measurement was 111s).
- [ ] `D:\tools\camera-vlm\live\narrator.err-<launch time>.log (one file per launch)` has no Python traceback.
- [ ] `curl http://127.0.0.1:8736/health` (from `.11` itself) returns 200.

## 3. Backfill

- [ ] Confirm today's recordings so far (before this install) get described:
      query `C:\tools\camera-vlm\segment-queue.db3` read-only (`mode=ro`):
      `SELECT count(*) FROM tasks WHERE status='done' AND event_start >= '<today>'`.

## 4. One real new segment, end to end

- [ ] Walk in front of the camera to trigger a new recording.
- [ ] Note the segment's real duration (from the dashboard's own event log,
      or `fileDB.db3` once it closes).
- [ ] Within **2.7× that duration + 30s** of the recording closing, confirm
      the dashboard's camera timeline (today, live) shows a described
      visit covering it -- either the description appears directly, or a
      `describing`/`queued` state appears first and then resolves.
- [ ] Confirm the visit's thumbnail loads.

## 5. One-hour resource watch

- [ ] Sample `available physical memory` (Task Manager or
      `Get-CimInstance Win32_OperatingSystem | Select FreePhysicalMemory`)
      and GPU free VRAM (`nvidia-smi --query-gpu=memory.free`) every ~10
      minutes for an hour. Confirm neither trends downward across requests
      (no leak) -- compare the first and last samples, not just adjacent
      ones.
- [ ] Confirm `D:\tools\camera-vlm\live\state.json` does not exist (it is
      retired; an old one is renamed `state.json.migrated-*` or
      `.unreadable-*` at startup) and that the queue database's `outbox`
      table is empty while the dashboard is reachable.

## 6. Encoding-pause behaviour

- [ ] Start a live view (NVENC transcode) of the camera from the app.
- [ ] Confirm `D:\tools\camera-vlm\live\narrator.err-<launch time>.log (one file per launch)` (or the
      dashboard's live-status, if surfaced) shows description paused
      (`paused: "encoding"`) while the live view is open.
- [ ] Stop the live view and confirm description resumes within one poll
      cycle (~20s).

## 7. Nightly batch's live-mode branch

- [ ] Confirm `D:\tools\camera-vlm\live\visits-<today>.json` exists once
      today has visits.
- [ ] Either wait for the 03:00 trigger or run
      `run-narrative-batch.ps1 -LiveVisitsDir "D:\tools\camera-vlm\live" -LivePort 8736 -DashboardBaseUrl ... -IngestTokenFile ...`
      by hand for a date that already has a live journal.
- [ ] Confirm the log shows `live mode: reading ... instead of running narrate_visits.py`
      and does NOT show the nightly llama-server (8734) starting.
- [ ] Confirm `GET /api/v1/camera/narrative/daily?date=<that date>` returns
      a `reported` row with a real sentence (not just the counted template),
      when the live server was healthy at 03:00.
- [ ] Confirm a date with NO live journal (e.g. before this was installed)
      still runs the original path end to end, unaffected.

## Rollback

- [ ] `powershell -NoProfile -ExecutionPolicy Bypass -File install-live-task.ps1 -Uninstall`
- [ ] Confirm `CameraVlmNarrativeBatch` (the nightly task) is untouched and
      still runs its original path once no live journal exists for a date.
