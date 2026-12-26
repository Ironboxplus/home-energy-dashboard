# host-supervisor - one supervisor restarts every resident process on `.11`

`supervise-process.ps1` is the only thing that restarts a resident program on `.11`. Task Scheduler
starts it once (at boot, or at logon for the two Interactive tasks) and does nothing else.
Plan and evidence: `docs/plans/PLAN_HOST_SUPERVISION.md`.

## Why this shape

Before 2026-10-21 `.11` had three different ways to keep a process alive:

| Mechanism | Where | Verdict |
|---|---|---|
| Task Scheduler `RestartCount` / `RestartInterval` | narrator, YOLO marker (999 x 1 min), Jellyfin (3 x 2 min) | **does not work** |
| a hand-placed `supervise-*.ps1` loop | go2rtc, frpc (only on `.11`, two near-identical copies, not in the repo) | works |
| Windows service recovery actions | Agent DVR | only the first failure restarted |

Task Scheduler's "if the task fails, restart" fires only when the task fails to **start**. An action
whose process starts fine and later exits non-zero is just a finished task. Proof: `CameraVlmLive`'s
python crashed on 10-11 and 10-21 (`LastTaskResult=1`), the task sat in `Ready` with
`RestartCount 999` until someone ran `Start-ScheduledTask`; on 10-11 the crash Traceback was also
lost because `narrator.err.log` was truncated on every start.

So the restart loop belongs in a script, and one generic script in the repo replaces the
per-service copies.

## What `supervise-process.ps1` guarantees

- Restarts the program whenever it exits, whatever the exit code, logging the code and run time to
  `supervisor-<yyyyMMdd-HHmmss>.log` in `-LogDir`.
- Back-off: first restart after `-InitialDelaySeconds` (5); each consecutive run shorter than
  `-FastFailSeconds` (60) doubles the next delay up to `-MaxDelaySeconds` (300); a run of at least
  `-StableSeconds` (600) resets it; a run in between keeps it.
