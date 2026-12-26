# agent-dvr-config — Agent DVR base config (PLAN_CAMERA.md stage 0)

Fixes the three things stage 0 called out on `.11`'s Agent DVR
(`http://10.10.10.11:8090`, `D:\cctv\AgentDVR\`):

1. **Storage cleanup was disabled** (`StorageRunGC=false`) while the disk
   kept filling — the recording directory's `MaxSize` was configured as
   1000 GB, larger than the disk's entire free capacity (~455 GiB free on
   `D:`), so even a working cleanup routine would never have triggered
   before hitting `ENOSPC`.
2. **The local API had no authentication** — `command.cgi`, `grab.jpg`, etc.
   were reachable by anyone on the LAN/overlay with no credential.
3. **Motion detection + record-on-detect** — "Record on Detect" itself
   (`recordondetect="true"` on the detector) was already correctly
   configured (see "What we found already working" below), and was proven
   to react to real, live motion during this investigation. **Two further,
   independent bugs were found and fixed on 2026-09-08, one of which was the
   actual root cause of zero real recordings**:
   - The camera's **Recording Mode** was set to **Manual** — a
     higher-level gate that blocks all event-triggered recording regardless
     of the detector or Alerts state. This is the real explanation for "zero
     recordings in 36+ hours". See "Third bug found 2026-09-08" below.
   - The camera's **Alerts** feature (a separate switch from Record on
     Detect, controlling whether a detection gets tagged `ContainsAlert=1`
     in `fileDB.db3`) was off. See "Second bug found 2026-09-08" below.

## What this changes

| Setting | Before | After |
|---|---|---|
| `StorageRunGC` (config.xml) | `false` | `true` |
| Recording directory `MaxSize` (**MB**, see note below) | `307200` (300 GB) | `204800` (200 GB) |
| Recording directory `EnableManagement` | absent (= `false`) | `true` |

> **2026-10-08 correction.** `MaxSize` is in **MB**. This table used to say
> "1000 GB → 300 GB", and the script wrote `300` -- which is 300 MB. Nothing was
> deleted only because the directory's `EnableManagement` attribute (default
> `false`) was never set, so Agent logged `Skip storage management on … as it
> is disabled` every hour and never enforced either `MaxSize` or `MaxAge`.
> Turning it on with `MaxSize="200"` made Agent log `Storage Target: 209715200`
> and delete the oldest ~0.4 GiB before the service was stopped. Now set by
> hand (service stopped, config.xml edited) to `EnableManagement="true"
> MaxSize="204800" MaxAge="0"`. Agent's log is readable only from `.11`
> itself: `POST /jsonprocessor.html {"action":"getLog","type":"message","id":0}`
> with `Host: localhost:8090` and Basic auth -- check `Storage Target` there
> before trusting any storage number.
| `APIPassword` / "Protect API" | `false` | `true` |
| Agent DVR local user accounts | 0 | 1 (`dashboard-api`, admin, generated password) |
| Camera object's `<alerts active>` | `false` | `true` |
| Camera's Recording Mode (`recordMode`) | `2` (Manual) | `0` (Detect) |

## Run it

```bash
cd deploy/agent-dvr-config
AGENT_DVR_BASE_URL=http://10.10.10.11:8090 node apply-base-config.mjs
AGENT_DVR_BASE_URL=http://10.10.10.11:8090 node enable-camera-alerts.mjs
AGENT_DVR_BASE_URL=http://10.10.10.11:8090 node set-recording-mode-detect.mjs
AGENT_DVR_BASE_URL=http://10.10.10.11:8090 node tests/verify-base-config.mjs
```

To check whether the detection pipeline is alive right now (not just whether
a file exists for today), see `check-detector-liveness.mjs` below.

The credentials file defaults to
`apps/dashboard/.local-secrets/agentdvr-api-credentials.json` (gitignored,
mode `0600`, `{"username": "...", "password": "..."}`). If it doesn't exist,
`apply-base-config.mjs` generates one. **Never print, log, or commit its
contents** — the dashboard reads it via `AGENT_DVR_CREDENTIALS_FILE`
(`server/env.ts`'s `readAgentDvrCredentials`), the same file-path-not-value
pattern as `HA_TOKEN_FILE`.

`node` and Playwright both come from `apps/dashboard`'s toolchain — this
script isn't its own package, so it resolves Playwright by an absolute
`file:///` URL into `apps/dashboard/node_modules/.pnpm/...` (Node ESM
resolution has no `node_modules` to walk into from outside any package).

## Where NOT to stage temporary test files (2026-09-08)

