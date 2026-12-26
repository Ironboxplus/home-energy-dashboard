# camera-vlm — narrative pipeline (PLAN_CAMERA.md §5, 交付物 B)

当前实时服务使用 Qwen3.5-4B 和最新优先持久化队列，见 [队列运行规则与部署验收](QUEUE_OPERATIONS.md)。以下保留原夜间批任务的说明；实时任务由 `deploy/host-supervisor/supervise-process.ps1` 直接拉起 `live_narrator.py`（`run-live-narrator.ps1` 已于 2026-10-21 删除；安装见 `install-live-task.ps1`，崩溃现场在 `live
arrator.err-<启动时间>.log`，每次启动一个文件）。

A nightly batch job on `.11` that describes, in one sentence per event plus
one sentence per day, what the camera saw — without sending any frame off
the LAN and without ever presenting a broken pipeline as a quiet day
(§5.7's "把故障说成平安是这个功能最危险的失效模式").

## Pieces

| Piece | Lives on | What it does |
|---|---|---|
| `query_events.py` | `.11` | Reads `fileDB.db3` (real Agent DVR recording index) for one object/day, decodes `.NET` ticks, prints JSON. Python port of `apps/dashboard/src/server/db/repositories/agent-dvr-recording-repository.ts`'s ticks math — the one place allowed to read `Filename`, since it needs the real path on disk (see the module docstring). |
| `narrate_visits.py` | `.11` | Groups the day's segments into **visits** (gap ≤ 5min AND span ≤ 20min, both measured — see `PLAN_CAM_VISIT.md` §2.1.1), samples up to 4 frames evenly across each one, and asks for **one sentence per visit** in a single multi-image request. Replaced the per-segment loop that used to live inline in `run-narrative-batch.ps1`, and with it `extract-keyframes.ps1` (retired 2026-09-12 — nothing called it any more, and a second frame-extraction implementation next to this one is a duplicate, not a spare). |
| `lib/daily-decision.ps1` | `.11` | Pure functions: `Get-DailyNarrativeDecision` (live `-Liveness` precondition is authoritative and required; only once it's healthy do alert counts decide `hasActivity` — see "Live pipeline liveness check" below) and `Test-EncodingSessionActive` (NVENC mutual-exclusion gate). Mirrors `apps/dashboard/src/domain/camera/daily-narrative-status.ts` — two files because PowerShell and TypeScript run on different machines, but the rule must never disagree between them. |
| `lib/thumbnail-filename.ps1` | `.11` | Pure filename computation for the one evidence frame kept per event. |
| `lib/deployment-integrity.ps1` | `.11` | `Test-DeploymentManifest` — the deployment-drift self-check, see below. |
| `generate-deployment-manifest.ps1` | local (git checkout), never `.11` | Hashes the tracked dependency files from the git-tracked source and writes `deployment-manifest.json`; re-run and re-upload every time a tracked file changes. |
| `deployment-manifest.json` | `.11` | Filename → SHA256 snapshot of the last known-good deployment; read by `Test-DeploymentManifest` at batch startup. |
| `run-narrative-batch.ps1` | `.11` | Orchestrator: deployment-drift self-check → gate check → `query_events.py` → starts one `llama-server.exe` for the whole batch (only if there's ≥1 alert-tagged event) → per event, extract a scaled frame, persist it, POST the frame to the server's `/v1/chat/completions`, POST the sentence → stops the server (`finally`, process-table re-checked) → live liveness read (`Get-PipelineLiveness`, native PowerShell, same two authenticated Agent DVR endpoints as `check-detector-liveness.mjs`) → daily rollup → POST. |
| `apps/dashboard/migrations/0010_camera_narrative.sql` | `.88` (dashboard) | `camera_event_narrative`, `camera_daily_narrative` tables. |
| `POST/GET /api/v1/camera/narrative/{events,daily}` | `.88` (dashboard) | Bearer-token-authenticated ingest + public read, `apps/dashboard/src/app/api/v1/camera/narrative/**`. |

## Model (PLAN_CAMERA.md §5.5)

**Qwen3-VL-4B-Instruct, `Q4_K_M` text (2497 MB) + `Q8_0` mmproj (454 MB) = 2.95 GB.**
Fits the GTX 1060 6GB's ~4.2 GiB free budget with ~1.5 GiB headroom, verified
against the real HF blob API (not model-card estimates). Runtime: llama.cpp's
`libmtmd`, build `b10842` (CUDA 12.4) — confirmed for real to recognize the
Qwen3-VL architecture and produce plausible Chinese output on this exact GPU;
this had been an open question in the pre-deployment feasibility analysis (since removed) before this deployment
closed it. First verified via `llama-mtmd-cli.exe`; `run-narrative-batch.ps1`
now drives the same `libmtmd` multimodal support through `llama-server.exe`
instead (one process for the whole batch, see below), since the CLI reloads
the full model from scratch on every invocation.

**Originally measured: ~91s per image for the vision-encoder pass alone** on
this Pascal (cc 6.1) card, feeding the model the *source* 2560x1440 frame
unscaled. **Root-caused 2026-09-08: this was overwhelmingly a resolution
problem, not a Pascal fp16 problem.** Qwen3-VL tokenizes roughly one visual
token per 28x28px, so 2560x1440 is ~4700 visual tokens versus ~576 at 896
wide. Real timed A/B on this machine, one real frame, three widths run
through `llama-mtmd-cli.exe`: full 2560x1440 = 47.9s, 896-wide = 7.5s,
560-wide = 6.9s — the curve is flat by 896 wide; the remaining ~7s is model
load + text generation, not vision encoding. **Lesson for next time**: the
fp16-Pascal risk flagged in the feasibility analysis (since removed) was real but was not the
dominant cost here — it would have been easy to accept "Pascal is just slow
at this" without ever checking what resolution was actually being fed in.
Diagnose input size before blaming the hardware.

Two changes landed to fix this, both real, both timed on this machine (not
estimated):

1. **`extract-keyframes.ps1` now downscales.** New `-ScaleWidth` parameter
   (default 896, aspect-ratio preserved), applied *after* the existing
   `select=eq(pict_type,I)` filter in the same `-vf` chain. 0 disables
   scaling and reproduces the old native-resolution behavior exactly (kept
   as a regression case in the test).
2. **One `llama-server.exe` per batch run, not one `llama-mtmd-cli.exe` per
   event.** Every event used to pay the full ~2.95 GiB model-load cost from
   scratch. `run-narrative-batch.ps1` now starts `llama-server.exe` once
   (only if there's at least one alert-tagged event to narrate — a quiet day
   still never touches the GPU), polls `/health` until ready, sends each
   event's frame as a multimodal `/v1/chat/completions` request, and stops
   the server in a `finally` block that also re-checks the process table
   afterward — `Stop-Process` succeeding is not treated as proof by itself.

**Real measured results (2026-09-08, `.11`, real GPU, real model, no mocks):**

| Stage | Before | After |
|---|---|---|
| Model load | paid every event (~part of the ~91s or ~7.5s number) | 5.2–6.1s once per batch |
| Per-event inference (896-wide frame) | n/a (bundled with reload) | 1.2–2.9s |
| 1 event, full-res, CLI (original) | ~47.9s | — |
| 1 event, 896-wide, CLI (scaling only, no server) | ~7.5s | — |
| 2 events, 896-wide, one shared server (both fixes) | — | 14.5s total (extraction 1.7s+1.6s, one 5.2s load, inference 2.7s+2.5s), confirmed via `Get-Process`/`nvidia-smi` that the server process and its ~2.95 GiB are gone afterward |
| Quiet day (0 alert events), full orchestrator | 2.5s | 2.5s (unchanged — llama-server is never started; verified via `nvidia-smi` free memory and `Get-Process llama-server` both showing no change) |

**Now exercised for real, closing the gap this section used to describe.**
Earlier in the day, `fileDB.db3` had zero `ContainsAlert`/`ContainsAIAlert`
rows for this camera object at all — a data gap since resolved (cam-detect
found the real camera's Recording Mode was Manual(2), an overriding gate
above the detector; fixed to Detect(0), see the "honest caveat" section
below). What *was* verified for real before that fix, with the actual
production code paths (not a re-implementation): (a) `extract-keyframes.ps1`'s
new `-ScaleWidth` end to end via `tests/extract-keyframes.test.ps1` against a
real recording, ffprobe-decoded to confirm the output is genuinely 896x504
pixels — not merely a JSON field saying so; (b) the exact `llama-server`
start/health-poll/request/stop/verify sequence embedded in
`run-narrative-batch.ps1`, run standalone against two different real
(non-alert) recordings already on disk, chained through the real
`extract-keyframes.ps1` output; (c) a full real production run of
`run-narrative-batch.ps1` against a real quiet day, proving no regression
and confirming the GPU is never touched when there is nothing to narrate.

**Since then, with real recordings and real alert-tagged events now
existing**: a full real run of `run-narrative-batch.ps1` against 2026-09-08
(10 real recordings, 8 alert-tagged) completed with
`{"deferred":false,"status":"reported","eventsNarrated":8}` — `query_events.py`'s
real output reaching the already-verified extraction/server/ingest code path
end to end, for real, no mocks. (Getting to this point also surfaced and
fixed a real, unrelated PowerShell parsing bug — see "Windows PowerShell 5.1
gotchas" below, the `ConvertFrom-Json` array-collection entry.) Per this
project's own privacy rule, no scene/person description from these frames is
recorded here or anywhere in this repo — only that real narration was
produced and ingested successfully.

**896-wide person-recognition, validated 2026-09-08 with real person frames.**
The caveat that used to sit here ("do not treat 896 as quality-validated")
is resolved: earlier there was no real event frame with a person in it to
test against (motion detection had not yet fired for real — see the
Recording-Mode fix elsewhere in this file); once real alert-tagged
recordings existed, this was run for real rather than left open.

*Method*: 2 real events from 2026-09-08's real recordings, each with 1
keyframe extracted at 3 widths (full/native 2560×1440, 896, 1280 — the same
`extract-keyframes.ps1 -ScaleWidth`), sent individually to the same real
Qwen3-VL-4B model already running this pipeline, asked a single binary
question per frame ("does this image contain a visible human person? yes or
no") rather than a free-form description — chosen specifically so the
model's own output carries nothing that would need redacting, consistent
with this project's rule against recording scene/person content anywhere in
this repo. The one frame extracted per (event, width) combination was
deleted immediately after the comparison ran; no image, scene description,
or person description from either event is recorded anywhere below or
elsewhere in this repo.

*Result*: **896-wide's answer matched the full-resolution answer in both
real events tested (2/2)** — same yes/no verdict at all three widths within
each event, no case where a lower width changed the answer. Real inference
timing for the same two frames also confirmed the resolution/speed tradeoff
this default is based on still holds with real content, not just the
resolution-only frame used for the original A/B: full ≈22.8s, 896 ≈1.6s,
1280 ≈3.2s per frame (1280 costs roughly double 896 for no observed
recognition benefit in this sample).

**Honest limits of this result, not glossed over**: N=2 events and a binary
yes/no question is a real but narrow test — it validates "does downscaling
to 896 flip the model's person/no-person call", not full descriptive
fidelity (pose, count, distance, clothing, etc.), and a sample of 2 cannot
rule out a rarer failure mode a larger sample might catch. It is real
evidence with real content, not a promise that 896 is right for every
future scene this camera will ever record — a case where the model's answer
*does* flip between full and 896 has not been observed yet, not proven
impossible.

## Deployment layout on `.11`

```
D:\tools\camera-vlm\                  (D: is exFAT -- code and model weights only, nothing secret)
  llama.cpp\bin\llama-server.exe     (used by run-narrative-batch.ps1; +cudart DLLs, same release)
  llama.cpp\bin\llama-mtmd-cli.exe   (same release; no longer called by the batch script, kept for manual/ad-hoc use)
  models\Qwen3VL-4B-Instruct-Q4_K_M.gguf
  models\mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf
  workdir\                            scratch: per-event frame extraction (deleted after each event), narrative-batch.log (kept), llama-server.{out,err}.log (overwritten each run)
  thumbnails\                         durable: the one evidence frame persisted per narrated event

C:\tools\camera-vlm\                  (C: is NTFS -- the two secrets live here, ACL-restricted, see below)
  agentdvr-credentials.json
  ingest-token.txt
```

`workdir\narrative-batch.log` is the batch job's own running log —
append-only, never truncated by this script. Rotate/prune it manually if it
grows large; no automatic rotation exists yet.

**Why the two secrets are on a different drive than everything else, 2026-09-08**:
both were originally deployed alongside the code, under `D:\tools\camera-vlm\`
— but `D:` is **exFAT**, confirmed via `fsutil fsinfo volumeinfo D:`
(`文件系统名 : exFAT`), which has **no discretionary-ACL support at all**.
`icacls`/`Set-Acl` against a file there report success and change nothing:
Windows synthesizes a fixed `Everyone: Full Control` security descriptor for
any file on a volume that can't actually store one, and every attempt to
tighten it (four independent attempts, two different tools) silently
no-opped, verified by re-querying the ACL after each one. Concretely, this
meant `.11`'s copy of the Agent DVR password and the dashboard ingest token
were readable by any account on this unattended, SMB-exposed (139/445) LAN
machine. Not fixable in place — moved both files to `C:\tools\camera-vlm\`
(`C:` is NTFS, "支持持久 ACL" per the same `fsutil` check) with an explicit,
verified ACL: `GENIUSARC\cyk` (the scheduled task's own S4U principal) gets
Read, `BUILTIN\Administrators`/`NT AUTHORITY\SYSTEM` get FullControl, no
`Everyone`/`Users` entry at all. Verified for real, not just by ACL
inspection: `Start-ScheduledTask CameraVlmNarrativeBatch` (the real trigger
path, not a manual script run) completed with `LastTaskResult = 0` reading
both secrets from the new location, before the old exFAT copies were deleted.
`run-narrative-batch.ps1`'s `-AgentDvrCredentialsFile` default and
`install-scheduled-task.ps1`'s `-IngestTokenFile` default were both updated
to match; the live registered task was re-registered (`Register-ScheduledTask
-Force`, same `TaskName`/triggers/settings, only the baked-in argument
changed) rather than hand-edited.

**Flagged, not fixed here (out of this directory's scope)**: everything else
under `D:\tools\camera-vlm\` (model weights, `llama.cpp` binaries) has the
same exFAT "no real ACL" property, but none of it is sensitive, so it was
left in place rather than moved for its own sake. The same is **not** true
of `D:\cctv\AgentDVR\Media\...` — the actual camera recordings this whole
pipeline reads from live on the same exFAT `D:` drive, meaning the raw
footage itself is subject to the identical "Everyone: Full Control"
exposure over the same open SMB ports. That is Agent DVR's own data
directory, not something this directory's scope covers or something this
agent has touched — flagged to the team for the right owner to pick up.

## Running it

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "D:\tools\camera-vlm\run-narrative-batch.ps1" `
  -DashboardBaseUrl "http://<dashboard host>:<port>" `
  -IngestTokenFile "C:\tools\camera-vlm\ingest-token.txt" `
  -Date "2026-09-07"
```

`-Date` is an **Asia/Shanghai calendar day** (`YYYY-MM-DD`), not a UTC day —
it must match the dashboard's own grouping (it becomes
`camera_daily_narrative.date` verbatim, and the dashboard keys every day
heading off the same Shanghai calendar). It defaults to yesterday in that
same Shanghai frame — a day is only narrated once it's fully over there, so
the daily summary is never written before the day it describes has
finished. All other parameters (`-FileDbPath`, `-MediaRoot`, `-FfmpegExe`,
`-ModelPath`, ...) default to the real paths above and normally don't need
overriding.

**2026-09-17**: `-Date` used to default to UTC yesterday
(`(Get-Date).ToUniversalTime().AddDays(-1)`), and the day's own query window
was built as UTC midnight-to-midnight of that string. Both were wrong for a
scheduled task that fires at 03:00 **local** (Shanghai) time: at that
instant the UTC clock has not yet crossed into the new day, so subtracting
one UTC day landed on the day *before* yesterday — real measured
consequence, a 2026-09-16 03:11 run posted a 09-14 row, and 09-16's own
"昨天" (09-15) never got one. See `lib/shanghai-date.ps1`'s header comment
for the fix and the full write-up, and `JOURNAL.md` 2026-09-12 (续一) for
where this was first caught and deliberately deferred. If you pass an
explicit `-Date` to reprocess a historical day, pass the **Shanghai**
calendar date you mean, not the UTC one — that changed meaning with this
fix (see "Historical data" below).

### Historical data after the 2026-09-17 Shanghai-day fix

This fix does not rewrite anything already stored, and nothing needs a
schema migration:

- **`camera_event_narrative` rows are unaffected.** They're keyed by real
  absolute instants (`object_id`, `event_start`), never by a day-bucket
  label -- the dashboard buckets them into a day at *read* time
  (`use-camera-timeline.ts`'s own Shanghai-day windows), so an old event row
  slots into the correct day automatically the moment it's read, with no
  migration of its own.
- **`camera_daily_narrative` rows ARE mislabeled**, and cannot be fixed by
  relabeling in place. The old bug was two compounding errors, not one: the
  default `-Date` picked the wrong calendar day (see above), AND the query
  window for whatever `-Date` string was used was built from UTC midnight
  rather than Shanghai midnight -- so an existing row's `summary` describes
  events from an 8-hour-shifted window that doesn't line up with either
  convention's clean day boundary, not just a row that has the right content
  under the wrong name. There is no string-rename that recovers the correct
  row from the wrong one.
- **The fix is: reprocess the affected days once this change is deployed.**
  `camera_event_narrative` and `camera_daily_narrative` are both upserts
  keyed by (`object_id`, `event_start`) / (`object_id`, `date`)
  respectively (`camera-narrative-repository.ts`) -- re-running
  `run-narrative-batch.ps1 -Date <correct Shanghai day>` for an affected day
  overwrites the old, wrong row with a freshly and correctly computed one.
  No `DELETE` step first, no new migration file: `ON CONFLICT ... DO UPDATE`
  already does the replacement.
- **This reprocessing is not run by this change.** Per the standing rule for
  this pipeline (no unattended production narration runs from an editing
  session), the actual re-run against `.11`'s real fileDB/GPU is left to
  whoever has console access once connectivity is restored, the same
  deferred step already noted in `JOURNAL.md` 2026-09-12 (续一). A
  reasonable worklist for that pass: for every day currently in
  `camera_daily_narrative`, recompute what `Get-ShanghaiCalendarDate` /
  `Get-ShanghaiDayWindowUtc` say that day's `-Date` and window *should* have
  been from the run that produced it, and re-run any day where that differs
  from what's stored.

**Exit behavior**: prints one JSON line to stdout —
`{"deferred":true}` if an active NVENC session was detected and the batch
did not run at all,
`{"deferred":true,"reason":"deployment-drift","detail":"..."}` if the files
on `.11` don't match the deployed manifest (see "Deployment-drift
self-check" below) — checked *before* the NVENC gate, so this fires instead
of that one when both would otherwise apply, or
`{"deferred":false,"date":"...","status":"reported"|"fault","eventsNarrated":N}`
otherwise.

**Deploying a change to any of the six files `generate-deployment-manifest.ps1`
tracks** (`run-narrative-batch.ps1`, `narrate_visits.py`,
`query_events.py`, `lib\daily-decision.ps1`, `lib\thumbnail-filename.ps1`,
`lib\shanghai-date.ps1`)
means running `generate-deployment-manifest.ps1` locally and uploading the
resulting `deployment-manifest.json` to `.11` *together with* the changed
file(s) — uploading the code without regenerating the manifest is exactly
the incident "Deployment-drift self-check" below documents, just moved one
step earlier.

## The fault-vs-quiet guarantee, enforced three times

The single most dangerous failure mode this pipeline could have is showing
"今天一天没有活动" on a day the detection/recording pipeline was actually
broken. Enforced at three independent layers, not just documented as a rule:

1. **Contract**: `cameraDailyNarrativeSchema`'s `superRefine`
   (`apps/dashboard/src/contracts/camera-narrative.ts`) rejects a `fault` row
   with no `summary`, and rejects a `fault` row that carries a
   `model_version` (the model never ran, so it can't have one).
2. **Decision logic**: `Get-DailyNarrativeDecision` / `decideDailyNarrativeStatus`
   never take the VLM's own output as evidence for fault-vs-quiet.
   **Superseded 2026-09-08** (cam-detect finding): recording-segment count
   alone used to be treated as the sole fault signal ("zero recordings is
   `fault`, full stop"), which is wrong in both directions once "Record on
   Detect" and "Alerts" are understood as two independent Agent DVR
   switches — a healthy detector correctly writes zero files on a genuinely
   quiet day (old logic: false fault), and a *broken* detector with one
   unrelated manual-test recording present used to read as "no activity
   today" (old logic: a real fault presented as all-quiet, the single worst
   outcome this function exists to prevent). The authoritative signal is now
   a **live-read precondition** (`armed && detectorActive && alertsActive`,
   required as `-Liveness`, checked first) — recording/alert counts only
   decide `hasActivity` once liveness itself is confirmed healthy. See
   `lib/daily-decision.ps1`'s header comment for the full before/after.
   **Corrected again the same day**: once liveness is healthy,
   `AlertEventCount` turned out to *also* be the wrong signal for
   `hasActivity` — Agent DVR's Alerts feature has its own independent 60s
   cooldown (`objects.xml`'s `minimuminterval="60"`) between tags, regardless
   of new motion; real evidence on 2026-09-08 showed two real visits 25s
   apart where only one landed an alert tag, and the untagged one had the
   *higher* detection score of the two — proof of a cooldown artifact, not a
   sensitivity gap. `hasActivity` is now driven by
   **`QualifyingRecordingCount`** (`Get-QualifyingRecordingCount`, "at least
   one recording segment at or above the real, live `minrecordtime` minus a
   1s truncation margin") instead — recording itself is an unthrottled,
   unconditional consequence of detected motion in Record-on-Detect mode, so
   it doesn't share the Alerts feature's cooldown. `AlertEventCount` is not
   deleted; it still decides which segments get sent to the VLM for
   narration (`run-narrative-batch.ps1`'s own concern), just not this
   fault/activity decision.
3. **Integration test**: `apps/dashboard/tests/integration/camera-daily-narrative-fault-detection.test.ts`
   wires the real `getCameraRecordingTimeline` service into the decision
   function against real temp-SQLite fixtures for all four cases (zero
   recordings, quiet day, active day, partial coverage) — an explicit
   negative test proving a broken pipeline is never displayed as a quiet day.

## Thumbnails: why the batch script now copies a file instead of just deleting it

`PLAN_CAMERA.md` §5.6 requires storing a thumbnail path alongside every
event's sentence ("叙事要能和依据的帧对上，点进去看得到那几张图" — the
sentence must trace back to the frame it describes). The first version of
this script extracted a frame, fed it to the model, and deleted it in a
`finally` block — meaning every event narrated before this was caught would
have permanently lost its evidence frame (the source recording itself later
gets garbage-collected by stage 0's `StorageRunGC`). Fixed: the one frame
actually sent to the model is copied to `D:\tools\camera-vlm\thumbnails\`
under a stable name (`Get-EventThumbnailFilename`, collision-free by
construction since `(object_id, event_start)` is the narrative table's own
`UNIQUE` constraint) before the scratch directory is wiped, and the bare
filename (never a `.11` filesystem path — same network-boundary rule
`agent-dvr-recording-repository.ts` already applies to `Filename`) is stored
in `camera_event_narrative.thumbnail_filename` and served back on the wire.

**Not yet built: a route that actually serves these image bytes.** That
belongs with the camera detail-view timeline UI (task #8) — building an image
route with no real consumer yet would mean guessing its shape. Frames are
being persisted correctly starting now, so nothing generated from this point
forward is lost; task #8 needs to add the serving route, not backfill data.

**Also not yet built: retention/pruning for `thumbnails\`.** JPEGs from a
single I-frame per event are small (tens to low hundreds of KB each), so this
is a slow accumulation, not an urgent one — but it is unbounded until
something prunes it. Flagged here rather than silently left for someone to
discover as a full disk later.

## Windows PowerShell 5.1 gotchas hit building this (all fixed, documented so they aren't rediscovered)

- **`.ps1` files containing Chinese text get garbled/mis-parsed after upload**
  unless saved with a UTF-8 BOM. Every script here that contains non-ASCII
  text must be re-saved with a BOM after any edit that's uploaded to `.11`:
  `[System.IO.File]::WriteAllText($path, (Get-Content -Raw -Encoding UTF8 $path), [System.Text.UTF8Encoding]::new($true))`.
- **`ConvertFrom-Json` silently unwraps a one-element JSON array into a bare
  object**, not a one-element array. `$events.Count` then throws under
  `Set-StrictMode`. A day with exactly one recording segment is the *common*
  case here, not an edge case — every array coming back from `query_events.py`
  or `narrate_visits.py` is wrapped in `@(...)`.
- **A second, separate `ConvertFrom-Json` quirk: `@(EXPR | ConvertFrom-Json)`
  in ONE statement silently collapses a real multi-element JSON array into a
  single columnar object** (one wrapper element whose properties are each
  arrays of every row's values), instead of one element per array member —
  deterministic and content-independent (reproduced with a hardcoded JSON
  literal, no file or process I/O involved), and **confirmed general to
  Windows PowerShell 5.1, not specific to `.11`** (team-lead independently
  reproduced it on a different machine running a different 5.1 build,
  5.1.26100.9168 vs. `.11`'s 5.1.22621.4391, and confirmed PowerShell 7.5.4
  does not reproduce it at all under either statement form). This one cost
  real hours: it was first misdiagnosed as an intermittent race with Agent
  DVR's concurrent `fileDB.db3` writes, because the failure only ever showed
  up downstream (a `PositionalParameterNotFound` several function calls
  later), correlated with a live walk-by test in progress, and — as the
  cross-machine check later explained — anyone validating under pwsh 7
  would have seen this pass every single time; only a Windows PowerShell 5.1
  Scheduled Task with 2+ real recordings in one day ever hits the visible
  symptom. **Fix: never wrap `@()` directly around a pipeline ending in
  `ConvertFrom-Json` — assign to a variable first, then wrap that
  variable**: `$x = EXPR | ConvertFrom-Json` then `$x = @($x)`, not
  `$x = @(EXPR | ConvertFrom-Json)`. Pinned as an executable regression test
  in `tests/run-narrative-batch.test.ps1` (both the broken one-statement
  form and the correct two-statement form are exercised, so a future
  "simplify this back to one line" edit is caught immediately).
  `run-narrative-batch.ps1`'s event-parsing block is the one real call site
  this bit; every other `ConvertFrom-Json` call in this directory already
  used the two-statement form or a single-object (non-array) result, so no
  other file needed this fix.
- **Indexing a bare string with `[0]` returns its first character**, not the
  whole string — the dangerous follow-on of the bug above. The call site that
  hit this (`@($extraction.frames)[0]`, with the old `MaxFramesPerEvent = 1`)
  retired with `extract-keyframes.ps1` on 2026-09-12, but the quirk is kept
  here because it is a property of PowerShell, not of that script, and the
  next single-element JSON field will hit it exactly the same way.
- **`"$Date: ..."` inside a double-quoted string parses as a scoped-variable
  reference** (like `$env:PATH`), not string interpolation followed by a
  literal colon. Use `"$($Date): ..."`.
- **Local WinHTTP proxy bypass lists the literal string `localhost`, not
  `127.0.0.1`** — a local HTTP call to `http://127.0.0.1:<port>` can get
  routed through the system proxy and fail to connect; `http://localhost:<port>`
  is not affected. Only matters for local testing (production traffic to the
  real dashboard host is unaffected either way).
- **A background job's child process does not survive across separate SSH
  command invocations** — `Start-Job` inside one `execute-command` call is
  gone by the next call. Anything that needs a background process alive
  while a second command runs against it (as the local ingest-route
  verification below needed) has to start both inside one combined command.

## What's been run for real

- `thumbnail-filename.test.ps1`, `run-narrative-batch.test.ps1`,
  `test_query_events.py`: pass locally and on `.11` (BOM-fixed after every
  upload).
- `llama-mtmd-cli.exe` against the real Qwen3-VL-4B GGUF + mmproj on `.11`'s
  real GPU: produced plausible Chinese output from a real extracted frame —
  the "unverified prerequisite" the feasibility analysis flagged is now verified. The
  ~91s/frame cost from that run was a real timed measurement, not an
  estimate, but it was measured at full source resolution; see the Model
  section above for the 2026-09-08 follow-up that root-caused most of that
  cost to resolution rather than hardware, and for the real before/after
  numbers after both fixes.
- `run-narrative-batch.ps1`, full real run against `.11`'s real `fileDB.db3`
  for 2026-09-07 (zero alert-tagged events that day — a real quiet day, not a
  contrived fixture): NVENC gate checked and clear, `query_events.py` ran for
  real, daily decision computed for real, and the resulting HTTP POST was
  captured end to end by a throwaway local echo server (deleted after use) —
  correct path, correct `Bearer` token, and a JSON body verified byte-for-byte
  (`\xe4\xbb\x8a...` decodes exactly to "今天一天没有活动。") to rule out
  console-encoding artifacts from being mistaken for real data corruption.
- All new dashboard-side tests (contract, repository, routes, fault-detection
  integration — 32 tests total across the 5 camera-narrative-* files) pass;
  `npx tsc --noEmit` and `npx eslint .` both clean.

## Scheduled task (activated 2026-09-08, user-approved)

`install-scheduled-task.ps1` registers `CameraVlmNarrativeBatch` as a real
Windows Scheduled Task on `.11`: daily at 03:00 local time plus an
at-startup trigger (+5min delay, catches a missed nightly run across a
reboot), `LogonType S4U` (runs unattended without a stored password or a
logged-in session — the actual "非交互" requirement), 3 retries at 10-minute
intervals on failure, hidden window. Re-running the same date twice (e.g. a
same-day reboot overlapping the nightly trigger) is safe: the narrative
tables are keyed on `(object_id, event_start)` / `(object_id, date)`.

The production ingest token is a fresh crypto-random value (not the
development-only `bPVwmLXTmS1MfRRP1g5qls-WKPl2dl8ed5EHd-hphRo` above),
generated once and placed identically at `D:\tools\camera-vlm\ingest-token.txt`
on `.11` and `/srv/home-energy/private/camera_narrative_ingest_token` (mode
400) on the dashboard host, mounted into the `dashboard-dashboard-1`
container via `deploy/dashboard/compose.yaml`'s
`CAMERA_NARRATIVE_INGEST_TOKEN_FILE`. Its value has never been printed,
logged, or committed by anything that provisioned it — only its length was
ever checked. `-DashboardBaseUrl` is the real production origin,
`https://home.example.com`; the dashboard container's own compose port
binding (`127.0.0.1:3010`) means this public HTTPS origin is the *only*
address `.11` can actually reach it through, not a LAN shortcut.

Shipping this required a real production dashboard release (the previously
running image predated the narrative migration/routes entirely --
`/api/v1/camera/narrative/daily` 404'd before this release): built from
revision `8ea2c06`, deployed as `ui-8ea2c06`
(`sha256:edc3da5f330fc76e0ba2427dd4730a6d8e036def7db37550c8e583cb8afdca84`),
following `deploy/dashboard/RELEASE.md`'s full preflight → backup → deploy →
verify sequence, plus a manual, minimal, surgical addition to the *host's*
persistent `compose.yaml` (which is not shipped by the release tarball) —
confirmed via `diff` against a pre-edit backup that the only lines added
were the three needed for this one new secret, nothing else touched.

**Real end-to-end verification, via the actual Scheduled Task trigger path**
(not a manual script run pretending to be one): `Start-ScheduledTask
CameraVlmNarrativeBatch` really launched the task under its configured S4U
principal, really passed the GPU gate, really posted to the real production
endpoint with the real token, and the dashboard's own
`GET /api/v1/camera/narrative/daily?date=2026-09-07` reflects it —
`generated_at` matches the run's own timestamp to the second.

**Formerly an open caveat here, since resolved**: the very first days of real
scheduled output all read "今天一天没有活动" (zero alert-tagged events), not
because detection was broken but because the real camera object's Recording
Mode was `Manual(2)` — an overriding gate *above* the detector in Agent DVR
that suppresses recording regardless of `detectorActive`, found and fixed by
cam-detect (corrected to `Detect(0)`). Real recordings with real activity,
including real alert-tagged events, now exist. This does not change the
fault-vs-quiet distinction itself, which was correct throughout — it changes
what it now correctly reports: as long as `recordondetect="true"` holds (a
live, re-checkable assertion — see `Test-GpuMemoryHeadroomSufficient`'s
sibling note and `verify-base-config.mjs --objects-xml` below), a day with
real activity now correctly reports it instead of reading as quiet. A
regression of Recording Mode back to `Manual` would look identical to "the
detector never fires" from this pipeline's point of view; it is not itself
enforced here, only in `verify-base-config.mjs`'s live check.

## The GPU mutual-exclusion gate now also covers non-ffmpeg consumers

`Test-EncodingSessionActive` (ffmpeg-NVENC-by-command-line) was already
covered by the fault-vs-quiet integration test story, but it has no way to
see the **PeachObj backend** (`127.0.0.1:8000` uvicorn + `frpc.exe` +
`supervise-runtime.ps1`) permanently co-resident on this same `.11` GPU —
and per this project's own hard rule, PeachObj must never be stopped,
restarted, reconfigured, or have its port touched, which rules out any
check that inspects it directly. Added `Test-GpuMemoryHeadroomSufficient`
instead: it asks `nvidia-smi` how much VRAM is actually free right now and
requires enough headroom for the model (~2.95 GiB weights, see Model
section above) plus margin, regardless of who is holding the rest. Fails
closed (treats an `nvidia-smi` failure as "not enough headroom", never as
"probably fine"). Both checks now gate the batch run; either one being true
defers it.

## The `recordondetect` precondition is now a pinned, live-checkable invariant

`Get-DailyNarrativeDecision` / `decideDailyNarrativeStatus`'s fault-vs-quiet
distinction is only valid while the real camera object's recording is
detection-triggered (`recordondetect="true"`). That was previously only
documented in prose. `deploy/agent-dvr-config/tests/verify-base-config.mjs`
now accepts `--objects-xml <path>` and asserts this against the real live
`objects.xml`, with both `daily-narrative-status.ts` and
`lib/daily-decision.ps1` cross-referencing it in their own doc comments —
so a future change to the camera's recording mode would fail a real,
re-runnable check instead of silently invalidating an assumption nobody
re-verifies.

## Live pipeline liveness check (2026-09-08, urgent fix -- was about to throw every night)

`Get-DailyNarrativeDecision` was changed (cam-delivery, commit `0db7fff`) to
require a `-Liveness` parameter and `throw` if it's omitted, closing the
"Record on Detect ≠ Alerts" bug described above. `run-narrative-batch.ps1`'s
own call site had not been updated to match, so the nightly Scheduled Task
would have thrown on its very next run. Fixed by adding
`Get-PipelineLiveness`, a **native PowerShell** reimplementation of
`check-detector-liveness.mjs`'s `snapshot()` (same two authenticated
endpoints: `command.cgi?cmd=getStatus` for `armed`, `command.cgi?cmd=getObject&oid=<id>&ot=2`
for `detectorActive`/`alertsActive`) — not a call out to that script, which
is **not deployed to `.11`** (`D:\tools\agent-dvr-config` does not exist
there) and would need node besides. A `try/catch` around both HTTP calls
that collapsed "couldn't reach the API" and "reached it, saw a false flag"
into the same result was considered and rejected: those are operationally
different (we're blind vs. we can see something is actually wrong), and
`Get-DailyNarrativeDecision` already gives them distinct fault text for
exactly that reason (`"无法连接..."` vs `"...未在正常工作（<flag>=false）"`).
`Get-PipelineLiveness` returns a `reachable` field precisely so the caller
never has to guess which case it's in.

Credentials: deployed to `.11` the same way `-IngestTokenFile` already is —
a file (`D:\tools\camera-vlm\agentdvr-credentials.json`) copied there via
direct SFTP, never read or printed by the agent doing the deploying, and
read fresh from disk on every run rather than cached. `-AgentDvrBaseUrl`
defaults to `http://10.10.10.11:8090`, matching every other script in
`deploy/agent-dvr-config/`.

**Verified for real on `.11`, not just in the pure-logic test suite:**
- Real healthy run (armed/detectorActive/alertsActive all true, real API
  call, zero alert-tagged events that day): `{"status":"reported",...}`, not
  `fault` — confirmed via the batch's own log line
  (`liveness: reachable=True armed=True detectorActive=True alertsActive=True`).
- Real forced-unreachable run (`-AgentDvrBaseUrl` pointed at a closed port):
  no throw, `{"status":"fault",...}`, and the persisted summary was
  retrieved from the real production `GET .../narrative/daily` endpoint and
  decoded byte-for-byte (not eyeballed through a mangled console codepage)
  to confirm it is exactly `"无法连接摄像头检测服务，疑似服务离线。"` —
  textually distinct from the `armed=false`/`detectorActive=false`/
  `alertsActive=false` fault text, per the acceptance requirement that these
  two failure modes must never look the same to whoever reads them later.
- This forced-unreachable test transiently overwrote the real production
  narrative for 2026-09-07 with a fault row; immediately corrected with a
  follow-up real run against the correct URL, restored to `reported`.
  **Lesson (team-lead's review, 2026-09-08): this pattern should not depend
  on catching it in time.** A negative test that forces a real fault path
  writes through the real `-DashboardBaseUrl`/`-IngestTokenFile` to the same
  real production ingest endpoint and the same real `(object_id, date)` row
  every other test and the nightly job itself write to — nothing about the
  test isolates it from production data. **Guidance for any future test
  that needs to force `Get-DailyNarrativeDecision` into `fault` or otherwise
  exercise a real failure path**: point `-DashboardBaseUrl` at a disposable
  local echo server (as the resolution-timing and liveness-healthy-path
  verifications elsewhere in this file already do) instead of the real
  production origin, or, if hitting the real ingest route is unavoidable,
  use an `-ObjectId`/`-Date` combination that is not the real camera's real
  calendar day so a mistake lands on a throwaway row instead of overwriting
  real data. No code change was made to enforce this (there is no "test
  mode" flag on this script, and adding one is a real design decision on
  its own, not a one-line fix) — this is a documented procedural rule for
  whoever runs the next real negative test against this script.
- A real bug was caught by this exact process and is called out rather than
  quietly fixed: the first version of `Get-PipelineLiveness`'s unreachable
  branch returned only `{ reachable = $false }`, and the log line
  immediately after unconditionally read `.armed`/`.detectorActive`/
  `.alertsActive` — under this script's `Set-StrictMode -Version Latest`
  that throws `PropertyNotFoundException`, i.e. the forced-unreachable test
  run *itself* threw before the fix. Fixed by always returning all four
  keys (`$null` when unreachable) so no downstream code can hit a missing
  member regardless of which branch produced the object.
- `Test-GpuMemoryHeadroomSufficient` was re-confirmed (unchanged) to fail
  closed when `nvidia-smi` itself is unavailable or errors — both the
  `try/catch` and the `$LASTEXITCODE -ne 0` check return `$false`
  (not-enough-headroom / defer), never "assume fine."

## Deployment-drift self-check (2026-09-08, same day, one layer up)

Fixing the liveness call site above surfaced a bigger problem than the one
line that was missing `-Liveness`: `lib/daily-decision.ps1` had been changed
in git (`0db7fff`, adding the `-Liveness` requirement) but the copy actually
running on `.11` was still the old one — 4284 bytes, zero occurrences of
`Liveness`, zero `throw`s, last modified hours *before* this fix, deployed
by whoever last touched a *different* file in this shared dependency and
never redeployed this one to match. The nightly Scheduled Task would not
have thrown at all; it would have silently kept running the pre-fix logic
that reports a broken detector as a quiet day — worse than a throw, because
a throw gets noticed and this would not have.

**Root cause is procedural, not this one file**: one agent commits to git
and never deploys, another deploys only the files it personally touched,
and nothing checks whether the set of files actually running on `.11`
still agrees with itself. The same gap would recur on the next shared file,
which is why the fix is a mechanism, not a second manual redeploy.

**`lib/deployment-integrity.ps1`'s `Test-DeploymentManifest`** is now the
very first gate `run-narrative-batch.ps1` runs — before even the GPU
checks. It reads `deployment-manifest.json` (filename → SHA256, generated
from the git-tracked source by `generate-deployment-manifest.ps1`, which
must be re-run and its output re-uploaded to `.11` every time any tracked
file changes) and re-hashes every file it lists as it actually exists on
disk right now. Any mismatch, any listed file missing, any missing/empty/
unparsable manifest — all fail closed (`{"deferred":true,"reason":"deployment-drift",...}`),
same philosophy as the GPU headroom check: unable to prove the deployment
is self-consistent is never treated as "probably fine."

**What this can and can't catch**: it's a snapshot of "these files were
deployed together, on purpose," not a live comparison against git (`.11`
has no access to the repo). It catches exactly today's failure mode — one
of several coupled files silently out of step with the others, whether
from a partial deploy, a hand-edit, or a re-upload of just one file. It
cannot catch "nobody deployed the latest commit to any of these files at
all," since in that case the manifest and the files agree with each other,
just not with git — a limitation, not an oversight.

Tracked files (`generate-deployment-manifest.ps1`'s own list, deliberately
not everything in this directory — docs and tests don't affect runtime
behavior): `run-narrative-batch.ps1`, `narrate_visits.py`,
`query_events.py`, `lib\daily-decision.ps1`, `lib\thumbnail-filename.ps1`.
`.ps1` files are unconditionally re-saved with a UTF-8 BOM before hashing
(even ones with no non-ASCII text today), so the recorded hash always
matches what actually gets uploaded regardless of which files later pick
up Chinese text.

**Verified for real on `.11`:**
- Full hash comparison, all 7 relevant files (5 tracked + the new
  `lib/deployment-integrity.ps1` + `deployment-manifest.json` itself),
  git vs. `.11`: byte-for-byte identical, confirmed via `Get-FileHash`
  on both sides, not just a byte-count eyeball.
- Real healthy run with a matching deployment: `{"status":"reported",...}`.
- **Real negative test, not just asserted by inspection**: flipped one
  actual byte (`$bytes[50] = $bytes[50] -bxor 0xFF`) in the real, deployed
  `lib\daily-decision.ps1` on `.11`, ran the real batch script — got
  `{"deferred":true,"reason":"deployment-drift","detail":"...lib\\daily-decision.ps1 does not match the deployed manifest (expected ..., got ...)"}`,
  naming the exact file and both hashes. Restored the correct bytes,
  confirmed hash matched the manifest again, ran the batch again for real:
  back to `{"status":"reported",...}`.
- A real bug this same process caught: `$PSScriptRoot` is **not** reliably
  populated inside a `param()` block's own default-value expression under
  Windows PowerShell 5.1 invoked via `-File` (it threw "cannot bind null to
  parameter 'Path'" here on the very first real run, even though the
  identical `$PSScriptRoot` pattern already works fine in the dot-source
  lines in the script body below the param block, where it's populated by
  then). Fixed by hardcoding `-DeploymentManifestPath`'s default the same
  way every other path parameter in this script already is, rather than
  computing it relative to `$PSScriptRoot`.
- Two more real, pre-existing (not caused by this fix) drifts surfaced by
  hashing every tracked file for the first time: `lib\daily-decision.ps1`
  itself had already been correctly redeployed earlier the same session
  (its 4284-byte/no-`Liveness` state above predates that); and
  `lib\thumbnail-filename.ps1` had a git copy missing the UTF-8 BOM its
  Chinese comment requires, while the `.11` copy already had it correctly —
  fixed by bringing git in line with what was already correct on `.11`.

**`generate-deployment-manifest.ps1` also had a real, self-caught bug**: this
repo checkout is shared by multiple concurrent agents, and hashing the raw
working tree once silently picked up a *different* agent's in-progress,
uncommitted edit to `lib\daily-decision.ps1` — the resulting manifest didn't
match what was actually deployed and tested on `.11`, and the deployment-drift
gate it feeds correctly (if confusingly, at first) flagged the mismatch.
Fixed the manifest by hand for that run, then made the generator itself warn
(`git status --porcelain` per tracked file, not a hard failure — whoever runs
it might legitimately be about to commit that exact change) whenever a
tracked file has uncommitted changes, so this gets a human look before the
manifest is trusted rather than being silently baked in.

## What's NOT covered here

- **A route serving thumbnail image bytes** — data is being persisted
  correctly now, but nothing on the wire can fetch it yet (see above).
- **Multi-event prose roll-up** (e.g. "上午有人来过一次，下午一直没人，晚上
  8 点后有活动", PLAN_CAMERA.md §5.1) is not implemented. The current daily
  summary for an active day is a template ("今天检测到 N 次活动。") stating
  the real count from events already narrated individually in the same run.
  A "summarize the summaries" second model pass is real future work with its
  own inference-budget cost, not something silently skipped.
