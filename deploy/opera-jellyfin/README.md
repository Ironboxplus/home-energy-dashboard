# opera-jellyfin: Jellyfin as the 戏曲 demo's metadata/progress source

PLAN_GO2RTC_DATA.md §0.3④/§3.1. Jellyfin here does exactly one job: catalog
(titles/genres/overview/progress) and Trickplay generation for the 戏曲 demo
library. **It never serves a video byte, a poster image, or a Trickplay tile
to the browser or to `.88` directly** -- all of that goes over go2rtc's own
`internal/datasession` module (the same PeerConnection/DataChannel machinery
the camera timeline uses), which reads Jellyfin's anonymous image endpoint
and Trickplay files on `.11`'s own loopback/filesystem, never forwarding
Jellyfin's own address or API key to anything outside `.11`.

## Status as of 2026-09-26

**Material only -- none of this has been run on `.11` yet.** Jellyfin is not
installed (`D:\opera` does not exist, confirmed in PLAN_GO2RTC_DATA.md §0.2's
own investigation). The three scripts here are the deliverable; running them
is PLAN_GO2RTC_DATA.md §3.2 step 2, gated on the user confirming a Jellyfin
Windows portable zip has been downloaded. **After they are actually run once,
this README's "Verify" section below needs the real version number, the real
admin `userId`, and the real library scan result filled in** -- the same
discipline `ENV.md` §5.6.0 already states for this whole area.

## Order

1. `install-jellyfin.ps1 -ZipPath <downloaded zip> -RunAsUser <account>` --
   extracts the portable build, writes `network.xml`/`encoding.xml`
   (loopback-only + NVENC via the bundled `jellyfin-ffmpeg`), registers and
   starts the `OperaJellyfinRuntime` scheduled task.
2. `bootstrap-jellyfin.ps1` -- drives the one-time startup wizard, creates the
   "戏曲" library at `D:\opera` with Trickplay extraction on, mints this
   dashboard's own API key.
3. `prepare-demo-library.ps1` -- copies the three real demo clips
   PLAN_GO2RTC_DATA.md §0.2 already found on `.11` (`E:\vid\TS1.mp4` -> 京剧,
   `E:\vid\LSMVLV.mkv` -> 豫剧, the third `.mkv` in `E:\vid` -> 河北梆子) into
   the library with a minimal NFO each, then triggers a library scan.
4. `deploy/camera-go2rtc/README.md`'s own "§6. frp: opera-jellyfin
   proxy/visitor" section -- add the STCP proxy on `.11`'s existing camera
   frpc and the matching visitor on `.88`'s frpc, restart both.
5. `.88`'s own secret + env (see "`.88` secret" below).

Each script is independently idempotent (re-running any one of them after a
partial failure does not duplicate the scheduled task, the library, the API
key, or a demo clip) -- see each script's own header for exactly how.

## Verify

After all three scripts have run and the frp tunnel is up, from `.88`:

```bash
curl -sS http://192.168.48.1:8096/health                       # expect: Healthy
curl -sS -H "X-Emby-Token: $(cat /path/to/dashboard-api-key)" \
  'http://192.168.48.1:8096/Items?Recursive=true&IncludeItemTypes=Movie,Video,Episode'
# expect: a JSON envelope listing the three demo clips, one per genre folder
```

Then, once `OPERA_JELLYFIN_*` is configured on the dashboard (below):
`GET /api/v1/opera/catalog` should return three categories (京剧/豫剧/河北梆子),
one item each, with no `Path` field anywhere in the response (contracts/opera.ts
strips it -- src/server/opera/jellyfin-client.ts never even reads it back out
in a form that could leak).

**Fill in here, after a real run:** Jellyfin version actually installed, the
admin `userId` `bootstrap-jellyfin.ps1` prints, and whether the library scan
found all three clips on the first pass or needed a manual `/Library/Refresh`
retry.

## Rollback

Everything here is additive and self-contained under `C:\tools\jellyfin`,
`C:\ProgramData\jellyfin-opera`, and `D:\opera` -- nothing this installs
touches an existing task, process, or file belonging to PeachObj, the camera
pipeline, or Agent DVR.

```powershell
Stop-ScheduledTask -TaskName OperaJellyfinRuntime
Disable-ScheduledTask -TaskName OperaJellyfinRuntime
```

Leave `C:\tools\jellyfin`, `C:\ProgramData\jellyfin-opera`, and `D:\opera` on
disk -- there is no shared-credential concern the way
`deploy/camera-go2rtc/README.md`'s agent-retirement section has to reason
through, because nothing about this install was ever wired into anything
this dashboard's own env already depended on before this change (`OPERA_JELLYFIN_*`
is new configuration, not a replacement for an existing key). Delete the
three directories and `Unregister-ScheduledTask -TaskName OperaJellyfinRuntime`
only once a human has explicitly decided the demo is being torn down for
good, same as `camera-media-agent`'s own "not part of this procedure" note.

## Secrets and their ACLs

Unlike `D:\`/`E:\` (exFAT, no ACL support at all -- `ENV.md` §5.6.1), `C:\` is
NTFS, so these ARE real, enforced restrictions, not just written intentions:

| File | Contents | ACL |
| --- | --- | --- |
| `C:\ProgramData\jellyfin-opera\private\admin.txt` | Jellyfin admin password | `icacls` restricted to `SYSTEM`+`Administrators` |
| `C:\ProgramData\jellyfin-opera\private\dashboard-api-key.txt` | This dashboard's own Jellyfin API key | same |
| `C:\ProgramData\jellyfin-opera\private\admin-user-id.txt` | Admin `userId` (not secret -- Jellyfin has no concept of a non-admin service account for the catalog/progress calls this dashboard makes) | same, for consistency only |

## `.88` secret

`src/server/opera/jellyfin-client.ts` reads:

| Env var | Production value |
| --- | --- |
| `OPERA_JELLYFIN_URL` | `http://192.168.48.1:8096` (the frp STCP visitor's bind address, not `.11`'s own address -- `.88` never learns `.11`'s real IP for this any more than it does for the camera) |
| `OPERA_JELLYFIN_API_KEY_FILE` | `/run/secrets/opera_jellyfin_api_key` (docker secret, wired in `deploy/dashboard/compose.yaml`) |
| `OPERA_JELLYFIN_USER_ID` | the admin `userId` `bootstrap-jellyfin.ps1` printed |
| `OPERA_JELLYFIN_LIBRARY_ROOT` | `D:\opera` |

Copy `dashboard-api-key.txt`'s contents (not the file itself -- it stays on
`.11`, NTFS-ACL'd) into the host file `deploy/dashboard/compose.yaml`'s
`opera_jellyfin_api_key` secret already points at:
`/srv/home-energy/private/opera_jellyfin_api_key`, uid 1000, mode `0400`
(same convention every other per-service secret in that compose file uses).
There is no automated way to copy a secret from a Windows host's NTFS ACL'd
file to a Linux host's uid/mode-restricted one that does not itself become a
new place the secret sits in the clear even briefly (a copy-paste through a
terminal is what this repo already does for every other cross-host secret
here) -- do it by hand, over the existing SSH access to both hosts, and
overwrite rather than append if the file already exists from a prior attempt.