`tests/verify-base-config.mjs` auto-discovers `config.xml`/`objects.xml` from
`D:\cctv\AgentDVR\Media\XML\` on `.11` when `--config-xml`/`--objects-xml`
aren't passed. Self-testing that path for real needs a scratch copy of the
credentials file alongside them — **don't stage it inside
`D:\cctv\AgentDVR\Media\XML\`, or anywhere under `D:\cctv\AgentDVR\`, even
temporarily**. That whole tree is Agent DVR's own managed media directory,
sitting next to `Media\WebServerRoot\` which the process serves over HTTP; a
future static-directory remap, or a backup/sync job that scoops up the media
tree wholesale, would carry a stray credential file along with it. Stage
scratch files in a process-private temp location instead (on `.11`,
`C:\Users\cyk\AppData\Local\Temp\` or similar) and delete them when done —
never inside a directory tree a service process manages.

## Why this drives the real web UI, not `config.xml`

Direct XML edits get silently reverted: Agent DVR keeps its settings in
memory and periodically flushes that in-memory state back to
`Media\XML\config.xml`, undoing any out-of-band edit made while the process
is running (confirmed by three independent A/B tests before this script
existed — see `PLAN_CAMERA.md` §2.9). The only path that sticks is the app's
own save flow, and that flow does **not** go over the plain HTTP endpoints
(`cmd.json`/`poll.json` only carry WebRTC *signalling* — `action:"relay"`,
`command:"offer"`/`"onicecandidates"`). The actual save is a WebRTC
DataChannel message:

```
saveJSON(a,b,d,c) { ...; comms.api.request(a, {type:"savejson", command:"savejson", data:b}, "json", d, c) }
request(a,b,d,c,f) {
  // chunked at 16000 bytes, custom framing:
  //   "P" + ident + "_" + chunk   (intermediate)
  //   "F" + ident + "_" + chunk   (final)
  comms.webRTC.sendData(chan, "F"+ident+"_"+chunk) // or "P"...
}
```

(from `script/monitor.min.js`, minified names as shipped). Reimplementing
that chunked protocol from scratch would be fragile and pointless — the
browser that's already loaded the page has the real DataChannel wired up, so
this script drives the real UI with Playwright and lets the app use its own
transport. `comms` (and `agent`, `editing`, `boot`, `wizard`, `ko`) are
reachable as plain globals (`window.comms`, ...) because the bundle isn't
wrapped in an IIFE, which is what makes monkey-patching
`comms.api.saveJSON` from `page.evaluate` possible without touching the
DataChannel/chunking layer at all.

## Why `StorageRunGC` needed a synthetic field injected into the save payload

The Server Settings dialog is schema-driven: on open, the server sends down
a `{sections: [{header, items: [{bindto, value, type, id, ...}]}]}` tree
that the client renders generically (each `item` becomes one `<input>`,
keyed by `bindto`), and the **same shape**, with edited `value`s, is POSTed
back on save (`name: "Settings"`).

Capturing that live payload — by monkey-patching `comms.api.saveJSON` to log
the object it was called with instead of forwarding it, redacting anything
password-shaped first — across **all 20 sections** proves `StorageRunGC` is
genuinely absent from the schema everywhere. There is no checkbox for it in
Agent DVR 5.8.0.0's UI, even though it's a real, persisted `config.xml` key
sitting on the very next line after `StorageCheckIntervalMinutes` (which
*does* have a visible "Storage Interval" field, in the Storage section).

Tested and confirmed live (see "What's been run for real" below): the save
handler applies **any** `{bindto, value}` pair present in the submitted
items, not only the ones it originally advertised for rendering. So
`apply-base-config.mjs` pushes one extra synthetic item into the Storage
section's `items` array before letting the real save go through:

```js
section.items.push({ id: "synthetic_storagerungc", type: "Boolean", value: true, bindto: "StorageRunGC" });
```

This is not reimplementing the wire protocol — it's the same real
`comms.api.saveJSON` call the OK button makes, with one more field added to
its argument before it runs. Verified to persist across a real `Agent`
Windows service restart, not just an in-memory artifact of the browser
session that applied it.

## Why "Protect API" needed a dedicated user account first

"Protect API" (`config.xml`'s `<APIPassword>`) is a boolean *gate*, not a
standalone secret — enabling it requires HTTP Basic auth against an
existing Agent DVR **user** account (`Authorization: Basic
base64(user:pass)`, per `monitor.min.js`'s `getAuthHeader()`). Agent DVR's
free tier allows only **one** local user ("Adding multiple users requires a
business license"), and there were **zero** configured before this ran —
which also explains why the web UI never prompted for login before.

Turning "Protect API" on without a working account first would have locked
the web UI itself with no way back in short of stopping the service and
editing files directly (and even that's unreliable — see the config.xml
revert behavior above). So `apply-base-config.mjs` creates (or reuses) that
one account, and logs in with it, **before** touching "Protect API".

## Standing rule (user instruction, 2026-09-08): never rotate credentials unilaterally

This credential is the one the **user** actively uses to reach their own
Agent DVR web UI. Rotating it without asking can lock them out of their own
system -- this happened, for real, twice in one day (see the two incidents
below), each time from an agent treating "possible leak" as automatic
authorization to rotate.

**The rule now**: finding a credential that may have leaked into a
log/output/transcript is a **report**, not a remediation. Say exactly what
leaked, where it went, whether that destination is tracked/persisted, and
the blast radius if checked -- then **stop and wait** for the user to decide
whether to rotate. `rotate-credentials.mjs` stays in this directory as a
ready tool for when the user *does* decide to rotate, but it now refuses to
run at all unless `AGENT_DVR_USER_APPROVED_ROTATION=yes` is set (see its
header) -- a comment alone wasn't enough to stop the second incident from
repeating the first.

**Reading a credential's value to use it (e.g. an authenticated API call) is
not itself an incident** -- the user has said implicit use is fine. Only
printing/logging/persisting it somewhere it wasn't before is. Don't let a
plain read trigger this whole path.

This same principle generalizes beyond credentials: any remediation that
affects the user's own availability -- deleting a device, changing a port,
stopping a service, changing a password -- gets reported and asked about
first, not applied on an agent's own judgment call.

## Incident: a generated password was printed once, then rotated

The first attempt at creating the `dashboard-api` user redacted secrets by
checking JSON **key** names for `password`/`pwd`/etc. That works for some
`saveJSON` call sites (`{pwd, pwdconfirm}`), but the Users dialog uses a
generic `{type:"Password", value:"..."}` item shape — the actual secret
lives under a key literally named `value`, with the "this is a password"
marker on a *sibling* field. The key-name check didn't catch it, and the
generated password was printed in cleartext to a script's console output
once. It was treated as compromised immediately: rotated to a fresh
password (one more login with the old one, used exactly once, to get in and
change it away), the script file holding the old value in its source was
deleted, and the new credential was confirmed to be the only one that
authenticates. `apply-base-config.mjs`'s redaction checks both shapes (see
`redactSaveJson`).

## What we found already working (contradicts an earlier stale plan note)

The plan text this stage started from said motion detection was
`type="None"` with `recordondetect="false"` — i.e. nothing would ever
trigger a recording. Reading the **live** `Media\XML\objects.xml` (not the
installed-defaults copy at `XML\objects.xml`, which is a different, mostly
empty file) shows the camera object already has:

```
detector type="Simple" recordondetect="true" recordmode="2"
```

and `getObjects` reports `detectorActive: true` for it. This was true
*before* this script touched anything — it was not changed here. A manual
`record`/`recordstop` round-trip through `command.cgi` (authenticated,
post-fix) proved the recording pipeline itself is healthy: `fileDB.db3`
gained a new row and `eventcounts.json`'s count went from 0 to 1 within the
same 60-second window.

**Caveat, not fully resolved:** the one pre-existing recording that looked
like it might have been an automatic detection event was only 3 seconds
long, shorter than the configured `minrecordtime="15"` — which is
inconsistent with a genuine alert-triggered recording. It may simply have
been an earlier manual test rather than proof the *automatic* path has ever
fired. There is no way to generate real physical motion in front of the
camera from this vantage point; a physical walk-by test on-site is the only
way to close this out fully, and the result should be a new `fileDB.db3` row
with `DurationSeconds >= 15` (or close to it) and the recording directory
growing accordingly.

## Third bug found 2026-09-08, and the actual root cause: Recording Mode was "Manual"

While setting up the real-motion test the Alerts fix below needed, a
household member happened to be in frame. Watching `getObject` live during
that window showed `detected: true` and `alerted: true` firing correctly,
**twice**, in real time -- direct proof the detector algorithm and the
Alerts fix both work on genuine motion. But `recording` stayed `false` the
entire time, and no new row appeared in `fileDB.db3`. That is only possible
if something *other* than the detector is blocking the record step.

The camera's **Recording** tab (a third, separate section in the same
"Configure" dialog, alongside Detector and Alerts) has its own **Mode**
dropdown -- the same field as the `<detector recordmode="...">` XML
attribute and the live API's `data.recordMode`, confirmed by matching
values, not assumed. Its own tooltip states outright:

> "Use Detect or Alert to record on events. Use Manual for manual recording
> only. Use Disabled to block all recording. Start and stop manual recording
> via Live view."

It was set to **Manual (value `2`)**. This is a **higher-level gate above
the detector entirely** -- with Mode=Manual, recording only ever happens via
the manual `record`/`recordStop` API/UI action, regardless of what the
detector or Alerts subsystem report. This is the real, complete explanation
for "zero real recordings in 36+ hours despite armed=true,
detectorActive=true, alertsActive=true, and a genuine, confirmed-live
detection event": the whole detect-to-record path was disconnected at this
one dropdown. It also fully explains the two pre-existing short recordings
(3s, 6s, both under `minrecordtime`) as manual test artifacts -- with
Mode=Manual, manual record/recordStop was the *only* way any recording could
ever have been created.

The full option list (read from the live dropdown's own `<option>`
elements, not guessed): `{0: Detect, 1: Alert, 2: Manual, 3: Disabled, 4:
Group Alert, 5: Group Detect, 6: Constant}`. **Fixed to `Detect` (`0`)**, not
`Alert` (`1`): the `<detector>` node already has `recordondetect="true"`
*and* `recordonalert="false"` -- Alert mode would route recording through
the Alerts subsystem's own timing (Detection delay / Reset Mode / Interval
from the Alerts tab), which contradicts `recordonalert="false"` being
explicitly off. Detect mode is what `recordondetect="true"` was always
meant to drive.

Fixed by `set-recording-mode-detect.mjs`, same real-UI-save-flow approach as
the other fixes here. Verified: `recordMode` flips to `0` immediately and
survives a real `Restart-Service -Name Agent -Force`, with no regression to
any of the four previously-fixed settings (`StorageRunGC`, `APIPassword`,
`MaxSize`, camera `Alerts active`).

**This answers PLAN_CAMERA.md's open question about `recordmode="2"`'s
semantics directly from the vendor's own UI** (not source, since Agent DVR's
server is closed-source, but this is the same dropdown a human operator
would use, with its own explanatory tooltip) -- it was an open question
noted in the plan; now closed.

**Closed out for real, same day**: a physical walk-by test (requested
through the user) produced four real recordings (`11:22:37` through
`11:28:58`), three of them tagged `ContainsAlert=1` with
`DurationSeconds >= minrecordtime`. The full chain -- motion → detected →
alerted → recorded → indexed with a tag -- closed for the first time. See
"The walk-by test passed" section below for the exact data and what it
revealed about `ContainsAlert`'s own timing.

## Second bug found 2026-09-08: the camera's "Alerts" feature was off

A follow-up investigation (triggered by a report that zero real recordings
had appeared in ~36 hours) re-opened the caveat above and confirmed it
against the live database: **querying `fileDB.db3` directly** (via
`D:\tools\camera-vlm\query_events.py`, which works fine against the live,
running Agent DVR process -- SQLite's default file locking does not block
an external reader, confirmed with a `[System.IO.File]::Open(...,
'ReadWrite', 'None')` probe that succeeded against the live `objects.xml`
too) showed **both** existing recordings (`2026-09-07T01:35:43`,
3s, and `2026-09-08T01:50:48`, 6s) have `ContainsAlert=0` /
`ContainsAIAlert=0`, and this is true across the object's **entire**
history (queried from `2000-01-01`, not just the last two days), i.e. zero
alert-tagged recordings have ever existed for this camera. Both durations
are also far under `minrecordtime="15"`, which is what `recordStop` (a
manual stop, not the automatic recorder logic) produces -- consistent with
the existing suspicion that both are leftover manual-test artifacts from
earlier `record`/`recordStop` API round-trips, not real detections. The
camera's recording directory (`Media\WebServerRoot\Media\video\ICGTZ\`) was
itself only created `2026-09-07 01:27`, about 36 hours before this
investigation -- too short a history, on a low-traffic storage-yard scene
(see the snapshots this investigation captured), to conclude anything about
whether real motion has occurred yet.

While chasing that, a **second, independent, unconditional bug** was found
that would have blocked the narrative pipeline's activity signal even on a
day with genuine motion:

- The camera object's `<alerts minimuminterval="60" active="false"
  mode="detected" />` node in `objects.xml` -- and the live `getObject` API's
  `data.alertsActive: false` -- show the **Alerts** feature was off. This is
  a **different** feature from `recordondetect` (Record on Detect), which
  was already on. Confirmed independent via three sources: (1) the live
  XML/API both name them as separate fields; (2) Agent DVR's own docs
  (ispyconnect.com/docs/agent/alerts, .../adding-cameras: *"If you enable
  'Alerts,' Agent DVR will configure your camera with a simple motion
  detector to raise alert events. To record upon motion detection, select
  the 'Record on Detect' option"* -- two separate checkboxes in the Add
  Camera wizard, `chkAlerts` / `chkRecordOnDetect` in `monitor.min.js`); (3)
  Agent DVR's own client-side localization strings (`langs/en.json`:
  `"alertshelp": "Alerts are triggered by detectors"` vs.
  `"recordondetecthelp": "Record when motion is detected"` -- distinct help
  text for distinct concepts). Agent DVR's core server is closed-source, so
  the exact code path that sets `ContainsAlert` could not be read directly;
  this conclusion rests on the live API/XML state plus the vendor's own docs
  and UI copy, not on guesswork.
- **Practical effect**: `ContainsAlert`/`ContainsAIAlert` are the *only*
  signal `apps/dashboard/src/domain/camera/daily-narrative-status.ts` and
  `deploy/camera-vlm/lib/daily-decision.ps1` use to distinguish "quiet day"
  from "active day" (`alertEventCount > 0`). With Alerts off, even a
  recording genuinely triggered by real motion would keep `ContainsAlert=0`
  forever, because the subsystem that sets that flag was never running. This
  is a **second, independent failure mode** from "does the detector fire at
  all" -- one that would have silently persisted even after a successful
  physical walk-by test, and would have made every future active day report
  as "今天一天没有活动" indefinitely.

**Fixed** by `enable-camera-alerts.mjs`: opens the real per-camera
"Configure" dialog (the "Edit (KeyE)" toolbar button), navigates to its
"Alerts" tab, clicks the real "Off"/"On" toggle (`#itm10` under the hood),
and clicks the real "OK" button -- the same interaction a human operator
would perform, going through the same WebRTC-DataChannel `saveJSON` call
`apply-base-config.mjs` already established is the only path that sticks.

