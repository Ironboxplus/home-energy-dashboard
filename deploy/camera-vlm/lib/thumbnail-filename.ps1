# Pure filename computation for the one evidence frame persisted per
# narrated event (PLAN_CAMERA.md §5.6: "叙事要能和依据的帧对上"). Kept as its
# own dependency-free function -- no file I/O -- for the same testability
# reason as lib/daily-decision.ps1: the actual Copy-Item call in
# run-narrative-batch.ps1 is a single stdlib line and does not need its own
# wrapper, but getting the *name* right (stable, collision-free, no
# Windows-illegal path characters) is exactly the kind of thing worth a real
# test rather than trusting by inspection.
function Get-EventThumbnailFilename {
  param(
    [Parameter(Mandatory = $true)][int]$ObjectId,
    [Parameter(Mandatory = $true)][string]$EventStartIso
  )
  # ':' is illegal in a Windows filename outright; '.' is legal but the ISO
  # timestamp's own milliseconds separator ("...00.000Z") would otherwise
  # collide visually with the ".jpg" extension. Both replaced with '-'.
  # Collision-free by construction, not by convention: (object_id,
  # event_start) is already camera_event_narrative's own UNIQUE constraint
  # (apps/dashboard/migrations/0010_camera_narrative.sql), so two different
  # events can never compute the same name here.
  return "$($ObjectId)_$($EventStartIso -replace '[:.]', '-').jpg"
}
