"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Pause, Play as PlayIcon, RotateCw } from "lucide-react";
import { MseStreamPlayer, preferredVariant } from "@/features/camera/playback/mse-stream-player";
import { useVideoSound } from "@/features/camera/use-live-sound";
import { CameraPlaybackToolbar } from "@/features/camera/components/camera-playback-toolbar";
import { Badge } from "@/components/ui/badge";
import { DEFAULT_PLAYBACK_SPEED, streamPlanFor, type PlaybackSpeed } from "@/domain/camera/playback-speed";
import { itemRunOffsets, newStreamClock, partOnRun, runSecondsAt, streamStartAt, withPart, type StreamClock, type StreamStart } from "@/domain/camera/stream-clock";
import { buildVisitRun, nextVisitNotice, runStartPosition, runVisitIndexAt, visitTimelineOf, type VisitRun } from "@/domain/camera/visit-run";
import { fractionAlongQuarterTurnedBar, useCameraFullscreen } from "@/features/camera/hooks/use-camera-fullscreen";
import { Button } from "@/components/ui/button";
import { CameraPlaybackGpuSlot } from "@/features/camera/components/camera-playback-gpu-chip";
import { useGpuStream, useTabVisible } from "@/features/camera/use-gpu-stream";
import { motionTransition } from "@/components/motion/transitions";
import { describePlaybackFailureAt, describePlaybackLoadStep, viewOnPlaybackRestart, type PlaybackLoadStep } from "@/domain/camera/media-loading-status";
import type { StreamVariant } from "@/domain/opera/protocol";
import type { CameraDetectionMark } from "@/contracts/camera-detections";
import { markAtVisitSecond, markReasonLine, marksOnVisitTimeline } from "@/domain/camera/detection-marks";
import { formatRecordingClock, locateInVisit, recordingInstantAt, visitSecondsAt, type VisitPosition, type VisitTimeline } from "@/domain/camera/visit-playback";
import { MediaLoadingStatus } from "@/features/camera/components/media-loading-status";
import { Slider, SliderControl, SliderIndicator, SliderThumb, SliderTrack } from "@/components/ui/slider";
import { useDaySession } from "@/features/camera/day-session";

/** How often the progress bar reads the player's clock while playing. */
const POSITION_POLL_MS = 250;
/** How long the 「下一次来访」 hint stays on the picture. */
const NEXT_VISIT_HINT_MS = 2_000;

type View =
  | { readonly kind: "connecting"; readonly step: PlaybackLoadStep; readonly startedAt: number }
  | { readonly kind: "playing" }
  | { readonly kind: "ended" }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "failed"; readonly message: string };

/** What the server's (or the player's) error code says to the viewer; other codes show the player's own message. */
const STREAM_ERROR_VIEW: Record<string, View> = {
  not_found: { kind: "refused", message: "这段录像已经被录像机清理，或者还在写入。" },
  busy: { kind: "refused", message: "家里的电脑正忙，请稍后再试。" },
  closed: { kind: "failed", message: "和家里的电脑连不上，暂时无法播放。" },
  timeout: { kind: "failed", message: "这段录像未能在合理时间内出现画面。" },
};

/**
 * Plays a visit and the later visits of its day as ONE stream (PLAN_ONDEMAND_PLAYBACK.md): the server reads the
 * files in order over the day's data connection and the browser plays them in a MediaSource (MseStreamPlayer).
 * The progress bar shows the visit being played; the stream clock (stream-clock.ts) turns the video's media time
 * into a place on the run, and onVisitChange tells the timeline when the picture moves into a later visit.
 * A seek or a change of speed starts a new stream at that place.
 */