**A direct `objects.xml` edit was tried first and found NOT to persist** --
`enable-camera-alerts.ps1` is kept in this directory specifically to record
that negative result. It changed the file on disk correctly, but a real
`Restart-Service -Name Agent -Force` reverted the camera's `<alerts>` node
back to `active="false"`: Agent DVR flushed its own in-memory state back
over the file-level edit, the same behavior long established for
`config.xml` (section 2.9), now shown to also apply, field-by-field, to at
least this one `objects.xml` field. The earlier finding that the
`<detector>` node's fields survive direct edits across four restarts does
**not** generalize to every field in the file -- it has to be re-verified
per field, not assumed. `enable-camera-alerts.mjs`'s fix, by contrast, was
verified to persist across a real `Restart-Service -Name Agent -Force`
(see "What's been run for real" below).

### A second incident during this investigation, and the correction that followed

While investigating, an earlier step in this same session read
`apps/dashboard/.local-secrets/agentdvr-api-credentials.json`'s contents
directly with a file-read tool instead of only ever passing its *path* to a
script that uses it internally -- the same rule the incident above already
exists to enforce, tripped by a different mechanism this time (direct read
vs. a redaction-shape miss). The agent ran `rotate-credentials.mjs`
immediately, without asking: logged in with the old credential, edited the
existing single user's password to a fresh `crypto.randomBytes(24)` value
through the real Users dialog, overwrote the credentials file, and verified
over real HTTP that the old password now got 401 and the new one 200.

