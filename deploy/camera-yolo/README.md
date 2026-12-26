# camera-yolo

Yellow marks for the home camera: YOLO11n finds people in the NVR recordings on `.11`, and `.88` draws the
marks on the timeline bars and pops a toast (docs/plans/PLAN_CAM_YOLO.md). Only people: `person`,
`person_linger` (>= 60 s) and `person_night` (overlaps 22:00-06:00 Shanghai). Vehicles are out by the user's decision.

```
fileDB.db3 (read-only) -> yolo_marker.py -> samples.db (every sampled frame + person detections, raw conf >= 0.30)
                              |  yolo_core.build_marks (pure; always recomputed from samples.db)
                              |-> <thumbnail-dir>\yolo_2_<iso>.jpg   (1920x1080 JPEG q80, yellow boxes)
                              `-> PUT /api/v1/camera/detections       (replaces one Shanghai day)
```

## Files

| File | |
|---|---|
| `yolo_core.py` | pure: letterbox, output decode, NMS, `build_marks`, reasons, day attribution, signature |
| `yolo_marker.py` | the resident worker (discovery, NVDEC decode, DirectML inference, marks, mark frames, PUT, GPU-contention listener) |
| `install-yolo-task.ps1` | scheduled task `CameraYoloMarker`: starts `../host-supervisor/supervise-process.ps1`, which runs `yolo_marker.py` directly and restarts it (`run-yolo-marker.ps1` was removed 2026-10-21) |
| `pyproject.toml`, `uv.lock` | uv project: `numpy`, `Pillow`, `onnxruntime-directml==1.24.4` (Windows only) |
| `tests/test_yolo_core.py` | white-box, constructed inputs, no model or ffmpeg |
| `tests/test_yolo_pipeline.py` | grey-box: real ffmpeg + real ONNX on DirectML + real clips + real SQLite + a real local HTTP server |
| `tests/golden_check.py` | numpy letterbox/decode/NMS vs ultralytics on real frames (needs ultralytics; not a deploy dependency) |

## Configuration that was measured, not guessed (Phase 0 / 0b)

- **Model** `yolo11n_736x1280.onnx`, rect input 736x1280, opset 17, no NMS, SHA-256
  `13e3ffae7dedc2263ac583c1311cce7b299fba2e72b0cd54f5d41ad2f1b18ab7`. Built from Ultralytics 8.4.174
  `yolo11n.pt` (SHA-256 `0ebbc80d4a7680d14987a577cd21342b65ecfd94632bd9a8da63ae6417644ee1`) with
  `YOLO(...).export(format="onnx", imgsz=[736,1280], opset=17, nms=False, simplify=True)`. The model is not in git.
  1088x1920 was measured and rejected: yolo11n is trained at 640 and loses people there.
- **Runtime** DirectML. `session.get_providers()[0]` must be `DmlExecutionProvider` or the process exits 2:
  there is no silent CPU fallback (`--provider cpu` is an explicit developer opt-in).
- **Decode** NVDEC (`-hwaccel cuda`, `scale_cuda` to 1280x720). A segment can open mid-GOP: its first ~1.7 s have no
  reference frames and decode to green (NVDEC) or grey (CPU). The marker probes the first keyframe and starts there.
  If NVDEC yields nothing for a segment it retries that segment once on the CPU.
- **Sampling** 2 fps. If the 3-segment mean drops under `--min-realtime` (default 2x real time) it falls back to
  `--fallback-fps` (default 1, 0 disables) and logs it; it returns once 10 segments show 1.5x headroom.
- **Mark frame** one separate 1920x1080 decode at the mark's `instant`, the 720p boxes scaled onto it, JPEG q80
  (about 250-450 KB). Existing files are never rewritten.
- **Thresholds** (`MarkConfig` in `yolo_core.py`): a frame has a person at conf >= 0.5; an episode starts on 2
  consecutive such frames (<= 3 s apart); it ends after 10 s without a person or at a recording gap; it only becomes a
  mark if its best conf is >= **0.6** (`peak_conf`, 0 = off; measured to lose no true-person clip and to remove the
  black-cat false mark at 640 rect). `person_linger` >= 60 s. Marks belong to the Shanghai day they start in; a day
  is computed from [00:00 - 2 h, next 00:00 + 1 h] so midnight-crossing episodes are whole.
- Every frame is stored, also the empty ones: "nobody there" and "no recording" are different things.

## Backlog pacing and the status heartbeat

- **Pacing** The catch-up of old recordings ran at ~10x real time and starved the live stream (go2rtc: "output 632ms
  behind the camera"). `--backlog-max-realtime` (default 3, 0 = off) caps it: after a backlog segment of `v` seconds that
  took `w` seconds of work, the next backlog segment waits `v/3 - w`. A segment that closed within `--head-minutes`
  (default 10) is the live head and is never paced. The wait is `Event.wait` on the stop Event, in slices that end at the
  next discovery, so stop is immediate and a new head segment (always picked first) jumps ahead of an owed wait.
  Contention pause/resume is unchanged; pause time does not count as work.
- **Status** `PUT /api/v1/camera/detections/status` (same ingest token as the mark PUT) on every change of
  (state, mode, paused reason), at least every `--status-interval` seconds (default 30, 0 = off), and once more on exit.
  Body: `state` running|paused|idle, `paused_reason` ("直播优先" while contended), `mode` head|backlog,
  `backlog.oldest_instant` (the oldest segment processed so far) + `backlog.remaining`, `fps`, `realtime_x` (mean of
  the last 3 segments' video seconds per second of *work*, so it can exceed the cap), `updated_at`. No paths, no tokens.
  The dashboard calls it online while the last heartbeat is <= 45 s old by its own clock.

## GPU contention

go2rtc only knows one `gpu_contention_url` and it is the narrator's. The narrator forwards each push, unchanged, on a
background thread when started with

    --forward-contention-url http://127.0.0.1:8738/gpu-contention

(`live_narrator.py`, `ContentionForwarder`; a dead target never affects the narrator). The marker listens on
`127.0.0.1:<--listen-port>` (default 8738). On `contended: true` it finishes the current frame, kills ffmpeg, stops
inference and waits on an Event; on `contended: false` it resumes at the next unread frame. Event driven, no polling.
Without the forwarder the marker still runs; it just never yields. Measured with the heaviest config (1088x1920 + CUDA +
NVDEC) at full speed: no dropped frames on a 480 or a 1080 live viewer and no contention push from go2rtc.

## Install (on `.11`; the deployment is a separate approved step)

1. Copy this folder to `D:\tools\camera-yolo\`, the model to `D:\tools\camera-yolo\models\`.
2. `cd D:\tools\camera-yolo` then `D:\tools\uv\bin\uv.exe sync --frozen` (python 3.11; never the global `py -3.11` site-packages).
3. Deploy the narrator with `--forward-contention-url http://127.0.0.1:8738/gpu-contention` (see above).
4. `powershell -NoProfile -ExecutionPolicy Bypass -File install-yolo-task.ps1 -RunAsUser cyk -DashboardBaseUrl https://home.example.com`
5. Logs: `D:\tools\camera-yolo\work\marker.err-<launch time>.log` (one file per launch; supervisor log next to it). The ingest token file is read by the program only and never printed.
6. Rollback: `install-yolo-task.ps1 -Uninstall`. Delete `D:\tools\camera-vlm\thumbnails\yolo_*.jpg` if wanted; nothing else was touched.

First start catches up from `--since` (default 2026-09-11) newest first: about 21,000 segments, at ~9x real time that is
on the order of half a day of NVDEC + DirectML work. New segments always go first.

## Tests

White-box (no model, no ffmpeg), anywhere:

    cd deploy/camera-yolo
    uv sync --frozen && uv run python -m unittest tests.test_yolo_core

Grey-box, on `.11` against the real clips (they never leave `.11`):

    set YOLO_TEST_CLIPS=D:\tools\camera-yolo-dev\clips
    set YOLO_TEST_MODEL=D:\tools\camera-yolo-dev\yolo11n_736x1280.onnx
    python -m unittest tests.test_yolo_pipeline

Without the clips the grey-box module skips.

## License

Ultralytics YOLO is AGPL-3.0. This is home use and is not distributed.