export function CameraPlaybackPlayer({ visit, visits, startAtMs, initialSpeed = DEFAULT_PLAYBACK_SPEED, onSpeedChange, onPositionChange, onClose, onVisitChange, marks = [], reducedMotion = false }: {
  /** The visit the viewer picked: playback begins here. */
  visit: { readonly start: number; readonly end: number };
  /** Every recorded visit of the loaded day, any order; playback continues into the later ones. Only `visit` when absent. */
  visits?: readonly { readonly start: number; readonly end: number }[];
  /** Told the start of a later visit when the picture moves on into it. */
  onVisitChange?: (visitStart: number) => void;
  /** The day's yellow marks (PLAN_CAM_YOLO.md §5.4): the ones inside the visit being played are drawn on the progress bar. */
  marks?: readonly CameraDetectionMark[];
  /** A moment inside the visit to begin at; the visit's first frame when absent. Read once, when the player opens. */
  startAtMs?: number;
  initialSpeed?: PlaybackSpeed;
  /** Remember the viewer's choice when the day timeline opens another recording. */
  onSpeedChange?: (speed: PlaybackSpeed) => void;
  /** Capture time of the playhead, for the day's timeline. */
  onPositionChange?: (instantMs: number) => void;
  onClose?: () => void;
  reducedMotion?: boolean;
}) {
  const daySession = useDaySession();
  // The visit this player opened on: the run starts here, whatever visit the picture has moved on to.
  const [origin] = useState(visit);
  const startAtRef = useRef(startAtMs);
  const [visitHint, setVisitHint] = useState<string | null>(null);
  const onVisitChangeRef = useRef(onVisitChange);
  onVisitChangeRef.current = onVisitChange;
  const onPositionChangeRef = useRef(onPositionChange);
  onPositionChangeRef.current = onPositionChange;
  // The visit last reported to the timeline, as an index into the run.
  const reportedVisit = useRef(0);
  const video = useRef<HTMLVideoElement>(null);
  const player = useRef<MseStreamPlayer | null>(null);
  const variant = useRef<StreamVariant>("h264");
  const stream = useRef<{ clock: StreamClock; start: StreamStart; offsets: readonly number[]; variant: StreamVariant; streamSpeed: number } | null>(null);
  const [view, setView] = useState<View>({ kind: "connecting", step: "opening-channel", startedAt: Date.now() });
  const [paused, setPaused] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const [speed, setSpeed] = useState<PlaybackSpeed>(initialSpeed);
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const [usesGpu, setUsesGpu] = useState(false);
  const [hasAudio, setHasAudio] = useState(false);
  const tabVisible = useTabVisible();
  const gpu = useGpuStream(usesGpu && tabVisible);
  const fullscreenContainerRef = useRef<HTMLDivElement>(null);
  const fullscreen = useCameraFullscreen(fullscreenContainerRef, video);

  // The origin visit and every later one of the day, laid end to end (visit-run.ts).
  const run: VisitRun = useMemo(
    () => buildVisitRun(daySession.session?.entries ?? [], (visits ?? [origin]).filter((candidate) => candidate.start >= origin.start)),
    [daySession.session, visits, origin],
  );
  const runRef = useRef(run);
  runRef.current = run;
  const timelineRef = useRef<VisitTimeline>(run.timeline);
  timelineRef.current = run.timeline;

  // `position` is seconds on the run's clock; the bar shows the visit it falls in.
  const [position, setPosition] = useState(0);
  const positionRef = useRef(0);
  positionRef.current = position;
  const [scrubPreview, setScrubPreview] = useState<number | null>(null);
  const [seekTarget, setSeekTarget] = useState<{ readonly seconds: number; readonly startedAt: number } | null>(null);
  const visitIndex = runVisitIndexAt(run, position);
  const currentVisit = run.visits[visitIndex] ?? null;
  const visitOffset = currentVisit?.offsetSeconds ?? 0;
  const visitTimeline = useMemo(() => visitTimelineOf(run, visitIndex), [run, visitIndex]);

  /** The timeline is told of a later visit once, when the picture reaches it. */
  const followVisitAt = useCallback((runSeconds: number) => {
    const index = runVisitIndexAt(runRef.current, runSeconds);
    if (index === reportedVisit.current) return;
    reportedVisit.current = index;
    const next = runRef.current.visits[index];
    if (!next) return;
    onVisitChangeRef.current?.(next.start);
    setVisitHint(nextVisitNotice(next.start));
  }, []);

  useEffect(() => {
    if (visitHint === null) return;
    const timer = window.setTimeout(() => setVisitHint(null), NEXT_VISIT_HINT_MS);
    return () => window.clearTimeout(timer);
  }, [visitHint]);

  /** A new stream from run position `at` at `nextSpeed`: go2rtc carries it on into every later file of the day without a break. */
  const begin = useCallback((at: VisitPosition, nextSpeed: PlaybackSpeed) => {
    const videoEl = video.current;
    const start = streamStartAt(timelineRef.current, at);
    if (!player.current || !videoEl || !start) return;
    const plan = streamPlanFor(nextSpeed, variant.current);
    stream.current = { clock: newStreamClock(timelineRef.current, start, plan.streamSpeed), start, offsets: itemRunOffsets(timelineRef.current, start), variant: plan.variant, streamSpeed: plan.streamSpeed };
    const startedAt = visitSecondsAt(timelineRef.current, at.index, at.fileSeconds);
    setPosition(startedAt);
    const instant = recordingInstantAt(timelineRef.current, startedAt);
    if (instant !== null) onPositionChangeRef.current?.(instant);
    reportedVisit.current = runVisitIndexAt(runRef.current, startedAt);
    setUsesGpu(plan.variant === "h264");
    // Muted is what lets play() start without a fresh gesture; useVideoSound unmutes it.
    videoEl.muted = true;
    videoEl.defaultPlaybackRate = plan.playbackRate;
    // From 「已播完」 the screen says at once that a new stream is loading (改倍速, 从头再看, a seek after the end).
    setView((current) => viewOnPlaybackRestart(current, Date.now()));
    player.current.restart({ key: start.key, follow: true, startMs: start.startMs, variant: plan.variant, speed: plan.streamSpeed });
    videoEl.playbackRate = plan.playbackRate;
    void videoEl.play().catch(() => undefined);
  }, []);

  const fail = useCallback((code: string, message?: string) => {
    setSeekTarget(null);
    setScrubPreview(null);
    setView(STREAM_ERROR_VIEW[code] ?? { kind: "failed", message: describePlaybackFailureAt("awaiting-first-frame", message ?? "") });
  }, []);

  // Start (and restart on refresh, or the day connection coming up).
  const sessionStatus = daySession.status;
  const session = daySession.session;
  const hasParts = run.timeline.parts.length > 0;
  useEffect(() => {
    const videoEl = video.current;
    if (sessionStatus === "connecting" || sessionStatus === "idle") {
      setView({ kind: "connecting", step: "opening-channel", startedAt: Date.now() });
      return;
    }
    if (sessionStatus === "failed" || !session || !videoEl) {
      setView(STREAM_ERROR_VIEW.closed!);
      return;
    }
    if (!hasParts) {
      setView(STREAM_ERROR_VIEW.not_found!);
      return;
    }
    let cancelled = false;
    setView({ kind: "connecting", step: "awaiting-first-frame", startedAt: Date.now() });
    const mse = new MseStreamPlayer(videoEl, session, {
      onMime: (mime) => setHasAudio(mime.includes("mp4a")),
      onPart: (part) => {
        const current = stream.current;
        const timed = current ? partOnRun(timelineRef.current, current.start, part) : null;
        if (current && timed) current.clock = withPart(current.clock, timed);
      },
      onFirstFrame: () => { setView({ kind: "playing" }); setSeekTarget(null); setScrubPreview(null); },
      onEnded: () => { setPosition(timelineRef.current.totalSeconds); setView({ kind: "ended" }); },
      onError: (code, message) => {
        // This browser cannot take the original after all: the same moment again, transcoded.
        if (code === "unsupported" && variant.current === "copy") {
          variant.current = "h264";
          begin(locateInVisit(timelineRef.current, positionRef.current) ?? { index: 0, fileSeconds: 0 }, speedRef.current);
          return;
        }
        fail(code, message);
      },
    });
    player.current = mse;
    void preferredVariant().then((preferred) => {
      if (cancelled) return;
      variant.current = preferred;
      begin(runStartPosition(runRef.current, origin.start, startAtRef.current) ?? { index: 0, fileSeconds: 0 }, speedRef.current);
    });
    return () => {
      cancelled = true;
      mse.destroy();
      player.current = null;
      setPaused(false);
      setSeekTarget(null);
      setScrubPreview(null);
    };
    // refreshToken is a deliberate trigger: 刷新 rebuilds the player in place.
  }, [sessionStatus, session, hasParts, origin.start, begin, fail, refreshToken]);

  // A hidden tab stops asking for more.
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === "hidden") video.current?.pause(); };
    document.addEventListener("visibilitychange", hidden);
    return () => document.removeEventListener("visibilitychange", hidden);
  }, []);

  const playing = view.kind === "playing";
  // The bar is the visit the picture is in: its files' own time, from zero.
  const totalSeconds = currentVisit?.durationSeconds ?? 0;
  useEffect(() => {
    if (!playing || scrubPreview !== null || seekTarget !== null) return;
    const timer = window.setInterval(() => {
      const current = stream.current;
      const now = current && player.current ? runSecondsAt(current.clock, current.offsets, player.current.mediaSeconds()) : null;
      if (now === null) return;
      setPosition(now);
      followVisitAt(now);
      const instant = recordingInstantAt(timelineRef.current, now);
      if (instant !== null) onPositionChangeRef.current?.(instant);
    }, POSITION_POLL_MS);
    return () => window.clearInterval(timer);
  }, [playing, scrubPreview, seekTarget, followVisitAt]);

  // `seconds` is on the visit being played (the bar's clock); the run's clock is that plus the visit's start.
  const commitSeek = useCallback((seconds: number) => {
    if (view.kind !== "playing" && view.kind !== "ended") return;
    const at = locateInVisit(timelineRef.current, visitOffset + seconds);
    if (!at) return;
    setScrubPreview(seconds);
    setSeekTarget({ seconds, startedAt: Date.now() });
    begin(at, speed);
  }, [view.kind, visitOffset, speed, begin]);

  const togglePause = useCallback(() => {
    if (view.kind === "ended") {
      // 从头再看 plays the visit that ended the run again.
      begin({ index: runRef.current.visits[visitIndex]?.firstPart ?? 0, fileSeconds: 0 }, speed);
      return;
    }
    if (paused) {
      void video.current?.play();
      setPaused(false);
    } else {
      video.current?.pause();
      setPaused(true);
    }
  }, [paused, view.kind, visitIndex, speed, begin]);

  // The picture's own play/pause is the truth for the button: iOS's native
  // fullscreen player pauses the video by itself on the way out, and the
  // button must not keep offering 暂停 over a still picture.
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    const sync = () => { if (!element.ended) setPaused(element.paused); };
    element.addEventListener("play", sync);
    element.addEventListener("pause", sync);
    return () => {
      element.removeEventListener("play", sync);
      element.removeEventListener("pause", sync);
    };
  }, []);

  // Leaving fullscreen keeps playing what was playing (user, 2026-10-08:
  // 「退出全屏后应该保留播放状态」); a picture paused before going fullscreen stays paused.
  const playingWhenFullscreened = useRef(false);
  useEffect(() => {
    const element = video.current;
    if (fullscreen.isFullscreen) {
      playingWhenFullscreened.current = element !== null && !element.paused;
      return;
    }
    if (playingWhenFullscreened.current && element && element.paused && !element.ended) {
      void element.play().catch(() => undefined);
    }
    playingWhenFullscreened.current = false;
  }, [fullscreen.isFullscreen]);

  // In the app on an upright phone the fullscreen picture is turned a quarter
  // by CSS, and the slider reads clientX against its screen box -- across the
  // bar instead of along it (user, 2026-10-08: 「进度条拖动是反向的」). While
  // turned, the drag is measured here along the bar itself; the wrapper's
  // capture listeners keep it from reaching the slider (including its native
  // touchstart and its tap-commits-the-old-value click). Keys stay the slider's.
  const scrubWrapper = useRef<HTMLDivElement>(null);
  const scrubControl = useRef<HTMLDivElement>(null);
  const showControls = (view.kind === "playing" || view.kind === "ended") && totalSeconds > 0;
  useEffect(() => {
    const wrapper = scrubWrapper.current;
    if (!fullscreen.quarterTurned || !showControls || !wrapper) return;
    let pointerId: number | null = null;
    const secondsAt = (clientY: number) => {
      const control = scrubControl.current;
      return control ? fractionAlongQuarterTurnedBar(clientY, control.getBoundingClientRect()) * totalSeconds : 0;
    };
    const swallow = (event: Event) => { event.stopPropagation(); };
    const onDown = (event: PointerEvent) => {
      event.stopPropagation();
      if (event.button !== 0) return;
      event.preventDefault();
      pointerId = event.pointerId;
      wrapper.setPointerCapture?.(event.pointerId);
      setScrubPreview(secondsAt(event.clientY));
    };
    const onMove = (event: PointerEvent) => {
      if (event.pointerId === pointerId) setScrubPreview(secondsAt(event.clientY));
    };
    const onUp = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      pointerId = null;
      commitSeek(secondsAt(event.clientY));
    };
    const onCancel = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      pointerId = null;
      setScrubPreview(null);
    };
    const onClick = (event: MouseEvent) => { event.stopPropagation(); event.preventDefault(); };
    wrapper.addEventListener("touchstart", swallow, { capture: true, passive: true });
    wrapper.addEventListener("pointerdown", onDown, true);
    wrapper.addEventListener("pointermove", onMove);
    wrapper.addEventListener("pointerup", onUp);
    wrapper.addEventListener("pointercancel", onCancel);
    wrapper.addEventListener("click", onClick, true);
    return () => {
      wrapper.removeEventListener("touchstart", swallow, { capture: true });
      wrapper.removeEventListener("pointerdown", onDown, true);
      wrapper.removeEventListener("pointermove", onMove);
      wrapper.removeEventListener("pointerup", onUp);
      wrapper.removeEventListener("pointercancel", onCancel);
      wrapper.removeEventListener("click", onClick, true);
    };
  }, [fullscreen.quarterTurned, showControls, totalSeconds, commitSeek]);


  const changeSpeed = useCallback((next: PlaybackSpeed) => {
    if (next === speed) return;
    setSpeed(next);
    onSpeedChange?.(next);
    const videoEl = video.current;
    const plan = streamPlanFor(next, variant.current);
    // Same stream, faster in the <video>.
    if (videoEl && stream.current && plan.variant === stream.current.variant && plan.streamSpeed === stream.current.streamSpeed) {
      videoEl.defaultPlaybackRate = plan.playbackRate;
      videoEl.playbackRate = plan.playbackRate;
      return;
    }
    // Read the picture's clock at the click, not the bar's 250 ms snapshot (up to 25 source seconds old at 100×).
    const current = stream.current;
    const now = current && player.current ? runSecondsAt(current.clock, current.offsets, player.current.mediaSeconds()) ?? position : position;
    const at = locateInVisit(timelineRef.current, now);
    if (!at) return;
    followVisitAt(now);
    const offset = runRef.current.visits[runVisitIndexAt(runRef.current, now)]?.offsetSeconds ?? 0;
    setSeekTarget({ seconds: now - offset, startedAt: Date.now() });
    begin(at, next);
  }, [speed, position, begin, followVisitAt, onSpeedChange]);

  const sound = useVideoSound(video, playing, hasAudio);

  const transition = motionTransition(reducedMotion);
  // The bar's own clock: seconds into the visit being played.
  const shownPosition = Math.min(totalSeconds, Math.max(0, scrubPreview ?? (position - visitOffset)));
  // Marks on that visit's clock, its files' gaps removed.
  const markSegments = useMemo(
    () => marks.length === 0 ? [] : marksOnVisitTimeline(marks, visitTimeline),
    [marks, visitTimeline],
  );
  const markUnderScrub = scrubPreview !== null ? markAtVisitSecond(markSegments, shownPosition) : null;
  const clockAt = (seconds: number) => formatRecordingClock(
    recordingInstantAt(visitTimeline, seconds) ?? currentVisit?.start ?? origin.start,
  );

  return (
    <section data-testid="camera-playback" data-visit-start={new Date(currentVisit?.start ?? origin.start).toISOString()} data-start-at={new Date(startAtRef.current ?? origin.start).toISOString()} className="space-y-2">
      <div ref={fullscreenContainerRef} style={fullscreen.containerStyle} data-fullscreen={fullscreen.isFullscreen} className="relative isolate aspect-video w-full overflow-hidden rounded-[18px] bg-black">
        <video ref={video} autoPlay playsInline muted aria-label="录像回放画面" data-engine="mse" data-variant={usesGpu ? "h264" : "copy"} className="size-full bg-black object-contain" />
        <CameraPlaybackGpuSlot sample={gpu} />
        <CameraPlaybackToolbar
          speed={speed}
          onSpeedChange={changeSpeed}
          speedDisabled={view.kind === "connecting" || seekTarget !== null}
          speedContainer={fullscreen.isFullscreen ? fullscreenContainerRef.current : null}
          sound={sound}
          fullscreen={fullscreen}
          onRefresh={() => { if (sessionStatus === "failed") daySession.retry(); setRefreshToken((current) => current + 1); }}
          onClose={onClose}
        />
        {visitHint !== null ? (
          <div className="pointer-events-none absolute inset-x-0 top-[5.25rem] z-10 flex justify-center px-3">
            <Badge variant="camera" role="status" data-testid="camera-playback-next-visit" className="h-auto whitespace-normal text-center leading-snug">{visitHint}</Badge>
          </div>
        ) : null}
        {view.kind === "playing" && seekTarget !== null ? (
          <div className="absolute inset-0 grid place-items-center bg-black/35 px-6 text-center">
            <MediaLoadingStatus headline={`正在跳到 ${clockAt(seekTarget.seconds)}`} detail="读取那一刻的画面" startedAt={seekTarget.startedAt} testId="camera-playback-seeking" />
          </div>
        ) : null}
        {/* mode="wait": at most one overlay in the DOM at a time (a strict
            locator resolving two during a crossfade was a real failure). */}
        <AnimatePresence mode="wait">
          {view.kind !== "playing" && view.kind !== "ended" ? (
            <motion.div
              key={view.kind}
              initial={reducedMotion ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={transition}
              className="absolute inset-0 grid place-items-center px-6 pt-[4.75rem] text-center"
            >
              {view.kind === "connecting" ? (
                <MediaLoadingStatus headline="正在打开录像…" detail={describePlaybackLoadStep(view.step)} startedAt={view.startedAt} testId="camera-playback-connecting" />
              ) : null}
              {view.kind === "refused" ? (
                <p data-testid="camera-playback-refused" role="status" className="max-w-md text-base leading-7 text-slate-100">{view.message}</p>
              ) : null}
              {view.kind === "failed" ? (
                <p data-testid="camera-playback-error" role="alert" className="max-w-md text-base leading-7 text-rose-100">{view.message}</p>
              ) : null}
            </motion.div>
          ) : null}
        </AnimatePresence>
      <div
        data-testid="camera-playback-bottom"
        // A plain gradient: Tailwind's bg-gradient-to-* interpolates `in oklab`, which old WebViews drop.
        style={showControls ? { backgroundImage: "linear-gradient(to top, rgba(0,0,0,0.9), rgba(0,0,0,0.35))" } : undefined}
        className="absolute inset-x-0 bottom-0 z-20"
      >
      {showControls ? (
        // Inside the fullscreen container, so the bar stays on screen in fullscreen too.
        <div
          data-testid="camera-playback-progress"
          className="relative flex items-center px-3 py-2 text-white [&>*+*]:ml-2"
        >
          {markUnderScrub ? (
            <div data-testid="camera-playback-mark-reason" className="pointer-events-none absolute inset-x-3 bottom-full pb-1">
              <span className="inline-block max-w-full rounded-full bg-[var(--mark)] px-3 py-1 text-sm font-bold leading-snug text-[var(--mark-ink)]">{markReasonLine(markUnderScrub)}</span>
            </div>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="icon"
            onClick={togglePause}
            aria-label={view.kind === "ended" ? "从头再看" : paused ? "继续播放" : "暂停播放"}
            data-testid="camera-playback-pause-toggle"
            className="shrink-0 rounded-full border-white/30 bg-black/45 text-white hover:bg-black/60"
          >
            {view.kind === "ended" ? <RotateCw className="size-5" aria-hidden="true" /> : paused ? <PlayIcon className="size-5 fill-current" aria-hidden="true" /> : <Pause className="size-5 fill-current" aria-hidden="true" />}
          </Button>
          <div ref={scrubWrapper} data-testid="camera-playback-scrub" data-position={shownPosition.toFixed(1)} className="min-w-0 flex-1 touch-none">
            <Slider
              aria-label="录像拍摄时间"
              min={0}
              max={totalSeconds}
              step={0.1}
              value={shownPosition}
              onValueChange={(next) => setScrubPreview(next)}
              onValueCommitted={commitSeek}
            >
              <SliderControl ref={scrubControl} className="min-h-11">
                {/* One continuous bar: a visit's files play as one, so their boundaries are not drawn. */}
                <SliderTrack className="h-2 rounded-full bg-white/30">
                  <SliderIndicator className="rounded-full bg-[var(--camera)]" />
                  {totalSeconds > 0 ? markSegments.map((segment) => (
                    <span
                      key={segment.mark.start}
                      aria-hidden="true"
                      data-testid="camera-playback-mark"
                      data-mark-start={segment.mark.start}
                      className="pointer-events-none absolute inset-y-0 z-[1] bg-[var(--mark)]"
                      style={{ left: `${(segment.fromSeconds / totalSeconds) * 100}%`, width: `${((segment.toSeconds - segment.fromSeconds) / totalSeconds) * 100}%`, minWidth: 3 }}
                    />
                  )) : null}
                </SliderTrack>
                <SliderThumb getAriaValueText={(_, current) => clockAt(current)} className="size-6 border-white bg-white" />
              </SliderControl>
            </Slider>
          </div>
          <span data-testid="camera-playback-time" className="shrink-0 whitespace-nowrap text-xs tabular-nums text-white">
            {clockAt(shownPosition)} / {clockAt(totalSeconds)}
          </span>
        </div>
      ) : null}
      </div>
      </div>
    </section>
  );
}