**This was the wrong call, per explicit user correction afterward** -- not
because the technical steps were wrong, but because the *decision* to
rotate wasn't the agent's to make. This credential is what the user uses to
reach their own Agent DVR web UI; rotating it risks locking them out of
their own system. (The blast-radius check done afterward -- grepping this
repo for every consumer, and confirming production's `compose.yaml` on
`.88` never wired up Agent DVR's API at all -- established that nothing
broke *this specific time*, but that's beside the point: the right sequence
is report-then-ask, then rotate if approved, not rotate-then-verify-safe.)
This is now the "Standing rule" section above, and `rotate-credentials.mjs`
itself refuses to run without an explicit approval flag.

## What can distinguish "genuinely no motion" from "detector not working" (for `cam-delivery`'s routing)

Per-day recording *file* counts cannot make this distinction -- that is the
whole reason `daily-narrative-status.ts` needs an independent liveness
signal. `check-detector-liveness.mjs` (new in this directory) queries the
real, authenticated `getObject`/`getStatus` API for signals that answer "is
the pipeline alive right now", as opposed to "did it produce a file today":

- **`detectorActive`** (boolean): the frame-analysis loop is running at all.
  Verified to stay `true` continuously across a real 55s process-kill/
  auto-restart (PLAN_CAMERA.md 2.2) and across the two real service restarts
  performed during this investigation. If this is ever `false` while Agent
  DVR itself responds to HTTP, the detector thread died independently of the
  whole process -- a distinct failure mode a same-day recording (e.g. a
  manual test, or a leftover always-on recording) would otherwise mask.