- Before each launch, reclaims leftover processes of the same program: image name equals the exe's
  leaf name **and** command line contains `-ReclaimMatch` (default: the exe's directory). Pass the
  script path for interpreters (`python.exe`), because their directory says nothing about the
  program. It never touches itself or its ancestors.
- `-PreStartScript` is dot-sourced before every launch (go2rtc rebuilds its credential environment
  there: `deploy/camera-go2rtc/go2rtc-prestart.ps1`).
- Child stdout/stderr go to a new file per launch (`<base>-<time><ext>`), so the previous run's crash
  output survives the restart. Per-launch logs and old supervisor logs older than
  `-LogRetentionDays` (14) are deleted; the newest of each kind is always kept. One unusually
  chatty process still grows its current file until it restarts - that is the same as before.
- Orphans: the supervisor puts itself into a Job Object with `KILL_ON_JOB_CLOSE` (implemented, tested
  with a killed supervisor and a grandchild). Stopping the task, `Stop-Process` on the supervisor or
  a supervisor crash ends the whole tree. If `CreateJobObject` ever fails the supervisor logs a
  `WARNING no job object` line in its first log line; then stopping the task would leave the child
  running and it must be ended by hand (`Get-CimInstance Win32_Process`, filter by name **and** command
  line).

## Installing a task

Run `install-supervised-task.ps1` on `.11` (administrator). Per-service wrappers hold the service's
own arguments:

| Task | Installer | Trigger | Principal |
|---|---|---|---|
| `CameraVlmLive` | `deploy/camera-vlm/install-live-task.ps1` | boot +3 min | S4U `cyk` |
| `CameraYoloMarker` | `deploy/camera-yolo/install-yolo-task.ps1` | boot +4 min | S4U `cyk` |
| `OperaJellyfinRuntime` | `deploy/opera-jellyfin/install-jellyfin.ps1` | boot +1 min | S4U `cyk` |
| `CameraFrpcRuntime` | `deploy/camera-frpc/install-frpc-task.ps1` | logon | Interactive `cyk` |
| `Go2rtcCameraRuntime` | `deploy/camera-go2rtc/install-go2rtc-task.ps1` | logon | Interactive `cyk` |

The principal is **not** defaulted and must stay what the task already has. go2rtc and frpc are
Interactive for a reason (`deploy/camera-go2rtc/README.md`): a Win32-OpenSSH-launched child dies with
its SSH job object, and these two have always lived in the interactive logon session.

Files on `.11`: `D:\tools\host-supervisor\{supervise-process.ps1,install-supervised-task.ps1}`.
Any `.ps1` that may one day contain non-ASCII text needs a UTF-8 BOM (Windows PowerShell 5.1).

## Adding a new resident process

1. Put its install script next to the program and have it call
   `install-supervised-task.ps1 -TaskName ... -Exe ... -Arguments a,b,c -LogDir ... [-StderrLog x.err.log]
   -ReclaimMatch <script or dir> -Trigger Boot|Logon -DelayMinutes N -RunAsUser u -LogonType S4U|Interactive`.
2. Pass each argument as its own array element; do not pre-quote. A value containing a double quote
   is refused (it would break the task's command line).
3. Do not set a Task Scheduler restart policy and do not write another `while ($true)` loop.
4. Test the restart: end the **child** (name + command line filter, never only a command-line
   substring, which also matches your own ssh shell) and watch the supervisor log.

## Stopping and restarting a supervised program

`Stop-ScheduledTask -TaskName X` ends the supervisor and, through the job object, the program. To
bounce only the program, end the child process; the supervisor restarts it after the back-off.
`Start-ScheduledTask` starts a stopped task (`MultipleInstances IgnoreNew` makes a second start while
running a no-op).

## Tests

```
C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -ExecutionPolicy Bypass -File tests\supervise-process.test.ps1
```

Real processes, no mocks, about 45 s: restart + exit code, back-off growth and cap, reset after a
stable run, child and grandchild die with the supervisor, reclaim by path only, per-launch stderr and
retention, pre-start script, argument quoting. Back-off is tuned through parameters, not timeouts.

## Rollback

Per task: `Unregister-ScheduledTask`, then `Register-ScheduledTask -Xml` from the backup
`D:\tools\host-supervisor\backup-20261021\<TaskName>.xml`. Put the retired scripts back
(`supervise-go2rtc.ps1.retired-20261021`, `supervise-frpc.ps1.retired-20261021` to their old names) and
the old `run-live-narrator.ps1` / `run-yolo-marker.ps1` (also in the backup folder). Agent DVR: restore
the failure actions recorded in `deploy/agent-dvr-config/README.md`.

## Things learned deploying it (2026-10-22)

- **No `-WindowStyle Hidden` on the task's powershell.exe.** An S4U task started with it intermittently
  produced a powershell.exe stuck at 1 thread / 0 CPU / no modules that exited `-1` after exactly 30 s
  without running a line (4 of 6 tries, including a one-line `Set-Content`; the same command without the
  switch worked every time). S4U runs in session 0, where no window shows anyway.
- **Task Scheduler's Stop did not end the old `run-*.ps1` children.** Stopping `CameraYoloMarker`,
  `CameraVlmLive`, `Go2rtcCameraRuntime` and `CameraFrpcRuntime` in their old form left python / go2rtc /
  frpc running as orphans (the supervisor's reclaim step killed them on the next start). With the job object,
  `Stop-ScheduledTask` ends the supervisor and the program together; this was observed on the real tasks.
- The two venv-based programs start twice: the YOLO venv `python.exe` is a launcher that spawns the base
  `python.exe`. Match on the script path (`-ReclaimMatch`) and kill by name plus command line, and expect two
  PIDs.
- The installer sets `AllowStartIfOnBatteries` / `DontStopIfGoingOnBatteries`; the three S4U tasks used to have
  Task Scheduler's defaults (stop on battery), which a UPS can trigger.