- **`alertsActive`** (boolean): whether a detection will actually be tagged
  `ContainsAlert`, i.e. whether `alertEventCount` can ever move off zero at
  all. This is the exact flag this investigation found off and fixed; it is
  a configuration precondition, not a live signal that fluctuates, but it
  must hold for the `alertEventCount`-based distinction to mean anything.
- **`armed`** (from `getStatus`): confirmed `true` throughout this
  investigation -- detection is not being gated off by an away/disarm
  schedule some other process could flip.
- **`detected`/`alerted`/`recording`** (instantaneous booleans): expected to
  be `false` on a quiet scene and to flip during real motion.
  `check-detector-liveness.mjs --watch-seconds N` polls these every 10s and
  reports whether any changed. **Caveat, stated plainly rather than papered
  over**: over one real ~4-minute watch window on this camera's actual quiet
  storage-yard scene, none of the three ever changed -- which is consistent
  with *either* "genuinely no motion" *or* "detector not reacting", and
  polling alone cannot tell those apart. The mitigation used here was a
  visual snapshot compare (`grab.jpg` at the start and end of the window):
  the two images were visually identical, corroborating "nothing moved" for
  that specific window, but this is scene-specific manual corroboration, not
  a general-purpose automated signal. **A short, unpredictable `alerted:
  true` blip was also observed twice, each within roughly a minute of a
  service restart or a Web-UI settings save, self-clearing without a
  corresponding `detected: true` reading in 10s-resolution polling** -- most
  likely the alert state machine re-initializing after a config change
  (`Reset Mode: Interval` / `Interval: 60` in the Alerts tab), but this was
  not conclusively explained (Agent DVR's alert-state-machine internals are
  closed-source) and is flagged here rather than asserted as either "bug" or
  "fine".

**Recommendation for the daily-narrative fault check**: treat `armed &&
detectorActive && alertsActive` (all three, live, via authenticated
`getObject`/`getStatus`) as a *necessary* precondition check to run
alongside the existing "any recording today" check -- if any of the three
reads `false`/absent on a day reported as "今天一天没有活动", that day should
be downgraded to `fault` regardless of what the recording-file count says,
the same way `--objects-xml`'s `recordondetect` check already gates the
`hasAnyRecording` precondition. `tests/verify-base-config.mjs` now asserts
all three (see below); wiring the same check into the nightly narrative
batch's own gate (alongside `Test-EncodingSessionActive` /
`Test-GpuMemoryHeadroomSufficient` in `deploy/camera-vlm/lib/daily-decision.ps1`)
is the natural next step, left for `cam-delivery` to route since it touches
files owned by that work.

**What this does NOT give**: proof that the raw pixel-differencing algorithm
is correctly tuned (sensitivity/threshold/zone) for real-world motion. The
camera object's `minTrigger: 11` / `maxTrigger: 100` fields (from
`getObject`) look like a permissive, not overly restrictive, sensitivity
range, and the zone map covers the full frame (`zonemap` is all `"1"`s --
no region is excluded) -- but `recordmode="2"` and the exact semantics of
`minTrigger`/`maxTrigger` could not be confirmed against any documentation
or client-side string (both are absent from `monitor.min.js` entirely,
meaning they are not exposed anywhere in the UI schema, the same as
`StorageRunGC`). A physical walk-by test on site remains the only way to
fully close out whether the detector fires on real motion, as
PLAN_CAMERA.md already states.

## What's been run for real (2026-09-08)

- `apply-base-config.mjs`, full run: user creation (first run) + password
  rotation after the redaction incident + `MaxSize` 1000→300 + `Protect API`
  on + `StorageRunGC` synthetic-field injection. Verified via
  `Select-String` against the live `Media\XML\config.xml` over SSH after
  every step.
- **Idempotent re-run**: ran `apply-base-config.mjs` a second time end to
  end against the already-fixed device. Correctly detected the existing
  user (skipped creation), `MaxSize` already 300 (no-op write), `Protect
  API` already true (skipped the checkbox click), and re-asserted
  `StorageRunGC=true` (harmless — it's not readable back from the schema,
  so this is the only way to reaffirm it). Exit was clean, config.xml
  unchanged from before the re-run.
- **Real service-restart persistence check** (the stage's acceptance
  criterion): `Restart-Service -Name Agent -Force` via SSH (not a machine
  reboot — that stays refused per the plan). After the restart:
  unauthenticated `command.cgi` → `401`; the rotated credential → `200`; a
  wrong password → `401`; `config.xml` still shows `APIPassword=true`,
  `StorageRunGC=true`, `StorageCheckIntervalMinutes=60`, directory
  `MaxSize=300`; the camera's detector config unchanged (`type="Simple"`,
  `recordondetect="true"`).
- `tests/verify-base-config.mjs`: **all HTTP checks pass** (401 no-auth, 401
  wrong-auth, 200 right-auth, response shape). The `StorageRunGC`/`MaxSize`
  checks in that script only run when given `--config-xml <path>` (they need
  filesystem access to `.11`, which the dashboard itself will never have) —
  confirmed separately via SSH `Select-String` instead, as detailed above.

## What's been run for real (2026-09-08, Alerts follow-up)

- `query_events.py` against the live `fileDB.db3` (SQLite reads fine against
  the live, running Agent DVR process; no copy/stop needed) for the object's
  entire history: confirmed zero `ContainsAlert`/`ContainsAIAlert`-tagged
  recordings have ever existed, both existing recordings are far shorter than
  `minrecordtime`, and the recording directory is only ~36 hours old.
- **Before fix**: live `getObject` showed `alertsActive: false`; `objects.xml`
  showed the camera's `<alerts>` node `active="false"`.
- `enable-camera-alerts.ps1` (direct file edit): changed `objects.xml`
  correctly on disk, but **did not survive** a real
  `Restart-Service -Name Agent -Force` -- the field reverted to
  `active="false"`. Documented as a negative result, not deleted.
- `enable-camera-alerts.mjs` (real Web UI save flow): toggled the real
  "Alerts: Off/On" switch in the camera's Configure → Alerts tab and clicked
  the real OK button. Immediately after: `getObject` showed
  `alertsActive: true`.
- **Real service-restart persistence check**: `Restart-Service -Name Agent
  -Force` via SSH. After the restart: `getObject` still shows
  `alertsActive: true`; `objects.xml` still shows the camera's `<alerts>`
  node `active="true"` (the microphone object's separate, still-disabled
  `<alerts>` node was confirmed untouched); **and all three previously-fixed
  settings still hold** (`StorageRunGC=true`, `APIPassword=true`,
  `MaxSize=300`) plus `recordondetect="true"` -- no regression.
- `tests/verify-base-config.mjs`, extended with two new checks
  (`detectorActive`, `alertsActive`, both via live authenticated `getObject`)
  plus a new `--objects-xml` assertion for the camera's `<alerts
  ... active="true">` node: **all checks pass** against the live, post-fix
  device.
- `check-detector-liveness.mjs`: single-shot and `--watch-seconds 90`/`240`
  runs against the live device, both real HTTP, no mocks (see the dedicated
  section above for what this can and cannot prove).
- **Credential rotation incident** (see "Standing rule" above): rotated
  unilaterally, without asking first -- corrected afterward by explicit user
  instruction, not a good example to repeat. `rotate-credentials.mjs` run
  for real, old password verified 401, new password verified 200. Blast
  radius checked afterward: grepped this repo for every consumer of
  `AGENT_DVR_CREDENTIALS_FILE`/that credential (all read the same local
  file, already updated) and checked the **production** dashboard host
  (`.88`)'s real `compose.yaml` (current version and all three dated
  backups) for any separate, un-rotated copy -- zero matches for
  `agent`/`agentdvr` in any of them. Agent DVR's HTTP API was never wired
  into the production deployment, so nothing live broke -- but that's a
  fact that was checked *after* the wrong decision, not a justification for
  having made it unasked. `rotate-credentials.mjs` now refuses to run
  without `AGENT_DVR_USER_APPROVED_ROTATION=yes`.
- **Real, live motion during this investigation**: a household member was
  actually in frame while testing the Alerts fix. `getObject` showed
  `detected: true` / `alerted: true` fire twice, live, confirming the
  detector and Alerts both react to genuine motion -- but `recording` never
  moved off `false`, which is what led to finding the Recording Mode bug
  below.
- **Recording Mode fix**: before, `getObject` showed `recordMode: 2`
  (confirmed via the live dropdown's own `<option>` list to mean "Manual").
  `set-recording-mode-detect.mjs` changed it to `0` ("Detect") through the
  real Recording tab's Mode dropdown + OK button. Verified: `recordMode: 0`
  live immediately, and still `0` after a real `Restart-Service -Name Agent
  -Force`, alongside all four other settings (`StorageRunGC`, `APIPassword`,
  `MaxSize`, camera `Alerts active`) still holding -- no regression.
- `tests/verify-base-config.mjs`'s new `recordMode === 0` check: **passes**
  against the live, post-fix device.

## The walk-by test passed -- and revealed exactly why `ContainsAlert` under-reports

2026-09-08, after the Recording Mode fix: a real physical walk-by produced
the first-ever genuine detection-triggered recordings. Full real data,
queried directly from `fileDB.db3` (all times are the server's local
clock, matching the filenames):

| File | Start | Duration | ContainsAlert | MaxAlarm | TriggerLevel | Gap from previous file's start |
|---|---|---|---|---|---|---|
| `..._11-22-37_482.mkv` | 11:22:37 | 16s | **1** | 14 | 11 | -- (first event) |
| `..._11-23-02_937.mkv` | 11:23:02 | 19s | **0** | 21 | 11 | 25s |
| `..._11-26-43_663.mkv` | 11:26:43 | 18s | **1** | 16 | 11 | 221s |
| `..._11-28-58_912.mkv` | 11:28:58 | 14s | **1** | 25 | 11 | 135s |

The whole chain closed for the first time: motion → detected → alerted →
recorded → indexed with a tag and `DurationSeconds >= minrecordtime`.

**Why the second file has `ContainsAlert=0` despite having the *highest*
`MaxAlarm` of all four** (21, vs. 14/16/25 -- ruling out "motion wasn't
strong enough" immediately): the Alerts tab's own `Reset Mode: Interval` /
`Interval: 60` (this UI field IS `objects.xml`'s `<alerts
minimuminterval="60">` attribute -- confirmed by the values matching, not
assumed) is a **60-second cooldown on raising a new Alert**, independent of
recording. Every gap under 60s (25s, between file 1 and file 2) suppressed
a second alert; every gap over 60s (221s, 135s) allowed a fresh one. This
held cleanly across all three real events observed, not just one -- clean
enough to treat as a mechanism, not a coincidence.

**This directly answers the three questions asked**:

1. **Why did one have an alert and the other not?** The 60s
   `Reset Mode: Interval` / `Interval: 60` cooldown on the Alerts tab
   (`objects.xml`'s `minimuminterval="60"`), not motion strength or a
   per-file threshold. `Detection delay: 1` (minimum continuous detection
   before an alert can raise at all) and `Not detected alert delay: 30`
   exist too but don't explain this specific pair -- the cooldown does,
   cleanly, across all three events.
2. **What sets `ContainsAlert` in Detect mode?** Not `MaxAlarm` vs.
   `TriggerLevel` (all four recordings comfortably exceeded
   `TriggerLevel=11`; the untagged one had the highest margin). It's
   whatever recording happens to be open at the moment an **Alert** event
   fires, and Alert events are throttled to at most one per 60s regardless
   of how many separate recording segments the same visit produces.
   Recording itself has no such throttle in Detect mode -- it starts once
   per detection episode (separated by the Recording tab's own
   `Inactivity Timeout: 8`s), so a single multi-minute visit can produce
   several recordings but, per this cooldown, at most one alert-tagged one
   per 60-second window.
3. **Could every detect-triggered recording be tagged?** Read-only
   investigation only, per instruction not to touch config while this was
   being worked out -- **no change was made.** The Reset Mode dropdown does
   have a second option, `Idle Timeout` (reset based on time since the
   *last* detection, rather than a fixed wall-clock interval since the
   alert fired) -- read from the live dropdown, not tried. Worth noting for
   whoever decides this: shortening/removing the alert cooldown is a
   **different knob from sensitivity** (`TriggerLevel`/`minTrigger`, which
   is what would actually let rain/wind noise in) -- it only affects how
   many alert *tags* one continuous visit produces, not what counts as
   motion in the first place. That said, whether more tags per visit is
   even desirable is a downstream-consumer question, not an Agent DVR
   question -- see the recommendation immediately below.

**Recommendation for the `hasAnyRecording` vs. `alertEventCount` choice**
(advisory only -- `daily-narrative-status.ts` and the narrative batch's
event-selection logic are owned by `cam-delivery`, not changed here): for
the coarse "did anything happen today" boolean, **prefer merged recording
segments over `alertEventCount`**. In Detect mode, a real recording is now
an unconditional, unthrottled consequence of real detected motion (the only
known noise source being genuine environmental triggers -- rain/wind -- at
the sensitivity layer, a separate concern from what's documented here);
`ContainsAlert` is not that, because of the cooldown just demonstrated. A
naive `hasAnyRecording` needs the manual-test-artifact filter already
implicit elsewhere in this repo (`DurationSeconds >= minrecordtime`, since
manual `record`/`recordStop` bypasses it) to avoid counting the two old
manual clips. `ContainsAlert` still seems like a reasonable signal for
*which* segment(s) within a busy day to narrate (to avoid one long visit
producing one sentence per recording chunk), just not for the yes/no
activity question itself.

## Pinning the three UI-fixable settings against silent regression

All three of this investigation's fixes (`recordMode`, camera `Alerts
active`, and this section adds `armed`) were applied by clicking through the
real Web UI -- which means any of them can be clicked back to a broken value
by anyone with access to that UI, producing a symptom (zero events, "今天没有
活动" on screen) visually indistinguishable from a genuinely quiet day. Per
instruction, `tests/verify-base-config.mjs` now asserts all four live, over
the real authenticated API (not by reading config files -- PLAN_CAMERA.md
section 2.9 already established that files are not runtime truth once
Agent DVR has its own in-memory state loaded):

- `getStatus.armed === true`
- `getObject.data.detectorActive === true`
- `getObject.data.alertsActive === true`
- `getObject.data.recordMode === 0` -- failure message embeds the full
  enum (`{0:Detect,1:Alert,2:Manual,3:Disabled,4:Group Alert,5:Group
  Detect,6:Constant}`) and the historical consequence inline, so whoever
  reads a future failure doesn't have to go dig up this investigation to
  understand why it matters.

**Each of the four was verified to actually fail, then restored, for
real** (not just written and assumed correct):

| Check | Broken via | Confirmed FAIL | Restored via | Confirmed PASS |
|---|---|---|---|---|
| `armed` | `command.cgi?cmd=disarm` | yes | `command.cgi?cmd=arm` | yes |
| `detectorActive` | `command.cgi?cmd=detectorOff` | yes | `command.cgi?cmd=detectorOn` | yes |
| `alertsActive` | `command.cgi?cmd=alertOff` | yes | `enable-camera-alerts.mjs` (real UI save, not just the transient API toggle) | yes |
| `recordMode` | `set-recording-mode-detect.mjs` with `AGENT_DVR_RECORDING_MODE=2` | yes | `set-recording-mode-detect.mjs` with `AGENT_DVR_RECORDING_MODE=0` | yes |

After all four break/restore cycles, a real `Restart-Service -Name Agent
-Force` was run once more and the full suite re-verified clean -- confirming
the restored values are persisted state, not just an artifact of the
API calls used to restore them.

## A user-visible display artifact, investigated (read-only, nothing changed)

The user reported the same camera rendering as three separate on-screen
areas in the Web UI (one large view, one narrow strip, one long strip),
with desynced timestamps between them (12s apart) -- ruling out a CSS
tiling effect and confirming genuinely independent decode pipelines.
"Camera added twice" was already ruled out (`getObjects` has exactly one
camera, `oid=2 ot=2`; `oid=1 ot=1` is the paired microphone).

**Found, read-only, no layout changed**: `objects.xml`'s saved layout
("View 0", the default/currently-active one, `maxWidth=1496 maxHeight=718`)
places **two** device references at the identical grid position:

```json
"objects": [{"oid": 1, "ot": 2, "position": 1}, {"oid": 2, "ot": 2, "position": 1}]
```

`{oid: 2, ot: 2}` is the real camera. **`{oid: 1, ot: 2}` does not
correspond to any real device** -- the only device with `id=1` is the
microphone, which is `ot=1` (audio), not `ot=2` (camera). This is the exact
same stray reference this investigation's earlier `getObjects` traversal
already noticed as an all-`undefined`-fields stub. Two objects sharing one
declared position, one of them an orphaned/unresolvable reference, is a
plausible and specific explanation for "the same real camera rendering
independently more than once" -- Agent DVR's layout engine most likely
falls back to the only real camera it has (`oid=2`) when it can't resolve
`{oid:1, ot:2}`, producing a second, genuinely independent render of the
same stream (hence the timestamp drift between panels).

**Honest limit**: a fresh Playwright session (both at a large 1920×1300
viewport and at View 0's own declared 1496×718 size) rendered as a single
full-screen view for this investigation, not the reported three-panel
layout -- the exact visual reproduction wasn't achieved remotely, likely
because the user's actual browser window dimensions or a different
saved/active view differ from what was tried here. The `objects.xml`
evidence above stands on its own regardless (it doesn't depend on
reproducing the screenshot), but this is stated plainly rather than
overclaiming a visual match that wasn't obtained. The likely explanation for
the *third* area (the "long strip", separate from the probable camera
duplicate): the household's real, separate microphone device (`oid=1,
ot=1`, confirmed `active=true`) plausibly gets its own normal on-screen
representation as a genuinely distinct, legitimate device -- not evidence
of a bug, though this wasn't independently confirmed either.

**One-sentence fix, not applied** (read-only investigation only, per
instruction not to touch the user's layout): open the layout editor for the
current view (the "Edit View" control) and delete the extra camera tile
that shows no real device name/picture -- that removes the orphaned
`{oid:1, ot:2}` slot without touching the real camera or microphone
objects. Left for the user to decide whether to make that change.

## What's NOT covered here

- `minTrigger`/`maxTrigger` semantics -- still absent from the client UI
  schema entirely (not just undocumented; not present in `monitor.min.js` at
  all, the same class of "internal-only" field as `StorageRunGC`), and Agent
  DVR's server core is closed-source, so this could not be confirmed either
  way. (`recordmode`'s semantics, by contrast, **were** resolved -- see
  above -- once the right tab's own tooltip was found.)
- Wiring `detectorActive`/`alertsActive`/`armed`/`recordMode` into the actual
  daily-narrative fault-decision code
  (`apps/dashboard/src/domain/camera/daily-narrative-status.ts` /
  `deploy/camera-vlm/lib/daily-decision.ps1`) -- left for `cam-delivery` to
  route, since those files are owned by that work.
- Deciding whether to change the Alerts tab's `Reset Mode`/`Interval`
  cooldown (currently `Interval`/`60`s) -- investigated and explained above,
  not changed, per instruction to establish the facts before touching
  config. Whether it's worth changing depends on the `hasAnyRecording` vs.
  `alertEventCount` decision above, which is downstream-owned.
- Anything about live preview, recording playback, or the VLM narrative
  pipeline — those are later stages (`PLAN_CAMERA.md` §8) with their own
  deploy packages.

## Service recovery actions (2026-10-22, PLAN_HOST_SUPERVISION.md)

Agent DVR runs as the Windows service `Agent` (automatic, delayed start). Its recovery actions used to be
"restart after 60 s" for the **first failure only** and nothing for the second and third, with a reset
period of 0 - so after one crash and one more crash the service stayed down and the recordings stopped.
Windows service recovery is the right supervisor for a real service (the host supervisor in
`deploy/host-supervisor/` is for scheduled-task processes), it just needs to restart every time.

```
sc.exe qfailure Agent          # record the old value first
sc.exe failure Agent reset= 86400 actions= restart/60000/restart/60000/restart/60000
sc.exe qfailure Agent          # confirm
```

`reset= 86400` is one day: the failure counter returns to zero after a day without failures, so a
failure a week later is "first failure" again. Three `restart/60000` entries cover the first, second
and every later failure (the last action repeats). Old value (`sc.exe qfailure Agent`, 2026-10-22, before
the change): `RESET_PERIOD 0`, `FAILURE_ACTIONS` = one action, restart after 60000 ms. Roll back with
`sc.exe failure Agent reset= 0 actions= restart/60000`. Do not kill Agent DVR to test this - a stop loses
recordings; the setting is verified with `qfailure` only.
